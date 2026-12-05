import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { AcceptanceRun, atomicExport } from "./lib/bounded-acceptance.mjs";
import { acceptanceExecutor } from "./lib/acceptance-executor.mjs";
import { verifySourceManifest } from "./lib/source-manifest.mjs";
import { watchdogStopReason } from "./lib/watchdog-stop.mjs";

if (!process.send)
  throw Error(
    "Run through scripts/acceptance.mjs so an independent watchdog is present",
  );
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const { spec, dataDirectory, outputDirectory, manifestFile } = config;
fs.mkdirSync(outputDirectory, { recursive: true });
if (fs.existsSync(path.join(outputDirectory, "watchdog-stop.json")))
  throw Error(
    "A previous watchdog stop is latched; this trial cannot be restarted",
  );
const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
const digest = (value) => createHash("sha256").update(value).digest("hex");
if (
  manifest.version !== spec.version ||
  manifest.manifestHash !== spec.manifestHash ||
  digest(JSON.stringify(manifest.files)) !== spec.manifestHash
)
  throw Error("Reviewed source identity mismatch");
for (const item of manifest.files)
  if (digest(fs.readFileSync(path.resolve(item.file))) !== item.sha256)
    throw Error("Reviewed source changed: " + item.file);
verifySourceManifest(manifest);
// The parent owns the lease through shutdown and durable reconciliation.
const store = new Store(dataDirectory),
  vault = new Vault(dataDirectory);
vault.redact(""); // Match normal startup: decrypt before arming the task clock.
const backup = path.join(outputDirectory, "before.sqlite");
if (!fs.existsSync(backup))
  store.db.exec("VACUUM INTO '" + backup.replaceAll("'", "''") + "'");
let runtime,
  adapter,
  api,
  run,
  timer,
  closing = false;
function diagnosticFailure(operation, error) {
  console.error(
    JSON.stringify({
      event: "diagnostic_export_failed",
      at: new Date().toISOString(),
      operation,
      code: error.code || error.name,
      syscall: error.syscall,
    }),
  );
}
function emit(value) {
  try {
    fs.appendFileSync(
      path.join(outputDirectory, "model-meter.jsonl"),
      JSON.stringify(value) + "\n",
    );
  } catch (error) {
    diagnosticFailure("model-meter.append", error);
  }
}
function exportState() {
  try {
    atomicExport(path.join(outputDirectory, "run.json"), {
      ...run.read(),
      budget: adapter.budget.snapshot(),
      inflight: [...adapter.inflight],
    });
  } catch (error) {
    diagnosticFailure("run-state.replace", error);
  }
}
function stopTasks(reason) {
  if (!runtime) return;
  // Abort every worker first. Persistence and task-state reconciliation follow.
  for (const active of runtime.active.values())
    active.controller.abort(new Error(reason));
  const root = run?.read().rootId;
  if (!root) return;
  const tasks = store.db
    .prepare("SELECT id,status FROM task_summaries WHERE root_id=? OR id=?")
    .all(root, root);
  for (const task of tasks)
    if (!["completed", "failed", "cancelled", "paused"].includes(task.status))
      runtime.control(task.id, "pause");
}
async function close() {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  exportState();
  await runtime?.close();
  await api?.close();
  store.close();
  if (process.connected) process.disconnect();
}
run = new AcceptanceRun(store, spec, {
  abort: stopTasks,
  stopRequested: () =>
    watchdogStopReason(
      path.join(outputDirectory, "watchdog-stop.json"),
      spec.id,
    ),
});
runtime = new Runtime(store, vault, {
  seedBotKind: "main",
  executionMode: "local",
  browserHeadless: true,
  autostart: false,
  complete: (...args) => adapter.complete(...args),
});
adapter = acceptanceExecutor(run, runtime, emit);
runtime.on("runtime-error", (e) => console.error(vault.redact(e.message)));
api = await serve(runtime, { port: 0 });
atomicExport(path.join(outputDirectory, "live.json"), {
  url: api.url,
  pid: process.pid,
  version: spec.version,
  manifestHash: spec.manifestHash,
});
process.on("message", (message) => {
  if (message?.type === "stop") {
    run.stop(message.reason || "watchdog_stop");
    void close();
  }
});
process.on("disconnect", () => {
  if (!closing) {
    run.stop("watchdog_disconnected");
    void close();
  }
});
process.on("SIGTERM", () => {
  run.stop("process_terminated");
  void close();
});
process.on("SIGINT", () => {
  run.stop("process_interrupted");
  void close();
});
// Readiness is not dispatch readiness. Submission has a durable start/deadline
// even while enqueue is blocked; the parent monitors it independently.
const armed = await new Promise((resolve) => {
  const cleanup = () => {
    process.off("message", receive);
    process.off("disconnect", disconnected);
  };
  const disconnected = () => {
    cleanup();
    resolve(false);
  };
  const receive = (m) => {
    if (m?.type === "armed") {
      cleanup();
      resolve(true);
    } else if (m?.type === "stop") {
      cleanup();
      resolve(false);
    }
  };
  if (closing || !process.connected) {
    resolve(false);
    return;
  }
  process.on("message", receive);
  process.on("disconnect", disconnected);
  process.send({ type: "prepared" });
});
if (armed && !closing) {
  run.submit(runtime);
  exportState();
  process.send({ type: "started" });
  const tick = () => {
    if (closing) return;
    try {
      process.send?.({ type: "heartbeat" });
      run.checkpoint();
      run.assertTree(runtime);
      const state = run.read(),
        root = store.get("tasks", state.rootId);
      if (adapter.budget.used >= spec.limits.tokens)
        run.stop("reported_token_limit");
      else if (root.status === "completed" && !runtime.active.size) {
        run.finish();
        process.send?.({ type: "finished", rootId: root.id });
        void close();
        return;
      } else if (
        [
          "paused",
          "failed",
          "cancelled",
          "waiting_user",
          "waiting_approval",
          "needs_attention",
        ].includes(root.status)
      )
        run.stop("root_" + root.status);
      exportState();
      if (run.fault) void close();
    } catch (error) {
      run.stop(error.acceptanceReason || "acceptance_check_failed");
      console.error(vault.redact(error.message));
      void close();
    }
  };
  timer = setInterval(tick, 250);
  runtime.start();
  tick();
}
