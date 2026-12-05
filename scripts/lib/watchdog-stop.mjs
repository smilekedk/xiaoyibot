import { readFileSync, writeFileSync } from "node:fs";

// A write-once stop latch, separate from best-effort rotating diagnostics.
// Even an incomplete/unreadable latch blocks dispatch. IPC is only a wake-up;
// a busy worker must see the parent's stop before its next provider request.
export function writeWatchdogStop(file, stop) {
  try {
    writeFileSync(file, JSON.stringify(stop), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}

export function watchdogStopReason(file, runId) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? null : "unreadable_watchdog_stop";
  }
  try {
    const stop = JSON.parse(text);
    if (stop.runId !== runId || typeof stop.reason !== "string" || !stop.reason)
      return "invalid_watchdog_stop";
    return stop.reason;
  } catch {
    return "invalid_watchdog_stop";
  }
}
