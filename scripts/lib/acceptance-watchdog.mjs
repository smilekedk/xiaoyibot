import { performance } from "node:perf_hooks";

// Runs in the parent process. A blocked worker event loop cannot postpone this
// deadline. The durable numeric UTC start and elapsed time are never reset.
export class AcceptanceWatchdog {
  constructor({
    wallNow = Date.now,
    monoNow = () => performance.now(),
    stop,
    heartbeatMs = 10000,
  } = {}) {
    this.wallNow = wallNow;
    this.monoNow = monoNow;
    this.stop = stop;
    this.heartbeatMs = heartbeatMs;
    this.lastBeat = monoNow();
    this.fault = null;
    this.identity = null;
  }
  beat() {
    this.lastBeat = this.monoNow();
  }
  check(record, { heartbeat = true } = {}) {
    if (this.fault) return this.fault;
    let reason;
    if (
      !record ||
      !["prepared", "submitting", "running", "stopped", "finished"].includes(
        record.state,
      )
    )
      reason = "unreadable_run_state";
    else if (this.identity && record.state === "prepared")
      reason = "changed_run_identity";
    else if (record.state === "stopped")
      reason = record.reason || "run_stopped";
    else if (record.state === "finished") return null;
    else {
      if (["submitting", "running"].includes(record.state)) {
        const identity = JSON.stringify([
          record.id,
          record.startedAt,
          record.deadline,
          record.fingerprint,
        ]);
        if (
          (record.state === "running" && !record.rootId) ||
          !Number.isSafeInteger(record.startedAt) ||
          record.deadline !==
            record.startedAt + record.spec.limits.wallSeconds * 1000 ||
          !Number.isFinite(record.elapsedMs) ||
          record.elapsedMs < 0 ||
          (this.identity && identity !== this.identity) ||
          (this.rootId && record.rootId !== this.rootId)
        )
          reason = "changed_run_identity";
        else {
          if (record.rootId) this.rootId = record.rootId;
          if (!this.identity) {
            this.identity = identity;
            this.anchor = this.monoNow();
            this.elapsed = Math.max(
              record.elapsedMs,
              this.wallNow() - record.startedAt,
            );
          }
          const elapsed = Math.max(
            record.elapsedMs,
            this.wallNow() - record.startedAt,
            this.elapsed + this.monoNow() - this.anchor,
          );
          if (elapsed >= record.spec.limits.wallSeconds * 1000)
            reason = "wall_time_limit";
        }
      }
      if (
        !reason &&
        heartbeat &&
        this.monoNow() - this.lastBeat > this.heartbeatMs
      )
        reason = "executor_unresponsive";
    }
    if (reason) {
      this.fault = reason;
      this.stop(reason);
    }
    return reason;
  }
}
