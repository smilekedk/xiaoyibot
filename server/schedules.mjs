import { nextSchedule } from "../shared/schedules.mjs";

export function setScheduleEnabled(runtime, key, enabled) {
  if (typeof enabled !== "boolean")
    throw new Error("计划开关必须为启用或暂停。");
  const schedule = runtime.store.get("schedules", key);
  if (!schedule) throw new Error("计划已不存在。");
  if (enabled) assertScheduleGroupActive(runtime, schedule);
  if (schedule.enabled === enabled) return schedule;
  const next = enabled ? nextSchedule({ ...schedule, enabled }) : null;
  if (enabled && schedule.kind === "once" && !next)
    throw new Error("一次性计划已过期，请编辑后设置未来时间。");
  const result = runtime.store.patch("schedules", key, {
    enabled,
    nextRunAt: next,
    ...(enabled ? { lastError: null, errorAt: null } : {}),
  });
  runtime.changed();
  return result;
}

export function scheduleScope(runtime, schedule) {
  if (schedule.scopeConversationId) return schedule.scopeConversationId;
  // Recover legacy tool-created plans without changing their executor.
  const taskId =
    schedule.creationTaskId ||
    (schedule.id.startsWith("schedule:") ? schedule.id.split(":")[1] : null);
  const task = taskId ? runtime.store.get("tasks", taskId) : null;
  return (
    task?.originConversationId ||
    task?.conversationId ||
    schedule.conversationId ||
    `bot:${schedule.botId}`
  );
}
export function ownsSchedule(runtime, schedule, task) {
  return (
    scheduleScope(runtime, schedule) ===
      (task.originConversationId || task.conversationId) &&
    (schedule.siteOrigin || "") === runtime.knowledge.context(task).siteOrigin
  );
}

export function assertScheduleGroupActive(runtime, schedule) {
  for (const scope of [
    schedule.conversationId,
    scheduleScope(runtime, schedule),
  ]) {
    if (scope?.startsWith("group:")) {
      const group = runtime.store.get("groups", scope.slice(6));
      if (!group || group.archived)
        throw new Error("群聊已撤销或不存在，不能为此群创建或启用计划。");
    }
  }
}

export function deleteScheduleRecords(store, ids) {
  const schedules = new Set(ids);
  for (const key of schedules) store.delete("schedules", key);
  for (const event of store.all("scheduleEvents"))
    if (schedules.has(event.scheduleId))
      store.delete("scheduleEvents", event.id);
}
