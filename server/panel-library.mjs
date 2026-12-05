import { publicAttachment } from "./uploads.mjs";

const PAGE_SIZE = 16;
const scopeSql = `WITH RECURSIVE visible(id) AS (
  SELECT id FROM task_summaries WHERE json_extract(body,'$.conversationId')=? OR json_extract(body,'$.originConversationId')=?
  UNION SELECT s.id FROM task_summaries s JOIN visible v ON json_extract(s.body,'$.parentId')=v.id
)`;

// Human-facing library, never injected into a model's context. Reuse the same
// conversation lineage as the chat panel; do not load complete task protocols.
export function panelLibrary(runtime, args) {
  const store = runtime.store;
  const conversationId = String(args.conversationId || "");
  const [type, id] = conversationId.split(":");
  if (!["bot", "group"].includes(type) || conversationId !== `${type}:${id}`)
    throw new Error("请选择有效的 Bot 或群聊。");
  const owner = store.get(type === "bot" ? "bots" : "groups", id);
  if (!owner) throw new Error("Bot 或群聊已不存在。");
  const bot = type === "bot" ? owner : store.get("bots", owner.leaderId);
  if (!bot) throw new Error("群聊尚未设置负责人。");
  const taskId = String(args.taskId || "");
  const task = taskId ? store.taskSummary(taskId) : null;
  if (
    taskId &&
    (!task ||
      !store.db
        .prepare(`${scopeSql} SELECT id FROM visible WHERE id=?`)
        .get(conversationId, conversationId, taskId))
  )
    throw new Error("该任务不属于当前会话。");
  const kind = args.kind || "files";
  if (!["files", "memories", "skills"].includes(kind))
    throw new Error("无效的资料类型。");
  const before =
    args.before === undefined || args.before === ""
      ? null
      : Number(args.before);
  if (before !== null && (!Number.isSafeInteger(before) || before < 1))
    throw new Error("分页位置无效。");
  const offset = Number(args.offset || 0);
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error("读取位置无效。");
  const query = String(args.query || "")
    .trim()
    .toLowerCase()
    .slice(0, 200);
  const knowledgeTask = task || {
    id: `panel:${conversationId}`,
    botId: bot.id,
    conversationId,
    botWorkspaceId: bot.botWorkspaceId || null,
    knowledgeContext: {
      version: 1,
      groupId: type === "group" ? id : "",
      siteOrigin: type === "group" ? owner.siteOrigin || "" : "",
      linkedTaskIds: [],
    },
  };
  if (kind !== "files") {
    const visible = (item) =>
      kind === "skills"
        ? runtime.knowledge.skills.visible(item, knowledgeTask)
        : runtime.knowledge.visible(item, knowledgeTask);
    if (args.id) {
      const item = store.get(kind, args.id);
      if (!item || !visible(item))
        throw new Error("这份资料不适用于所选范围。");
      const content = runtime.vault.redact(String(item.content || ""));
      return {
        id: item.id,
        title: item.title || item.name,
        content: content.slice(offset, offset + 6000),
        nextOffset: offset + 6000 < content.length ? offset + 6000 : null,
      };
    }
    const entries = [];
    for (const row of store.db
      .prepare(
        "SELECT rowid AS seq,body FROM records WHERE kind=? AND (? IS NULL OR rowid<?) ORDER BY rowid DESC",
      )
      .iterate(kind, before, before)) {
      const item = JSON.parse(row.body);
      if (
        !visible(item) ||
        (query &&
          !`${item.title || item.name} ${item.content}`
            .toLowerCase()
            .includes(query))
      )
        continue;
      entries.push({
        seq: row.seq,
        id: item.id,
        title: item.title || item.name,
        scope: item.scope,
        siteOrigin: item.siteOrigin,
        groupId: item.groupId,
        content: String(item.content || "").slice(0, 280),
      });
      if (entries.length > PAGE_SIZE) break;
    }
    return {
      items: entries.slice(0, PAGE_SIZE),
      next: entries.length > PAGE_SIZE ? entries[PAGE_SIZE - 1].seq : null,
      context: {
        botName: runtime.getBot(knowledgeTask.botId)?.name || bot.name,
        ...runtime.knowledge.context(knowledgeTask),
      },
    };
  }
  // A selected task includes its descendants; otherwise the entire conversation
  // lineage is used, including old rows no longer present in /state.
  const cte = taskId
    ? `WITH RECURSIVE visible(id) AS (
    SELECT id FROM task_summaries WHERE id=?
    UNION SELECT s.id FROM task_summaries s JOIN visible v ON json_extract(s.body,'$.parentId')=v.id
  )`
    : scopeSql;
  const rows = store.db
    .prepare(
      `${cte}
    SELECT r.rowid AS seq,r.kind,r.body,s.body AS task FROM records r
    LEFT JOIN task_summaries s ON s.id=json_extract(r.body,'$.taskId')
    WHERE r.kind IN ('artifacts','uploads') AND (? IS NULL OR r.rowid<?)
    AND (r.kind='artifacts' OR json_extract(r.body,'$.status')='attached')
    AND (json_extract(r.body,'$.taskId') IN (SELECT id FROM visible)
      OR (r.kind='uploads' AND ?='' AND json_extract(r.body,'$.conversationId')=?)
      OR (r.kind='artifacts' AND r.id IN (
        SELECT json_extract(i.value,'$.id') FROM task_summaries v,
        json_each(v.body,'$.inputArtifacts') i WHERE v.id IN (SELECT id FROM visible))))
    AND (?='' OR instr(history_lower(COALESCE(json_extract(r.body,'$.name'),json_extract(r.body,'$.title'),'')||' '||COALESCE(json_extract(s.body,'$.goal'),'')),?)>0)
    ORDER BY r.rowid DESC LIMIT ?`,
    )
    .all(
      ...(taskId ? [taskId] : [conversationId, conversationId]),
      before,
      before,
      taskId,
      conversationId,
      query,
      query,
      PAGE_SIZE + 1,
    );
  const items = rows.slice(0, PAGE_SIZE).map((row) => {
    const item = JSON.parse(row.body),
      source = row.task ? JSON.parse(row.task) : null;
    return {
      ...(row.kind === "uploads"
        ? publicAttachment(item)
        : {
            id: item.id,
            title: item.title || item.name,
            path: item.path,
            kind: item.kind,
            mime: item.mime,
            size: item.size,
          }),
      seq: row.seq,
      recordKind: row.kind,
      taskId: item.taskId,
      goal: source?.goal?.slice(0, 160),
      conversationId:
        source?.originConversationId ||
        source?.conversationId ||
        item.conversationId,
      siteOrigin: source?.knowledgeContext?.siteOrigin || "",
      createdAt: item.createdAt,
    };
  });
  return {
    items,
    next: rows.length > PAGE_SIZE ? rows[PAGE_SIZE - 1].seq : null,
  };
}
