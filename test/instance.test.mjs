import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  utimesSync,
} from "node:fs";
import {
  acquireInstance,
  acquireInstanceWithRetry,
} from "../server/instance.mjs";

function fixture() {
  mkdirSync("test-output", { recursive: true });
  return mkdtempSync(path.resolve("test-output/instance-recovery-"));
}

test("a reused PID cannot prevent recovery after a modern executor exited", () => {
  const directory = fixture();
  const file = path.join(directory, "executor.lock");
  writeFileSync(
    file,
    JSON.stringify({
      pid: process.pid,
      nonce: "old-container",
      leaseVersion: 1,
    }),
  );
  const release = acquireInstance(directory);
  try {
    assert.notEqual(JSON.parse(readFileSync(file)).nonce, "old-container");
    writeFileSync(
      file,
      JSON.stringify({
        pid: 2147483647,
        nonce: "stale-metadata",
        leaseVersion: 1,
      }),
    );
    assert.throws(() => acquireInstance(directory), { code: "ELOCKED" });
  } finally {
    release();
  }
  assert.equal(existsSync(path.join(directory, "executor.lease")), false);
});

test("an expired crash lease recovers even when a container has reused the old PID", () => {
  const directory = fixture();
  const lease = path.join(directory, "executor.lease");
  mkdirSync(lease);
  const old = new Date(Date.now() - 60_000);
  utimesSync(lease, old, old);
  writeFileSync(
    path.join(directory, "executor.lock"),
    JSON.stringify({ pid: process.pid, nonce: "crashed", leaseVersion: 1 }),
  );
  const release = acquireInstance(directory);
  release();
  release();
  assert.equal(existsSync(lease), false);
  assert.equal(existsSync(path.join(directory, "executor.lock")), false);
});

test("start-up waits for the current lease and does not replace the active owner", async () => {
  const directory = fixture();
  const release = acquireInstance(directory);
  await assert.rejects(acquireInstanceWithRetry(directory, { timeoutMs: 40 }), {
    code: "ELOCKED",
  });
  const pending = acquireInstanceWithRetry(directory, { timeoutMs: 2000 });
  setTimeout(release, 100);
  const nextRelease = await pending;
  nextRelease();
});

test("a live legacy executor or corrupt owner metadata is never silently replaced", () => {
  const directory = fixture();
  const file = path.join(directory, "executor.lock");
  const legacy = JSON.stringify({ pid: process.pid, nonce: "legacy-owner" });
  writeFileSync(file, legacy);
  assert.throws(() => acquireInstance(directory), /先退出旧版/);
  assert.equal(readFileSync(file, "utf8"), legacy);
  writeFileSync(file, "invalid");
  assert.throws(() => acquireInstance(directory), /锁文件无效/);
  assert.equal(existsSync(path.join(directory, "executor.lease")), false);
});
