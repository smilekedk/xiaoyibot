import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";

// The renewable lease, not a PID, owns the executor. Container restarts reuse PIDs.
const leaseStaleMs = 30_000;
export function acquireInstance(directory) {
  mkdirSync(directory, { recursive: true });
  let releaseLease;
  try {
    releaseLease = lockfile.lockSync(directory, {
      lockfilePath: path.join(directory, "executor.lease"),
      stale: leaseStaleMs,
      update: 10_000,
    });
  } catch (error) {
    if (error.code === "ELOCKED")
      error.message =
        "这个数据目录已有执行器运行，或正在等待异常退出后的锁过期，请使用已打开的工作台。";
    throw error;
  }
  const file = path.join(directory, "executor.lock");
  const owner = { pid: process.pid, nonce: randomUUID(), leaseVersion: 1 };
  try {
    let previous;
    try {
      previous = JSON.parse(readFileSync(file, "utf8"));
      if (
        !Number.isInteger(previous?.pid) ||
        previous.pid <= 0 ||
        !previous.nonce
      )
        throw new Error("Invalid owner");
    } catch (error) {
      if (error.code !== "ENOENT")
        throw new Error(
          "执行器锁文件无效，请关闭应用并检查数据目录中的 executor.lock。",
        );
    }
    // Older versions do not hold a lease. Do not overlap a live legacy executor.
    if (previous && previous.leaseVersion !== 1) {
      let alive = true;
      try {
        process.kill(previous.pid, 0);
      } catch (error) {
        alive = error.code !== "ESRCH";
      }
      if (alive)
        throw new Error("这个数据目录已有执行器运行，请先退出旧版工作台。");
    }
    writeFileSync(file, JSON.stringify(owner), { mode: 0o600 });
  } catch (error) {
    releaseLease();
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      if (JSON.parse(readFileSync(file, "utf8")).nonce === owner.nonce)
        unlinkSync(file);
    } catch {}
    try {
      releaseLease();
    } catch {}
  };
}

// A forced exit can leave the lease behind for at most 30 seconds. Start-up
// retries keep a restarted container or desktop client from requiring cleanup.
export async function acquireInstanceWithRetry(
  directory,
  { timeoutMs = 35_000 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      return acquireInstance(directory);
    } catch (error) {
      if (error.code !== "ELOCKED" || Date.now() >= deadline) throw error;
      await delay(Math.min(500, Math.max(1, deadline - Date.now())));
    }
  }
}
