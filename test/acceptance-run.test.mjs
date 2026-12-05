import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { controlFixture } from "./control-fixture.mjs";
import {
  AcceptanceRun,
  atomicExport,
  reconcileStoppedRun,
} from "../scripts/lib/bounded-acceptance.mjs";
import { storedModelBudget } from "../server/model-budget.mjs";
import { acceptanceExecutor } from "../scripts/lib/acceptance-executor.mjs";
import { AcceptanceWatchdog } from "../scripts/lib/acceptance-watchdog.mjs";
import http from "node:http";
import { fork } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  watchdogStopReason,
  writeWatchdogStop,
} from "../scripts/lib/watchdog-stop.mjs";

function fixture(t) {
  const f = controlFixture(t, {
    complete: () => {
      throw Error("No paid model in fault rehearsal");
    },
  });
  const clock = { wall: Date.parse("2026-11-15T00:00:00Z"), mono: 0 };
  const spec = {
    id: "one-grant",
    botId: f.bot.id,
    goal: "Write and publish one article without a group.",
    siteOrigin: "https://cms.test",
    version: "candidate",
    manifestHash: "ab".repeat(32),
    authorization: "offline fault rehearsal",
    limits: { wallSeconds: 796, tokens: 2106000, publicArticles: 1 },
  };
  let aborted = 0;
  const options = {
    wallNow: () => clock.wall,
    monoNow: () => clock.mono,
    abort: () => aborted++,
  };
  return {
    ...f,
    clock,
    spec,
    options,
    get aborted() {
      return aborted;
    },
    run: () => new AcceptanceRun(f.store, spec, options),
  };
}

test("submission preserves its durable clock; a lost exported receipt does not enqueue another root", async (t) => {
  const f = fixture(t),
    run = f.run(),
    first = run.submit(f.runtime);
  const before = run.read();
  const diagnostics = path.join(f.directory, "run.json");
  fs.writeFileSync(diagnostics, '{"partial":');
  f.clock.wall += 19000;
  f.clock.mono += 19000;
  assert.equal(f.run().submit(f.runtime).id, first.id);
  assert.equal(f.store.all("tasks").length, 1);
  assert.equal(run.read().startedAt, before.startedAt);
  assert.equal(run.read().deadline, before.deadline);
  atomicExport(diagnostics, run.read());
  atomicExport(pathToFileURL(diagnostics), run.read());
  assert.equal(JSON.parse(fs.readFileSync(diagnostics)).rootId, first.id);
  assert.equal(
    fs.readdirSync(f.directory).some((n) => n.endsWith(".pending")),
    false,
  );
});

test("failed enqueue commit rolls back the task and message, but consumes the original start instead of resetting it", async (t) => {
  const f = fixture(t),
    run = f.run(),
    put = f.store.put.bind(f.store);
  f.store.put = (kind, value) => {
    if (kind === "acceptanceRuns" && value.state === "running")
      throw Error("disk full");
    return put(kind, value);
  };
  assert.throws(() => run.submit(f.runtime), /disk full/);
  assert.equal(f.store.all("tasks").length, 0);
  assert.equal(
    f.store.db.prepare("SELECT count(*) n FROM messages").get().n,
    0,
  );
  assert.equal(run.read().state, "stopped");
  assert.equal(run.read().reason, "submission_failed");
  assert.equal(run.read().startedAt, f.clock.wall);
  assert.throws(() => f.run().submit(f.runtime), /ended/);
  f.store.put = put;
});

test("a blocked submission exposes its original deadline before enqueue commits and rolls back on timeout", (t) => {
  const f = fixture(t),
    run = f.run(),
    enqueue = f.runtime.enqueue.bind(f.runtime);
  f.runtime.enqueue = (input) => {
    assert.equal(f.store.get("acceptanceRuns", f.spec.id).state, "submitting");
    f.clock.wall += 796000;
    f.clock.mono += 796000;
    return enqueue(input);
  };
  assert.throws(() => run.submit(f.runtime), /deadline/);
  assert.equal(run.read().reason, "wall_time_limit");
  assert.equal(run.read().elapsedMs, 796000);
  assert.equal(f.store.all("tasks").length, 0);
  assert.throws(() => f.run().submit(f.runtime), /ended/);
});

test("forced exit reconciliation pauses only its tree and preserves pending usage, receipts, drafts and the first stop", (t) => {
  const f = fixture(t),
    run = f.run(),
    root = run.submit(f.runtime);
  const worker = f.runtime.saveBot({ name: "recovery worker" });
  const child = f.runtime.enqueue({
    botId: worker.id,
    parentId: root.id,
    goal: "work",
  });
  f.store.patch("tasks", root.id, {
    status: "running",
    publicationSubmissions: { receipt: { state: "unknown" } },
  });
  f.store.patch("tasks", child.id, {
    status: "waiting_children",
    draft: { path: "retained.json", sha256: "cd".repeat(32) },
  });
  const other = f.root();
  f.store.put("modelBudgets", {
    id: f.spec.id,
    budget: { used: 100, pending: [{ id: "unknown", tokens: 1000 }] },
  });
  f.store.put("mediaJobs", {
    id: "remote-image",
    taskId: child.id,
    status: "submitting",
    remoteId: "retained",
  });
  const budget = f.store.get("modelBudgets", f.spec.id),
    media = f.store.get("mediaJobs", "remote-image");
  const initial = run.read();
  const stop = {
    reason: "executor_unresponsive",
    at: initial.startedAt + 11000,
  };
  const result = reconcileStoppedRun(f.store, f.spec, stop);
  assert.deepEqual(new Set(result.pausedTaskIds), new Set([root.id, child.id]));
  assert.equal(f.store.taskSummary(root.id).status, "paused");
  assert.equal(f.store.get("tasks", other.id).status, "queued");
  assert.equal(run.read().deadline, initial.deadline);
  assert.equal(run.read().elapsedMs, 11000);
  assert.equal(run.read().startedAt, initial.startedAt);
  assert.deepEqual(f.store.get("modelBudgets", f.spec.id), budget);
  assert.deepEqual(f.store.get("mediaJobs", "remote-image"), media);
  assert.equal(
    f.store.get("tasks", root.id).publicationSubmissions.receipt.state,
    "unknown",
  );
  assert.equal(f.store.get("tasks", child.id).draft.path, "retained.json");
  const stopped = run.read();
  const again = reconcileStoppedRun(f.store, f.spec, {
    reason: "later",
    at: stop.at + 900000,
  });
  assert.deepEqual(again.pausedTaskIds, []);
  assert.deepEqual(run.read(), stopped);
  assert.throws(() => f.run().submit(f.runtime), /ended/);
});

test("reconciliation rejects changed authorization, rolls back on disk failure and does not invent a run", (t) => {
  const f = fixture(t),
    run = f.run(),
    root = run.submit(f.runtime);
  const stop = { reason: "worker_exited", at: f.clock.wall + 1000 };
  assert.throws(
    () => reconcileStoppedRun(f.store, { ...f.spec, goal: "changed" }, stop),
    /replace/,
  );
  const patch = f.store.patch.bind(f.store);
  f.store.patch = () => {
    throw Error("SQLITE_FULL");
  };
  assert.throws(
    () => reconcileStoppedRun(f.store, f.spec, stop),
    /SQLITE_FULL/,
  );
  assert.equal(run.read().state, "running");
  assert.equal(f.store.get("tasks", root.id).status, "queued");
  f.store.patch = patch;
  assert.equal(
    reconcileStoppedRun(f.store, { ...f.spec, id: "absent" }, stop).state,
    "absent",
  );
  assert.equal(f.store.all("acceptanceRuns").length, 1);
});

test("restart accepts only the original tree; goal, source, limits and schedules cannot be silently replaced", async (t) => {
  const f = fixture(t),
    run = f.run(),
    task = run.submit(f.runtime);
  assert.equal(f.run().assertTree(f.runtime).id, task.id);
  for (const change of [
    { goal: "different" },
    { manifestHash: "cd".repeat(32) },
    { limits: { ...f.spec.limits, tokens: 3000000 } },
  ])
    assert.throws(
      () => new AcceptanceRun(f.store, { ...f.spec, ...change }, f.options),
      /replace/,
    );
  f.store.put("schedules", { id: "other", enabled: true });
  assert.throws(() => f.run().submit(f.runtime), /Another task/);
  f.store.patch("schedules", "other", { enabled: false });
  f.root();
  assert.throws(() => f.run().assertTree(f.runtime), /Another task/);
});

test("deadline survives restart and a wall clock moving backwards cannot extend the live run", async (t) => {
  const f = fixture(t),
    run = f.run(),
    task = run.submit(f.runtime);
  f.clock.mono = 795000;
  f.clock.wall -= 3600000;
  run.checkpoint(task.id);
  const restored = f.run();
  f.clock.mono += 1000;
  assert.throws(() => restored.checkpoint(task.id), /deadline/);
  assert.equal(f.aborted, 1);
  assert.equal(restored.read().reason, "wall_time_limit");
  assert.throws(() => f.run().submit(f.runtime), /ended/);
});

test("deadline in numeric UTC milliseconds is unaffected by local Date conversion", async (t) => {
  const f = fixture(t),
    run = f.run();
  run.submit(f.runtime);
  assert.equal(
    new Date(run.read().deadline).toISOString(),
    "2026-11-15T00:13:16.000Z",
  );
  f.clock.wall += 797000;
  assert.throws(() => f.run().submit(f.runtime), /ended/);
});

test("persistence or identity failure aborts first and latches admission closed", async (t) => {
  const f = fixture(t),
    run = f.run(),
    task = run.submit(f.runtime),
    put = f.store.put.bind(f.store);
  f.store.put = () => {
    throw Error("SQLITE_FULL");
  };
  assert.throws(() => run.checkpoint(task.id), /SQLITE_FULL/);
  assert.equal(run.controller.signal.aborted, true);
  assert.equal(f.aborted, 1);
  f.store.put = put;
  assert.throws(() => run.checkpoint(task.id), /admission_state_failed/);
  const restored = f.run();
  f.store.patch("tasks", task.id, { goal: "tampered" });
  assert.throws(() => restored.assertTree(f.runtime), /identity/);
});

test("unknown requests stay reserved after restoring the original run budget", async (t) => {
  const f = fixture(t),
    run = f.run(),
    task = run.submit(f.runtime);
  const budget = storedModelBudget(f.store, f.spec.id, 30000);
  budget.reserve(
    "inflight",
    {
      provider: "custom",
      model: "fixture",
      outputMode: "custom",
      maxOutputTokens: 20000,
    },
    [{ role: "user", content: "sample" }],
    [],
  );
  f.clock.wall += 1000;
  f.clock.mono += 1000;
  const restored = f.run();
  restored.checkpoint(task.id);
  const ledger = storedModelBudget(f.store, f.spec.id, 30000);
  assert.equal(ledger.pending.size, 1);
  assert.equal(
    ledger.reserve(
      "next",
      {
        provider: "custom",
        model: "fixture",
        outputMode: "custom",
        maxOutputTokens: 20000,
      },
      [],
      [],
    ).allowed,
    false,
  );
  assert.equal(restored.read().deadline, run.read().deadline);
  assert.throws(() => storedModelBudget(f.store, f.spec.id, 60000), /reset/);
});

test("stopping before submission is durable and cannot be restarted as a new clock", (t) => {
  const f = fixture(t),
    run = f.run();
  run.stop("operator_cancelled_setup");
  assert.equal(f.run().read().state, "stopped");
  assert.throws(() => f.run().submit(f.runtime), /ended/);
  assert.equal(f.store.all("tasks").length, 0);
});

test(
  "the actual admission adapter aborts an in-flight local HTTP call and never releases its unknown reservation",
  { timeout: 10000 },
  async (t) => {
    const f = fixture(t),
      run = f.run(),
      task = run.submit(f.runtime);
    let arrive,
      posts = 0;
    const arrived = new Promise((resolve) => (arrive = resolve));
    const server = http.createServer(async (req, res) => {
      posts++;
      for await (const chunk of req) {
      }
      arrive();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const adapter = acceptanceExecutor(run, f.runtime, () => {
      throw Error("lost diagnostics");
    });
    const controller = new AbortController();
    f.runtime.active.set(task.id, { controller });
    const bot = {
      provider: "custom",
      model: "fixture",
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      outputMode: "custom",
      maxOutputTokens: 1000,
    };
    const pending = adapter.complete(
      bot,
      [{ role: "user", content: "offline fault" }],
      [],
      "",
      controller.signal,
    );
    const rejected = assert.rejects(pending);
    await arrived;
    f.clock.mono = 796000;
    assert.throws(() => run.checkpoint(task.id), /deadline/);
    await rejected;
    assert.equal(adapter.budget.pending.size, 1);
    await assert.rejects(adapter.complete(bot, [], [], "", controller.signal));
    assert.equal(posts, 1);
    assert.equal(f.run().read().deadline, run.read().deadline);
    f.runtime.active.delete(task.id);
  },
);

test("a durable watchdog stop blocks dispatch even before the queued IPC stop is processed", async (t) => {
  const f = fixture(t),
    file = path.join(f.directory, "watchdog-stop.json");
  const run = new AcceptanceRun(f.store, f.spec, {
    ...f.options,
    stopRequested: () => watchdogStopReason(file, f.spec.id),
  });
  const task = run.submit(f.runtime);
  const controller = new AbortController();
  f.runtime.active.set(task.id, { controller });
  t.after(() => f.runtime.active.delete(task.id));
  let posts = 0;
  const server = http.createServer((req, res) => {
    posts++;
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const adapter = acceptanceExecutor(run, f.runtime, (event) => {
    if (event.event === "start") {
      writeWatchdogStop(file, {
        runId: f.spec.id,
        reason: "executor_unresponsive",
      });
      // No IPC message and no run.stop() call: only the parent-owned latch.
    }
  });
  await assert.rejects(
    adapter.complete(
      {
        provider: "custom",
        model: "offline-only",
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        outputMode: "custom",
        maxOutputTokens: 1000,
      },
      [{ role: "user", content: "local fault rehearsal" }],
      [],
      "",
      controller.signal,
    ),
    /executor_unresponsive/,
  );
  assert.equal(posts, 0);
  assert.equal(run.read().reason, "executor_unresponsive");
  assert.equal(run.controller.signal.aborted, true);
  assert.equal(
    adapter.budget.pending.size,
    1,
    "conservative reservation is not silently refunded",
  );
  writeWatchdogStop(file, { runId: f.spec.id, reason: "later" });
  assert.equal(watchdogStopReason(file, f.spec.id), "executor_unresponsive");
  assert.throws(() => f.run().submit(f.runtime), /ended/);
});

test("partial, mismatched and unreadable watchdog latches fail closed", (t) => {
  const f = fixture(t),
    file = path.join(f.directory, "watchdog-stop.json");
  assert.equal(watchdogStopReason(file, f.spec.id), null);
  fs.writeFileSync(file, '{"runId":');
  assert.equal(watchdogStopReason(file, f.spec.id), "invalid_watchdog_stop");
  fs.writeFileSync(file, JSON.stringify({ runId: "other", reason: "stop" }));
  assert.equal(watchdogStopReason(file, f.spec.id), "invalid_watchdog_stop");
  assert.equal(
    watchdogStopReason(f.directory, f.spec.id),
    "unreadable_watchdog_stop",
  );
});

test(
  "a parked budget request is rechecked at dispatch after the original deadline",
  { timeout: 10000 },
  async (t) => {
    const f = fixture(t),
      spec = { ...f.spec, limits: { ...f.spec.limits, tokens: 21000 } };
    const run = new AcceptanceRun(f.store, spec, f.options),
      task = run.submit(f.runtime);
    let arrive, release, waiting;
    const arrived = new Promise((r) => (arrive = r)),
      gate = new Promise((r) => (release = r)),
      queued = new Promise((r) => (waiting = r));
    let posts = 0;
    const server = http.createServer(async (req, res) => {
      posts++;
      for await (const chunk of req) {
      }
      arrive();
      await gate;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
      );
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => {
      release();
      server.closeAllConnections();
      server.close();
    });
    const adapter = acceptanceExecutor(run, f.runtime, (event) => {
      if (event.event === "budget-wait") waiting();
    });
    const controller = new AbortController();
    f.runtime.active.set(task.id, { controller });
    const bot = {
      provider: "custom",
      model: "fixture",
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      outputMode: "custom",
      maxOutputTokens: 1000,
    };
    const first = adapter.complete(
      bot,
      [{ role: "user", content: "offline" }],
      [],
      "",
      controller.signal,
    );
    await arrived;
    const second = adapter.complete(
      bot,
      [{ role: "user", content: "offline next" }],
      [],
      "",
      controller.signal,
    );
    const rejected = assert.rejects(second, /deadline|wall_time_limit/);
    await queued;
    f.clock.mono = 796000;
    release();
    await first;
    await rejected;
    assert.equal(posts, 1);
    assert.equal(run.read().reason, "wall_time_limit");
    assert.ok(adapter.budget.used > 0);
    f.runtime.active.delete(task.id);
  },
);

test(
  "a separate watchdog terminates a wedged executor and retains the original elapsed time",
  { timeout: 8000 },
  async (t) => {
    const f = fixture(t),
      run = f.run();
    run.submit(f.runtime);
    const file = path.join(f.directory, "wedged.cjs");
    fs.writeFileSync(file, 'process.send({type:"started"}); while(true){}');
    const child = fork(file, [], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    t.after(() => child.kill());
    await new Promise((resolve) => child.once("message", resolve));
    const exit = new Promise((resolve) => child.once("exit", resolve));
    let stopped;
    const guard = new AcceptanceWatchdog({
      wallNow: () => f.clock.wall,
      monoNow: () => f.clock.mono,
      stop: (reason) => {
        stopped = reason;
        child.kill();
      },
    });
    guard.check({ ...run.read(), elapsedMs: 795500 });
    f.clock.wall -= 3600000;
    f.clock.mono += 500;
    guard.check(run.read());
    await exit;
    assert.equal(stopped, "wall_time_limit");
  },
);

test("startup heartbeat grace cannot reset an already started deadline", (t) => {
  const f = fixture(t),
    run = f.run();
  run.submit(f.runtime);
  let reason;
  const guard = new AcceptanceWatchdog({
    wallNow: () => f.clock.wall,
    monoNow: () => f.clock.mono,
    stop: (r) => {
      reason = r;
    },
  });
  f.clock.wall += 12000;
  f.clock.mono += 12000;
  assert.equal(guard.check(run.read(), { heartbeat: false }), undefined);
  f.clock.wall += 784000;
  f.clock.mono += 784000;
  guard.check(run.read(), { heartbeat: false });
  assert.equal(reason, "wall_time_limit");
});

test("a finished trial requires public verification, complete usage and no unfinished child", async (t) => {
  const f = fixture(t),
    run = f.run(),
    task = run.submit(f.runtime);
  assert.throws(() => run.finish(), /public verification/);
  f.store.patch("tasks", task.id, {
    status: "completed",
    publicationVerification: { passed: true },
  });
  assert.throws(() => run.finish(), /usage/);
  const budget = storedModelBudget(f.store, f.spec.id, f.spec.limits.tokens);
  budget.reserve(
    "reported",
    {
      provider: "custom",
      model: "fixture",
      outputMode: "custom",
      maxOutputTokens: 1000,
    },
    [],
    [],
  );
  budget.report("reported", { prompt_tokens: 100, completion_tokens: 20 });
  assert.equal(run.finish(), task.id);
  assert.equal(f.run().read().state, "finished");
  const finished = run.read();
  assert.equal(
    reconcileStoppedRun(f.store, f.spec, {
      reason: "late_exit",
      at: f.clock.wall + 90000,
    }).state,
    "finished",
  );
  assert.deepEqual(run.read(), finished);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  assert.throws(() => f.run().submit(f.runtime), /ended/);
});

test("submission-to-running transition keeps the watchdog clock and rejects going back to prepared", (t) => {
  const f = fixture(t),
    run = f.run();
  run.submit(f.runtime);
  const saved = run.read(),
    pending = { ...saved, state: "submitting", rootId: undefined };
  let reason;
  const options = {
    wallNow: () => f.clock.wall,
    monoNow: () => f.clock.mono,
    stop: (value) => (reason = value),
  };
  const guard = new AcceptanceWatchdog(options);
  guard.check(pending, { heartbeat: false });
  f.clock.wall -= 3600000;
  f.clock.mono += 790000;
  assert.equal(guard.check(saved, { heartbeat: false }), undefined);
  f.clock.mono += 6000;
  guard.check(saved, { heartbeat: false });
  assert.equal(reason, "wall_time_limit");
  const resetGuard = new AcceptanceWatchdog(options);
  resetGuard.check(saved, { heartbeat: false });
  resetGuard.check({ ...saved, state: "prepared" }, { heartbeat: false });
  assert.equal(reason, "changed_run_identity");
});
