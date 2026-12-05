import { id, now } from "./store.mjs";
import { Skills } from "./skills.mjs";

// A URL visited for research is not a binding to a website's requirements.
export function siteOrigin(value) {
  if (!String(value || "").trim()) return "";
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw new Error("网站范围请填写完整的 http:// 或 https:// 地址");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error("网站范围必须是无账号密码的 HTTP(S) 地址");
  return url.origin;
}

export class Knowledge {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
    this.skills = new Skills(this);
  }
  context(task) {
    if (task.knowledgeContext?.version === 1) {
      if (task.knowledgeContext.siteOrigin) return task.knowledgeContext;
      const saved = this.store.taskSummary(task.id);
      if (saved?.knowledgeContext?.siteOrigin) return saved.knowledgeContext;
      const website = this.runtime.websites?.inferTask(task);
      if (!website) return task.knowledgeContext;
      const bound = { ...task.knowledgeContext, siteOrigin: website };
      // Freeze the user's unambiguous website choice once. Later account or
      // reuse settings cannot silently remove or switch this task's background.
      if (saved)
        this.store.patch("tasks", task.id, { knowledgeContext: bound });
      return bound;
    }
    const root = this.store.taskSummary(task.rootId);
    return {
      version: 1,
      groupId: task.originGroupId || this.runtime.group(root || task)?.id || "",
      siteOrigin: "",
      linkedTaskIds: [],
    };
  }
  bind(parent, conversationId, website, contextTaskId) {
    if (parent) return structuredClone(this.context(parent));
    const group = conversationId.startsWith("group:")
      ? this.store.get("groups", conversationId.slice(6))
      : null;
    const context = {
      version: 1,
      groupId: group?.id || "",
      siteOrigin: siteOrigin(website ?? group?.siteOrigin),
      linkedTaskIds: [],
    };
    if (contextTaskId) {
      const prior = this.store.get("tasks", contextTaskId);
      if (
        !prior ||
        prior.parentId ||
        prior.status !== "completed" ||
        prior.conversationId !== conversationId ||
        this.context(prior).siteOrigin !== context.siteOrigin
      )
        throw new Error("只能沿用当前会话、同一网站范围内的已完成任务");
      context.linkedTaskIds = [
        ...new Set([prior.id, ...this.context(prior).linkedTaskIds]),
      ];
    }
    return context;
  }
  memoryTaskIds(task) {
    const ids = new Set(this.context(task).linkedTaskIds);
    let current = task;
    for (let depth = 0; current && depth < 24; depth++) {
      ids.add(current.id);
      current = current.parentId
        ? this.store.get("tasks", current.parentId)
        : null;
    }
    return ids;
  }
  visible(item, task) {
    const spaceId =
      item.botWorkspaceId ||
      this.store.get("tasks", item.sourceTaskId || "")?.botWorkspaceId;
    if (spaceId && spaceId !== task.botWorkspaceId && item.scope !== "global")
      return false;
    if (item.status === "personal" && item.scopeVersion === 1) {
      // A personal note is remembered by its author, with its original scope.
      // Other settings remain available via deliberate recall, not as instructions.
      if (task.agent || item.ownerBotId !== task.botId) return false;
      const context = this.context(task);
      return item.siteOrigin
        ? item.siteOrigin === context.siteOrigin &&
            (!item.groupId || item.groupId === context.groupId)
        : item.groupId
          ? item.groupId === context.groupId
          : item.sourceConversationId === task.conversationId;
    }
    // Unclassified legacy entries stay in the library for human review.
    if (
      item.scopeVersion !== 1 ||
      !["confirmed", "task_only"].includes(item.status)
    )
      return false;
    const context = this.context(task);
    if (item.siteOrigin && item.siteOrigin !== context.siteOrigin) return false;
    if (item.groupId && item.groupId !== context.groupId) return false;
    if (item.scope.startsWith("task:"))
      return this.memoryTaskIds(task).has(item.scope.slice(5));
    if (item.status !== "confirmed") return false;
    if (item.scope.startsWith("group:"))
      return item.scope === `group:${context.groupId}`;
    if (item.scope.startsWith("site:"))
      return (
        Boolean(context.siteOrigin) &&
        item.scope === `site:${context.siteOrigin}`
      );
    if (!["preference", "procedure"].includes(item.category)) return false;
    return (
      item.scope === "global" ||
      item.scope === `bot:${task.agent?.ownerBotId || task.botId}`
    );
  }
  snapshot(kind, item) {
    if (item)
      this.store.put("versions", {
        id: id("version_"),
        kind,
        recordId: item.id,
        snapshot: item,
        createdAt: now(),
      });
  }
  saveUser(kind, input) {
    if (!input.content?.trim() && !(kind === "skills" && input.baseSkillId))
      throw new Error("内容不能为空");
    const scope = String(input.scope || "");
    const existing = input.id ? this.store.get(kind, input.id) : null;
    const personal =
      kind === "memories" &&
      existing?.status === "personal" &&
      scope === existing.scope &&
      input.category === "context";
    let website = siteOrigin(input.siteOrigin),
      groupId = input.groupId || "";
    const category = input.category;
    if (!["preference", "context", "procedure"].includes(category))
      throw new Error("请明确选择内容类型及适用范围");
    if (kind === "skills" && category !== "procedure")
      throw new Error("技能请选择操作流程类型");
    if (kind === "memories" && category === "procedure")
      throw new Error("记忆请选择通用偏好或背景要求");
    if (scope === "global" || scope.startsWith("bot:")) {
      if (category === "context" && !personal)
        throw new Error("背景和要求只能保存到群组、网站或任务，不能全局共享");
      if (scope !== "global" && !this.store.get("bots", scope.slice(4)))
        throw new Error("Bot 不存在");
      if (!personal && (website || groupId))
        throw new Error("通用偏好请使用明确的共享范围，网站背景请使用网站范围");
    } else if (scope.startsWith("group:")) {
      if (!this.store.get("groups", scope.slice(6)))
        throw new Error("群组不存在");
      groupId = scope.slice(6);
    } else if (scope.startsWith("site:")) {
      const origin = siteOrigin(scope.slice(5));
      if (!origin || scope !== `site:${origin}`)
        throw new Error("请选择有效的网站范围");
      website = origin;
      if (groupId && !this.store.get("groups", groupId))
        throw new Error("群组不存在");
    } else if (scope.startsWith("task:")) {
      const task = this.store.get("tasks", scope.slice(5));
      if (!task) throw new Error("任务不存在");
      if (task.agent)
        throw new Error("临时 Agent 的记录不能设为长期记忆，请选择主任务");
      ({ siteOrigin: website, groupId } = this.context(task));
    } else throw new Error("请选择有效的记忆范围");
    const old = input.id ? this.store.get(kind, input.id) : null;
    if (input.id && !old) throw new Error("记录已不存在");
    let entry = {
      id: old?.id || id(kind === "skills" ? "skill_" : "memory_"),
      ...(kind === "skills"
        ? { name: input.name, description: input.description || "" }
        : { title: input.title, source: input.source || "用户编辑" }),
      content: input.content || "",
      scope,
      category,
      siteOrigin: website,
      groupId,
      scopeVersion: 1,
      status: personal ? "personal" : "confirmed",
      ...(personal
        ? {
            ownerBotId: existing.ownerBotId,
            sourceConversationId: existing.sourceConversationId,
            siteOrigin: existing.siteOrigin,
            groupId: existing.groupId,
          }
        : {}),
      createdBy: "user",
      ...(scope !== "global" &&
      (old?.botWorkspaceId ||
        this.store.get(
          "tasks",
          scope.startsWith("task:") ? scope.slice(5) : old?.sourceTaskId || "",
        )?.botWorkspaceId)
        ? {
            botWorkspaceId:
              old?.botWorkspaceId ||
              this.store.get("tasks", scope.slice(5))?.botWorkspaceId ||
              this.store.get("tasks", old?.sourceTaskId || "")?.botWorkspaceId,
          }
        : {}),
      sourceTaskId: old?.sourceTaskId || null,
      version: (old?.version || 0) + 1,
      createdAt: old?.createdAt || now(),
    };
    if (kind === "skills") entry = this.skills.prepareUser(old, entry, input);
    this.snapshot(kind, old);
    const item = this.store.put(kind, entry);
    this.runtime.changed();
    return item;
  }
  saveBot(kind, args, task, bot) {
    const personal =
      kind === "memories" && args.scope === "bot" && !bot.ephemeral;
    const scope = personal ? `bot:${bot.id}` : `task:${task.id}`,
      context = this.context(task);
    const titleKey = kind === "skills" ? "name" : "title";
    const old = this.store
      .all(kind)
      .find(
        (item) =>
          item.scope === scope &&
          (!personal ||
            (item.groupId === context.groupId &&
              item.siteOrigin === context.siteOrigin &&
              item.sourceConversationId === task.conversationId)) &&
          item.createdBy === "bot" &&
          item[titleKey] === args[titleKey],
      );
    const suggestedScope = bot.ephemeral
      ? ""
      : args.scope === "group" && context.groupId
        ? `group:${context.groupId}`
        : args.scope === "site" && context.siteOrigin
          ? `site:${context.siteOrigin}`
          : args.scope === "bot"
            ? `bot:${bot.id}`
            : args.scope === "global"
              ? "global"
              : "";
    let entry = {
      id: old?.id || id(kind === "skills" ? "skill_" : "memory_"),
      ...(kind === "skills"
        ? { name: args.name, description: args.description }
        : { title: args.title, source: args.source }),
      content: args.content,
      scope,
      category: kind === "skills" ? "procedure" : "context",
      siteOrigin: context.siteOrigin,
      groupId: context.groupId,
      scopeVersion: 1,
      status: personal ? "personal" : "task_only",
      ...(personal
        ? { ownerBotId: bot.id, sourceConversationId: task.conversationId }
        : {}),
      createdBy: "bot",
      botWorkspaceId: task.botWorkspaceId || null,
      suggestedScope: personal ? "" : suggestedScope,
      sourceTaskId: task.id,
      ownerAgentId: bot.ephemeral ? bot.id : null,
      version: (old?.version || 0) + 1,
      createdAt: old?.createdAt || now(),
    };
    if (kind === "skills")
      entry = this.skills.prepareBot(old, entry, args, task);
    this.snapshot(kind, old);
    const item = this.store.put(kind, entry);
    return {
      ...item,
      note: personal
        ? "已保存到这个 Bot 的个人记忆库，重启后保留；同范围自动读取，跨群或单聊可用 bot_recall 回忆。记录保留来源，旧要求和授权不自动适用于新任务。"
        : "已保存在本任务中，子任务可继承。跨任务共享需用户在记忆或技能页确认类型和范围；不要将它当作其他任务的指令。",
    };
  }
  forget(memoryId, task) {
    const item = this.store.get("memories", memoryId);
    if (
      !item ||
      item.createdBy !== "bot" ||
      !(
        item.scope === `task:${task.id}` ||
        (!task.agent &&
          item.status === "personal" &&
          item.ownerBotId === task.botId)
      )
    )
      throw new Error(
        "无权删除：只能删除本任务自动记录的记忆；共享记忆请由用户在记忆页修改",
      );
    this.snapshot("memories", item);
    this.store.delete("memories", item.id);
    return { deleted: true };
  }
  restoreVersion(versionId) {
    const version = this.store.get("versions", versionId);
    if (!version || !["skills", "memories"].includes(version.kind))
      throw new Error("版本不存在");
    const current = this.store.get(version.kind, version.recordId);
    const restored =
      version.kind === "skills"
        ? this.skills.restore(version.snapshot, current)
        : {
            ...version.snapshot,
            version: (current?.version || version.snapshot.version || 0) + 1,
          };
    this.snapshot(version.kind, current);
    this.store.put(version.kind, restored);
    this.runtime.changed();
    return { ok: true, needsReview: restored.status === "needs_review" };
  }
}
