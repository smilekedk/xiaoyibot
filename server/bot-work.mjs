import { now } from "./store.mjs";

// Per-Bot ownership lasts across calls, approval waits and process restarts.
// A shared root (including delegated children) is one unit of work.
export class BotWork {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
  }
  unresolved(claim) {
    const root = this.store.get("tasks", claim.rootId);
    if (!root) return null;
    const tree = this.store
      .all("tasks")
      .filter((t) => (t.rootId || t.id) === root.id);
    return (
      tree.find((t) => t.status === "needs_attention") ||
      tree.find((t) =>
        this.store.db
          .prepare(
            "SELECT 1 FROM calls WHERE task_id=? AND json_extract(body,'$.status')='started' AND json_extract(body,'$.effect')=1 LIMIT 1",
          )
          .get(t.id),
      ) ||
      null
    );
  }
  held(claim) {
    const root = this.store.get("tasks", claim.rootId);
    if (!root) return false;
    if (this.unresolved(claim)) return true;
    return !["completed", "cancelled", "failed", "paused"].includes(
      root.status,
    );
  }
  acquire(task, bot, resources) {
    const rootId = task.rootId || task.id,
      ownerBotId = bot.ownerBotId || bot.id;
    const sites = resources.filter(
      (r) => r.startsWith("site:") && !r.endsWith(":null"),
    );
    for (const resource of sites) {
      const claim = this.store.get("botWork", `${ownerBotId}:${resource}`);
      if (claim && claim.rootId !== rootId && this.held(claim)) return claim;
    }
    for (const resource of sites)
      this.store.put("botWork", {
        id: `${ownerBotId}:${resource}`,
        botId: ownerBotId,
        rootId,
        taskId: task.id,
        resource,
        createdAt: now(),
      });
    return null;
  }
  waiting(task) {
    if (!task.blockedWorkId) return false;
    const claim = this.store.get("botWork", task.blockedWorkId);
    return Boolean(
      claim && claim.rootId !== (task.rootId || task.id) && this.held(claim),
    );
  }
  cyclic(task, conflict) {
    const target = task.rootId || task.id,
      seen = new Set();
    const tasks = this.store.all("tasks");
    const visit = (rootId) => {
      if (rootId === target) return true;
      if (seen.has(rootId)) return false;
      seen.add(rootId);
      return tasks.some(
        (t) =>
          (t.rootId || t.id) === rootId &&
          t.status === "waiting_lock" &&
          t.blockedByTaskId &&
          visit(t.blockedByTaskId),
      );
    };
    return visit(conflict.rootId);
  }
}
