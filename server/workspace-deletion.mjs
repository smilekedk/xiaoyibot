import { createHash } from "node:crypto";
import { id } from "./store.mjs";
import { scheduleScope, deleteScheduleRecords } from "./schedules.mjs";

// Workspace deletion is an explicit user maintenance action, never a Bot tool.
// Direct ownership determines what is erased. Legacy cross-owner relays are
// stopped as a whole, but their other owners' records are retained.
export function workspaceDeletionPlan(runtime, spaceId) {
  const store = runtime.store;
  const space = store.get("botWorkspaces", spaceId);
  if (!space) throw new Error("要删除的工作区已不存在");
  const bots = store
    .all("bots")
    .filter((b) => b.botWorkspaceId === spaceId || b.id === space.ownerBotId);
  const botIds = new Set(bots.map((b) => b.id));
  const agents = store
    .all("agents")
    .filter((a) => botIds.has(a.ownerBotId) || a.botWorkspaceId === spaceId);
  const actorIds = new Set([...botIds, ...agents.map((a) => a.id)]);
  const groups = store.all("groups");
  const removedGroups = groups.filter((g) =>
    g.members?.length
      ? g.members.every((key) => botIds.has(key))
      : botIds.has(g.createdByBotId) || botIds.has(g.leaderId),
  );
  const groupIds = new Set(removedGroups.map((g) => g.id));
  const mixedGroups = groups.filter(
    (g) => !groupIds.has(g.id) && g.members?.some((key) => botIds.has(key)),
  );
  const conversations = new Set([
    ...[...actorIds].map((key) => `bot:${key}`),
    ...[...groupIds].map((key) => `group:${key}`),
  ]);
  const tasks = store.all("tasks");
  const owned = tasks.filter(
    (t) => t.botWorkspaceId === spaceId || actorIds.has(t.botId),
  );
  const roots = new Set(owned.map((t) => t.rootId || t.id));
  // Removing a group's route also stops any old foreign delegated chain.
  for (const task of tasks)
    if (
      [
        task.conversationId,
        task.originConversationId,
        task.sourceConversationId,
      ].some((key) => conversations.has(key))
    )
      roots.add(task.rootId || task.id);
  const affected = tasks.filter((t) => roots.has(t.rootId || t.id));
  const scheduleIds = store
    .all("schedules")
    .filter(
      (s) =>
        actorIds.has(s.botId) ||
        conversations.has(s.conversationId) ||
        conversations.has(s.sourceConversationId) ||
        conversations.has(scheduleScope(runtime, s)) ||
        groupIds.has(s.groupId),
    )
    .map((s) => s.id);
  const plan = {
    action: "delete_workspace",
    targetId: space.id,
    name: space.name,
    confirmation: space.name,
    directory: space.directory || "",
    botIds: [...botIds],
    agentIds: agents.map((a) => a.id),
    groupIds: [...groupIds],
    mixedGroupIds: mixedGroups.map((g) => g.id),
    conversationIds: [...conversations],
    taskIds: affected.map((t) => t.id),
    purgeTaskIds: owned.map((t) => t.id),
    scheduleIds,
    botCount: bots.length,
    groupCount: groupIds.size,
    mixedGroupCount: mixedGroups.length,
    scheduleCount: scheduleIds.length,
    taskCount: affected.length,
    purgeTaskCount: owned.length,
    externalTaskCount: affected.length - owned.length,
    activeCount: affected.filter(
      (t) => !["completed", "failed", "cancelled"].includes(t.status),
    ).length,
  };
  plan.previewToken = createHash("sha256")
    .update(
      JSON.stringify({
        space,
        bots: bots.map((b) => [b.id, b.name]),
        actors: plan.agentIds,
        tasks: plan.taskIds,
        schedules: scheduleIds,
        groups: [...removedGroups, ...mixedGroups].map((g) => [
          g.id,
          g.name,
          g.members,
        ]),
      }),
    )
    .digest("hex");
  return plan;
}

export function eraseWorkspaceRecords(runtime, plan, taskKinds) {
  const store = runtime.store,
    bots = new Set(plan.botIds),
    actors = new Set([...plan.botIds, ...plan.agentIds]),
    groups = new Set(plan.groupIds),
    tasks = new Set(plan.purgeTaskIds),
    conversations = new Set(plan.conversationIds);
  const taskReference = (entry) =>
    [
      "taskId",
      "rootId",
      "parentTaskId",
      "fromTaskId",
      "targetTaskId",
      "sourceTaskId",
      "reviewTaskId",
    ].some((key) => tasks.has(entry[key]));
  for (const kind of taskKinds)
    for (const entry of store.all(kind)) {
      const remove =
        kind === "tasks"
          ? tasks.has(entry.id)
          : kind === "agents"
            ? actors.has(entry.id)
            : entry.botWorkspaceId
              ? entry.botWorkspaceId === plan.targetId
              : entry.taskId
                ? tasks.has(entry.taskId)
                : entry.botId
                  ? actors.has(entry.botId)
                  : taskReference(entry);
      if (remove) store.delete(kind, entry.id);
    }
  const taskJson = JSON.stringify([...tasks]),
    chatJson = JSON.stringify([...conversations]);
  for (const table of ["calls", "context_entries", "events"])
    store.db
      .prepare(
        `DELETE FROM ${table} WHERE task_id IN (SELECT value FROM json_each(?))`,
      )
      .run(taskJson);
  store.db
    .prepare(
      "DELETE FROM locks WHERE owner IN (SELECT value FROM json_each(?))",
    )
    .run(taskJson);
  store.db
    .prepare(
      `DELETE FROM messages WHERE conversation IN (SELECT value FROM json_each(?))
    OR json_extract(body,'$.taskId') IN (SELECT value FROM json_each(?))`,
    )
    .run(chatJson, taskJson);
  for (const key of conversations) store.delete("conversationReads", key);
  deleteScheduleRecords(store, plan.scheduleIds);
  for (const key of bots) {
    store.delete("bots", key);
    store.delete("botLibraries", key);
  }
  for (const key of groups) store.delete("groups", key);
  for (const bot of store.all("bots"))
    if (bots.has(bot.reviewerId))
      store.patch("bots", bot.id, { reviewerId: "" });
  for (const group of store.all("groups")) {
    if (!group.members?.some((key) => bots.has(key))) continue;
    const members = group.members.filter((key) => !bots.has(key));
    store.patch("groups", group.id, {
      members,
      leaderId: bots.has(group.leaderId) ? members[0] || "" : group.leaderId,
      reviewerId: bots.has(group.reviewerId) ? "" : group.reviewerId,
    });
  }
  for (const entry of store.all("connections"))
    if (entry.botIds?.some((key) => bots.has(key)))
      store.patch("connections", entry.id, {
        botIds: entry.botIds.filter((key) => !bots.has(key)),
      });
  for (const entry of store.all("websites"))
    if (bots.has(entry.botId)) store.delete("websites", entry.id);
  const dedicated = (entry) => {
    if (!entry || entry.scope === "global") return false;
    if (entry.botWorkspaceId) return entry.botWorkspaceId === plan.targetId;
    if (entry.scope?.startsWith("bot:"))
      return actors.has(entry.scope.slice(4));
    if (entry.scope?.startsWith("group:"))
      return groups.has(entry.scope.slice(6));
    if (entry.scope?.startsWith("task:"))
      return tasks.has(entry.scope.slice(5));
    return (
      actors.has(entry.ownerAgentId) ||
      actors.has(entry.ownerBotId) ||
      taskReference(entry)
    );
  };
  for (const kind of ["memories", "skills"])
    for (const entry of store.all(kind))
      if (dedicated(entry)) store.delete(kind, entry.id);
  for (const entry of store.all("versions"))
    if (dedicated(entry.snapshot)) store.delete("versions", entry.id);
  // Keep files, attachment/artifact indexes and usage accounting, as clear_tasks does.
  // They cannot resume work; existing links to delivered results remain usable.
  store.delete("botWorkspaces", plan.targetId);
  store.patch("settings", "global", {
    botsInitialized: true,
    historyRevision: id("history_"),
  });
}
