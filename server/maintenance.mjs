import path from "node:path";
import { mkdirSync } from "node:fs";
import { id, now } from "./store.mjs";
import { scheduleScope } from "./schedules.mjs";
import { webhookKeyId } from "./schedule-events.mjs";
import {
  workspaceDeletionPlan,
  eraseWorkspaceRecords,
} from "./workspace-deletion.mjs";

const terminal = (t) => ["completed", "failed", "cancelled"].includes(t.status);
const taskKinds = [
  "tasks",
  "agents",
  "approvals",
  "reviews",
  "mediaJobs",
  "stageDeliveries",
  "acceptedDeliveries",
  "teamMessages",
  "botWork",
  "runtimeIssues",
  "contentReviews",
  "contentReviewRequests",
  "websiteUploads",
  "assignmentReceipts",
  "siteInventories",
];

export class Maintenance {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
  }
  preview(action, targetId) {
    if (action === "delete_workspace")
      return workspaceDeletionPlan(this.runtime, targetId);
    if (!["clear_tasks", "delete_bot", "delete_group"].includes(action))
      throw new Error("不支持的清理操作");
    const kind = action === "delete_bot" ? "bots" : "groups";
    const target =
      action === "clear_tasks" ? null : this.store.get(kind, targetId);
    if (action !== "clear_tasks" && !target)
      throw new Error("要删除的对象已不存在");
    if (action === "delete_bot") {
      const space = this.runtime.botWorkspaces.forBot(targetId);
      if (
        space?.ownerBotId === targetId &&
        this.store
          .all("bots")
          .some((b) => b.id !== targetId && b.botWorkspaceId === space.id)
      )
        throw new Error(
          "这个主 Bot 还有工作区成员，请先处理成员后再删除主 Bot；不会自动删除其他 Bot 或文件。",
        );
    }
    const tasks = this.store.all("tasks");
    const related = (t) =>
      action === "clear_tasks" ||
      (action === "delete_bot"
        ? t.botId === targetId ||
          this.store.get("agents", t.botId)?.ownerBotId === targetId
        : [
            t.conversationId,
            t.originConversationId,
            t.sourceConversationId,
          ].includes(`group:${targetId}`) ||
          t.knowledgeContext?.groupId === targetId ||
          t.originGroupId === targetId);
    const roots = new Set(tasks.filter(related).map((t) => t.rootId || t.id));
    const affected = tasks.filter((t) => roots.has(t.rootId || t.id));
    return {
      action,
      targetId: target?.id || null,
      name: target?.name || "全部任务",
      confirmation: action === "clear_tasks" ? "清空全部任务" : target.name,
      taskCount: affected.length,
      activeCount: affected.filter((t) => !terminal(t)).length,
      groupCount:
        action === "delete_bot"
          ? this.store.all("groups").filter((g) => g.members.includes(targetId))
              .length
          : 0,
      scheduleCount: this.store
        .all("schedules")
        .filter((s) => this.scheduleMatches(action, targetId, s)).length,
      taskIds: affected.map((t) => t.id),
    };
  }
  scheduleMatches(action, targetId, schedule) {
    return (
      action === "clear_tasks" ||
      (action === "delete_bot"
        ? schedule.botId === targetId ||
          schedule.conversationId === `bot:${targetId}`
        : schedule.conversationId === `group:${targetId}` ||
          scheduleScope(this.runtime, schedule) === `group:${targetId}` ||
          schedule.sourceConversationId === `group:${targetId}` ||
          schedule.groupId === targetId)
    );
  }
  async execute({ action, targetId, confirmation, previewToken }) {
    const r = this.runtime;
    if (r.maintenanceBusy) throw new Error("正在清理，请等待完成");
    const plan = this.preview(action, targetId);
    if (action === "delete_workspace" && previewToken !== plan.previewToken)
      throw new Error(
        "删除范围发生变化，请重新检查工作区成员、任务和计划后再确认。",
      );
    const removedActors =
      action === "delete_workspace"
        ? [...plan.botIds, ...plan.agentIds]
        : action === "delete_bot"
          ? [targetId]
          : [];
    const privateKeys = new Set(
      removedActors.length
        ? [
            ...removedActors.flatMap((key) => [key, `web:${key}`]),
            ...this.store
              .all("websites")
              .filter((p) => removedActors.includes(p.botId))
              .map((p) => `website-login:${p.id}`),
            ...this.store
              .all("tasks")
              .filter(
                (t) =>
                  removedActors.includes(t.botId) ||
                  plan.purgeTaskIds?.includes(t.id),
              )
              .map((t) => `browser-task:${t.id}`),
          ]
        : [],
    );
    if (action === "delete_workspace")
      for (const key of plan.scheduleIds) privateKeys.add(webhookKeyId(key));
    if (confirmation !== plan.confirmation)
      throw new Error("请先确认清理范围并输入确认文字");
    if (r.uploads.busy.size || r.uploads.processing.size)
      throw new Error("附件正在处理，请完成后再清理");
    if (
      r.workspaceChanging ||
      r.botWorkspaces.changing.size ||
      this.store
        .all("approvals")
        .some((a) => a.type === "credential" && a.status === "filling")
    )
      throw new Error("工作区或登录表单正在更新，请稍后再试");
    r.maintenanceBusy = true;
    let timer;
    try {
      const taskIds = new Set(plan.taskIds);
      for (const schedule of this.store.all("schedules"))
        if (
          action === "delete_workspace"
            ? plan.scheduleIds.includes(schedule.id)
            : this.scheduleMatches(action, targetId, schedule)
        )
          this.store.patch("schedules", schedule.id, {
            enabled: false,
            pausedByCleanup: now(),
          });
      for (const task of this.store.all("tasks"))
        if (taskIds.has(task.id) && !terminal(this.store.get("tasks", task.id)))
          r.control(task.id, "cancel");
      if (action === "delete_workspace")
        for (const taskId of taskIds) r.media.interruptTask(taskId, true);
      const settle = async () => {
        await Promise.allSettled(
          [...r.active.entries()]
            .filter(([key]) => taskIds.has(key))
            .map(([, value]) => value.promise),
        );
        await Promise.allSettled(
          [...r.media.inflight.entries()]
            .filter(([key]) =>
              taskIds.has(this.store.get("mediaJobs", key)?.taskId),
            )
            .map(([, value]) => value.promise),
        );
        await r.agents.close();
        await Promise.all(
          [...taskIds].map((key) => r.releaseTaskBrowser?.(key)),
        );
      };
      await Promise.race([
        settle(),
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error("任务尚未停止，已保留数据。请稍后重试清理。")),
            30000,
          );
        }),
      ]);
      clearTimeout(timer);
      if ([...r.active.keys()].some((key) => taskIds.has(key)))
        throw new Error("任务仍在退出，未删除数据，请稍后重试");
      const folder = path.join(this.store.directory, "maintenance-backups");
      mkdirSync(folder, { recursive: true });
      const backupPath = path.join(
        folder,
        `${now().replaceAll(":", "-")}-${id()}-${action}.sqlite`,
      );
      this.store.db.prepare("VACUUM INTO ?").run(backupPath);
      this.store.transaction(() => {
        if (action === "clear_tasks") {
          this.store.db
            .prepare("DELETE FROM records WHERE kind=?")
            .run("conversationReads");
          for (const kind of taskKinds)
            this.store.db.prepare("DELETE FROM records WHERE kind=?").run(kind);
          for (const table of [
            "messages",
            "calls",
            "context_entries",
            "events",
            "locks",
          ])
            this.store.db.exec(`DELETE FROM ${table}`);
          for (const kind of ["memories", "skills"])
            for (const entry of this.store.all(kind))
              if (entry.scope?.startsWith("task:"))
                this.store.delete(kind, entry.id);
          for (const entry of this.store.all("versions"))
            if (entry.snapshot?.scope?.startsWith("task:"))
              this.store.delete("versions", entry.id);
          // Keep downloaded/uploaded files, artifact metadata, personal memories and model usage.
          // They are user results/accounting, not live tasks, and cannot restart work.
          this.store.patch("settings", "global", {
            historyRevision: id("history_"),
          });
        } else if (action === "delete_workspace") {
          eraseWorkspaceRecords(r, plan, taskKinds);
          r.vault.forgetKeys(
            (key) =>
              privateKeys.has(key) ||
              removedActors.some((actor) =>
                key.startsWith(`browser-login:${actor}:`),
              ),
          );
        } else if (action === "delete_bot") {
          const space = r.botWorkspaces.forBot(targetId);
          if (space?.ownerBotId === targetId)
            this.store.delete("botWorkspaces", space.id);
          this.store.delete("conversationReads", `bot:${targetId}`);
          this.store.delete("bots", targetId);
          this.store.delete("botLibraries", targetId);
          for (const bot of this.store.all("bots"))
            if (bot.reviewerId === targetId)
              this.store.patch("bots", bot.id, { reviewerId: "" });
          for (const group of this.store.all("groups"))
            if (group.members.includes(targetId)) {
              const members = group.members.filter((key) => key !== targetId);
              this.store.patch("groups", group.id, {
                members,
                leaderId:
                  group.leaderId === targetId
                    ? members[0] || ""
                    : group.leaderId,
                reviewerId:
                  group.reviewerId === targetId ? "" : group.reviewerId,
              });
            }
          for (const entry of this.store.all("connections"))
            if (entry.botIds?.includes(targetId))
              this.store.patch("connections", entry.id, {
                botIds: entry.botIds.filter((key) => key !== targetId),
              });
          for (const entry of this.store.all("websites"))
            if (entry.botId === targetId)
              this.store.delete("websites", entry.id);
          for (const kind of ["memories", "skills"])
            for (const entry of this.store.all(kind))
              if (entry.scope === `bot:${targetId}`)
                this.store.delete(kind, entry.id);
          for (const entry of this.store.all("versions"))
            if (entry.snapshot?.scope === `bot:${targetId}`)
              this.store.delete("versions", entry.id);
          this.store.patch("settings", "global", { botsInitialized: true });
          r.vault.forgetKeys(
            (key) =>
              privateKeys.has(key) ||
              key.startsWith(`browser-login:${targetId}:`),
          );
        } else {
          this.store.delete("groups", targetId);
          this.store.delete("conversationReads", `group:${targetId}`);
          for (const kind of ["memories", "skills"])
            for (const entry of this.store.all(kind))
              if (entry.scope === `group:${targetId}`)
                this.store.delete(kind, entry.id);
          for (const entry of this.store.all("versions"))
            if (entry.snapshot?.scope === `group:${targetId}`)
              this.store.delete("versions", entry.id);
        }
      });
      const result = {
        ok: true,
        action,
        name: plan.name,
        affectedTasks: plan.taskCount,
        backupPath,
        filesPreserved: true,
        ...(action === "delete_workspace"
          ? {
              deletedConversationIds: plan.conversationIds,
              deletedBots: plan.botCount,
              deletedGroups: plan.groupCount,
              deletedTasks: plan.purgeTaskCount,
              deletedSchedules: plan.scheduleCount,
            }
          : {}),
      };
      r.record("maintenance_completed", null, result);
      r.changed();
      return result;
    } finally {
      clearTimeout(timer);
      r.maintenanceBusy = false;
    }
  }
}
