import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { writeFileSync, renameSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";

const terminal = new Set(["completed", "cancelled", "failed", "paused"]);
const kind = "acceptanceRuns";
const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function atomicExport(file, value) {
  if (file instanceof URL) file = fileURLToPath(file);
  const temp = `${file}.${randomUUID()}.pending`;
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temp, file);
  } finally {
    try {
      unlinkSync(temp);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

// SQLite is authoritative for accounting. The independent watchdog's stop
// latch can only revoke admission, never grant it or reset a clock/budget.
// A durable submission intent starts the clock before enqueue can block. The
// task identity then commits atomically with enqueue, before the scheduler runs.
export class AcceptanceRun {
  constructor(
    store,
    spec,
    {
      wallNow = Date.now,
      monoNow = () => performance.now(),
      abort = () => {},
      stopRequested = () => null,
    } = {},
  ) {
    if (
      !spec?.id ||
      !spec.botId ||
      !spec.goal?.trim() ||
      !spec.authorization?.trim() ||
      !/^[a-f0-9]{64}$/.test(spec.manifestHash || "") ||
      !spec.version ||
      !Number.isSafeInteger(spec.limits?.wallSeconds) ||
      spec.limits.wallSeconds <= 0 ||
      !Number.isSafeInteger(spec.limits?.tokens) ||
      spec.limits.tokens <= 0 ||
      spec.limits.publicArticles !== 1
    )
      throw Error("Incomplete bounded-run authorization");
    const origin = new URL(spec.siteOrigin);
    if (
      origin.origin !== spec.siteOrigin ||
      !["http:", "https:"].includes(origin.protocol)
    )
      throw Error("Invalid run site");
    this.store = store;
    this.spec = structuredClone(spec);
    this.fingerprint = digest(spec);
    this.wallNow = wallNow;
    this.monoNow = monoNow;
    this.abort = abort;
    this.stopRequested = stopRequested;
    this.fault = null;
    this.controller = new AbortController();
    let saved = store.get(kind, spec.id);
    if (
      saved &&
      (saved.fingerprint !== this.fingerprint ||
        digest(saved.spec) !== this.fingerprint)
    )
      throw Error(
        "Cannot replace a run's authorization, goal, source or limits",
      );
    if (!saved)
      saved = store.transaction(() =>
        store.put(kind, {
          id: spec.id,
          spec: this.spec,
          fingerprint: this.fingerprint,
          state: "prepared",
          revision: 1,
        }),
      );
    this.validate(saved);
    this.anchor = this.monoNow();
    this.elapsedAtAnchor =
      saved.startedAt == null
        ? 0
        : Math.max(saved.elapsedMs || 0, this.wallNow() - saved.startedAt);
    this.activated = saved.startedAt != null;
  }
  validate(run) {
    if (
      !run ||
      run.id !== this.spec.id ||
      run.fingerprint !== this.fingerprint ||
      digest(run.spec) !== this.fingerprint ||
      !["prepared", "submitting", "running", "stopped", "finished"].includes(
        run.state,
      ) ||
      !Number.isSafeInteger(run.revision) ||
      run.revision < 1 ||
      (run.startedAt != null &&
        (!Number.isSafeInteger(run.startedAt) ||
          run.deadline !==
            run.startedAt + this.spec.limits.wallSeconds * 1000 ||
          !Number.isFinite(run.elapsedMs) ||
          run.elapsedMs < 0)) ||
      (["submitting", "running", "finished"].includes(run.state) &&
        run.startedAt == null) ||
      (["running", "finished"].includes(run.state) && !run.rootId)
    )
      throw Error("Run state cannot be verified; no model requests allowed");
    return run;
  }
  read() {
    return this.validate(this.store.get(kind, this.spec.id));
  }
  elapsed(run = this.read()) {
    if (run.startedAt == null) return 0;
    return Math.max(
      run.elapsedMs || 0,
      this.wallNow() - run.startedAt,
      this.elapsedAtAnchor + Math.max(0, this.monoNow() - this.anchor),
    );
  }
  submit(runtime) {
    const prior = this.read();
    if (prior.state !== "prepared") {
      if (prior.state !== "running")
        throw Error("This authorization has ended; cannot submit again");
      this.assertTree(runtime, prior);
      if (
        prior.state !== "running" ||
        this.elapsed(prior) >= this.spec.limits.wallSeconds * 1000
      )
        throw Error("This authorization has ended; cannot submit again");
      return this.store.get("tasks", prior.rootId);
    }
    this.assertIdle(runtime);
    const startedAt = this.wallNow();
    if (!Number.isSafeInteger(startedAt)) throw Error("Invalid clock");
    this.store.transaction(() => {
      const current = this.read();
      if (current.state !== "prepared")
        throw Error("Concurrent run submission");
      this.store.put(kind, {
        ...current,
        state: "submitting",
        startedAt,
        deadline: startedAt + this.spec.limits.wallSeconds * 1000,
        elapsedMs: 0,
        revision: current.revision + 1,
      });
    });
    this.anchor = this.monoNow();
    this.elapsedAtAnchor = Math.max(0, this.wallNow() - startedAt);
    this.activated = true;
    try {
      return this.store.transaction(() => {
        const current = this.read();
        if (current.state !== "submitting")
          throw Error("Submission is no longer active");
        const checkDeadline = () => {
          if (this.elapsed(current) >= this.spec.limits.wallSeconds * 1000)
            throw Object.assign(
              Error("Acceptance deadline reached during submission"),
              {
                acceptanceReason: "wall_time_limit",
              },
            );
        };
        checkDeadline();
        let task = runtime.enqueue({
          botId: this.spec.botId,
          goal: this.spec.goal,
          siteOrigin: this.spec.siteOrigin,
          conversationId: `bot:${this.spec.botId}`,
          dedupeKey: `acceptance:${this.spec.id}`,
        });
        if (this.spec.siteAuthorization)
          task = runtime.siteApprovals.start(task, this.spec.siteAuthorization);
        checkDeadline();
        this.store.put(kind, {
          ...current,
          state: "running",
          startedAt,
          deadline: startedAt + this.spec.limits.wallSeconds * 1000,
          elapsedMs: this.elapsed(current),
          rootId: task.id,
          revision: current.revision + 1,
        });
        return task;
      });
    } catch (error) {
      this.stop(error.acceptanceReason || "submission_failed");
      throw error;
    }
  }
  assertIdle(runtime, run) {
    const foreign = this.store
      .tasksWithStatus([
        "queued",
        "running",
        "waiting_user",
        "waiting_approval",
        "waiting_children",
        "waiting_lock",
        "waiting_media",
      ])
      .filter(
        (t) => !run?.rootId || (t.id !== run.rootId && t.rootId !== run.rootId),
      );
    if (foreign.length || this.store.all("schedules").some((s) => s.enabled))
      throw Error("Another task or schedule is active");
    if (runtime.active?.size && !run)
      throw Error("Executor must be idle before submission");
  }
  assertTree(runtime, run = this.read()) {
    const task = this.store.get("tasks", run.rootId);
    if (
      !task ||
      task.parentId ||
      task.botId !== this.spec.botId ||
      task.goal !== this.spec.goal ||
      task.dedupeKey !== `acceptance:${this.spec.id}` ||
      task.knowledgeContext?.siteOrigin !== this.spec.siteOrigin
    )
      throw Error("Run task identity does not match its authorization");
    this.assertIdle(runtime, run);
    return task;
  }
  checkpoint(taskId) {
    try {
      const requested = this.stopRequested();
      if (requested) this.stop(requested);
      if (this.fault || this.controller.signal.aborted)
        throw Error(this.fault || "Run stopped");
      const run = this.read();
      if (run.state !== "running") throw Error("Run is not active");
      const elapsedMs = this.elapsed(run);
      if (elapsedMs >= this.spec.limits.wallSeconds * 1000) {
        this.stop("wall_time_limit");
        throw Error("Acceptance deadline reached");
      }
      if (taskId) {
        const task = this.store.get("tasks", taskId);
        if (
          !task ||
          (task.id !== run.rootId && task.rootId !== run.rootId) ||
          terminal.has(task.status)
        )
          throw Error("Untracked or stopped model request");
      }
      this.store.transaction(() => {
        const fresh = this.read();
        if (fresh.state !== "running" || fresh.revision !== run.revision)
          throw Error("Run changed during admission");
        this.store.put(kind, {
          ...fresh,
          elapsedMs,
          revision: fresh.revision + 1,
        });
      });
      return run;
    } catch (error) {
      this.stop(this.fault || "admission_state_failed");
      throw Object.assign(error, { acceptanceReason: this.fault });
    }
  }
  stop(reason) {
    if (this.fault) return;
    this.fault = reason;
    // Abort before attempting a disk write. A persistence failure never lets
    // this process continue accepting or running provider calls.
    this.controller.abort(new Error(reason));
    try {
      this.abort(reason);
    } finally {
      try {
        this.store.transaction(() => {
          const run = this.read();
          if (["stopped", "finished"].includes(run.state)) return;
          this.store.put(kind, {
            ...run,
            state: "stopped",
            reason,
            elapsedMs: this.elapsed(run),
            stoppedAt: this.wallNow(),
            revision: run.revision + 1,
          });
        });
      } catch {
        /* Local fault remains latched; caller must close the executor. */
      }
    }
  }
  finish() {
    const run = this.checkpoint();
    const root = this.store.get("tasks", run.rootId);
    if (root?.status !== "completed" || !root.publicationVerification?.passed)
      throw Error("Completion requires the root's actual public verification");
    const rows = this.store.db
      .prepare("SELECT status FROM task_summaries WHERE root_id=? OR id=?")
      .all(run.rootId, run.rootId);
    if (rows.some((t) => !["completed", "cancelled"].includes(t.status)))
      throw Error("Unfinished or failed work remains");
    const budget = this.store.get("modelBudgets", this.spec.id);
    if (
      !budget ||
      budget.budget?.pending?.length ||
      budget.budget?.fault ||
      !Number.isFinite(budget.budget?.used) ||
      budget.budget.used >= this.spec.limits.tokens
    )
      throw Error("Complete model usage has not been verified");
    this.store.transaction(() => {
      const fresh = this.read();
      this.store.put(kind, {
        ...fresh,
        state: "finished",
        elapsedMs: this.elapsed(fresh),
        finishedAt: this.wallNow(),
        revision: fresh.revision + 1,
      });
    });
    return run.rootId;
  }
}

// Called only after the worker has exited, while the parent still owns the
// executor lease. Do not instantiate a Runtime: recovery must never dispatch.
export function reconcileStoppedRun(store, spec, { reason, at }) {
  const stoppedAt = typeof at === "number" ? at : Date.parse(at);
  if (!reason || !Number.isSafeInteger(stoppedAt))
    throw Error("Missing durable stop evidence");
  return store.transaction(() => {
    const saved = store.get(kind, spec.id);
    if (!saved) return { state: "absent", pausedTaskIds: [] };
    const run = new AcceptanceRun(store, spec, {
      wallNow: () => stoppedAt,
      monoNow: () => 0,
    });
    if (saved.state === "finished")
      return { state: saved.state, pausedTaskIds: [] };
    const stopped =
      saved.state === "stopped"
        ? saved
        : store.put(kind, {
            ...saved,
            state: "stopped",
            reason,
            stoppedAt,
            elapsedMs: run.elapsed(saved),
            revision: saved.revision + 1,
          });
    const pausedTaskIds = [];
    if (stopped.rootId) {
      const root = store.get("tasks", stopped.rootId);
      if (
        !root ||
        root.parentId ||
        root.botId !== spec.botId ||
        root.dedupeKey !== `acceptance:${spec.id}`
      )
        throw Error("Cannot reconcile an unrelated task tree");
      const rows = store.db
        .prepare("SELECT id FROM task_summaries WHERE root_id=? OR id=?")
        .all(root.id, root.id);
      for (const { id } of rows) {
        const task = store.get("tasks", id);
        if (terminal.has(task.status)) continue;
        store.patch("tasks", id, {
          status: "paused",
          pauseReason: "acceptance_stopped",
          acceptanceStop: {
            runId: spec.id,
            reason: stopped.reason,
            stoppedAt: stopped.stoppedAt,
          },
        });
        store.event("acceptance_stopped", id, {
          runId: spec.id,
          reason: stopped.reason,
        });
        pausedTaskIds.push(id);
      }
    }
    // Budget reservations, started tool receipts and remote media remain
    // unresolved. An exit is never proof that a remote action did not occur.
    return { state: stopped.state, reason: stopped.reason, pausedTaskIds };
  });
}
