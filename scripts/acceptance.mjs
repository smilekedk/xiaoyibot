import fs from "node:fs";
import path from "node:path";
import { fork, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { AcceptanceWatchdog } from "./lib/acceptance-watchdog.mjs";
import {
  atomicExport,
  reconcileStoppedRun,
} from "./lib/bounded-acceptance.mjs";
import { Store } from "../server/store.mjs";
import { acquireInstanceWithRetry } from "../server/instance.mjs";
import { writeWatchdogStop } from "./lib/watchdog-stop.mjs";

const configFile = path.resolve(process.argv[2] || "");
const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
fs.mkdirSync(config.outputDirectory, { recursive: true });
const faultFile = path.join(config.outputDirectory, "watchdog-stop.json");
if (fs.existsSync(faultFile))
  throw Error("This trial already stopped; do not reset its authorization");
// Keep the lease in the responsive watchdog. No normal workbench may resume
// stale task rows between a forced worker exit and their reconciliation.
const release = await acquireInstanceWithRetry(config.dataDirectory);
process.on("exit", release);
const db = new DatabaseSync(path.join(config.dataDirectory, "xiaoyi.sqlite"), {
  readOnly: true,
});
db.exec("PRAGMA busy_timeout=100");
const child = fork(
  new URL("acceptance-worker.mjs", import.meta.url),
  [configFile],
  { windowsHide: true, stdio: ["ignore", "inherit", "inherit", "ipc"] },
);
let timer,
  killTimer,
  exited = false,
  prepared = false,
  executing = false,
  finished = false,
  stopping = false,
  stopEvidence;
const kill = () => {
  if (exited) return;
  if (process.platform === "win32")
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
  else child.kill("SIGKILL");
};
const stop = (reason) => {
  if (exited || stopping) return;
  stopping = true;
  stopEvidence = {
    reason,
    at: new Date().toISOString(),
    pid: child.pid,
    runId: config.spec.id,
  };
  try {
    writeWatchdogStop(faultFile, stopEvidence);
  } catch (error) {
    console.error(error.code);
    // If the durable revoke cannot be written, terminate immediately instead
    // of leaving a grace period in which a stalled worker could dispatch.
    kill();
  }
  if (child.connected) child.send({ type: "stop", reason });
  killTimer = setTimeout(kill, 500);
};
const guard = new AcceptanceWatchdog({ stop });
const started = performance.now();
child.on("message", (m) => {
  guard.beat();
  if (m?.type === "prepared") {
    prepared = true;
    if (!stopping) child.send({ type: "armed" });
  }
  if (m?.type === "started") executing = true;
  if (m?.type === "finished") finished = true;
});
timer = setInterval(() => {
  try {
    // Vault/backup preparation and enqueue have no execution heartbeat yet.
    // The persisted submission deadline still applies throughout this phase.
    if (!executing && performance.now() - started > 60000) {
      stop("worker_startup_timeout");
      return;
    }
    const row = db
      .prepare("SELECT body FROM records WHERE kind='acceptanceRuns' AND id=?")
      .get(config.spec.id);
    if (row) {
      guard.check(JSON.parse(row.body), { heartbeat: executing });
    } else if (prepared) stop("missing_run_state");
  } catch {
    stop("unreadable_run_state");
  }
}, 100);
child.on("error", () => stop("worker_start_failed"));
child.on("exit", (code, signal) => {
  if (!finished) {
    stopEvidence ||= {
      reason: "worker_exited_without_pass",
      at: new Date().toISOString(),
      code,
      signal,
      runId: config.spec.id,
    };
    try {
      writeWatchdogStop(faultFile, stopEvidence);
    } catch {}
  }
  exited = true;
  clearInterval(timer);
  clearTimeout(killTimer);
  db.close();
  let reconciliation;
  if (!finished) {
    let store;
    try {
      store = new Store(config.dataDirectory);
      reconciliation = reconcileStoppedRun(store, config.spec, stopEvidence);
      atomicExport(
        path.join(config.outputDirectory, "reconciliation.json"),
        reconciliation,
      );
    } catch (error) {
      console.error(
        "Acceptance reconciliation failed: " + (error.code || error.message),
      );
    } finally {
      store?.close();
    }
  }
  release();
  console.log(
    JSON.stringify({
      event: "acceptance-exited",
      finished,
      code,
      signal,
      runId: config.spec.id,
      reconciliation,
    }),
  );
  process.exitCode = finished ? 0 : 1;
});
process.on("SIGINT", () => stop("operator_interrupt"));
process.on("SIGTERM", () => stop("operator_termination"));
process.on("exit", () => {
  if (!exited) kill();
});
