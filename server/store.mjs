import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { installHistoryIndex, stateTasks } from "./history-index.mjs";
import { installCompletionCues } from "./completion-cues.mjs";

export const id = (prefix = "") => `${prefix}${randomUUID()}`;
export const now = () => new Date().toISOString();
export class Store {
  constructor(directory) {
    mkdirSync(directory, { recursive: true });
    this.directory = directory;
    this.db = new DatabaseSync(path.join(directory, "xiaoyi.sqlite"));
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, conversation TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation,seq);
      CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS context_entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS context_task ON context_entries(task_id,seq);
      CREATE TABLE IF NOT EXISTS locks (resource TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, created TEXT NOT NULL, task_id TEXT, body TEXT NOT NULL);
      PRAGMA user_version=1;`);
    installHistoryIndex(this.db);
    installCompletionCues(this.db);
  }
  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    let result;
    try {
      result = fn();
      this.vault?.prepareCommit();
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
      } finally {
        this.vault?.rollback();
      }
      throw error;
    }
    this.vault?.finishCommit();
    return result;
  }
  get(kind, key) {
    const row = this.db
      .prepare("SELECT body FROM records WHERE kind=? AND id=?")
      .get(kind, key);
    return row ? JSON.parse(row.body) : null;
  }
  all(kind) {
    return this.db
      .prepare("SELECT body FROM records WHERE kind=? ORDER BY rowid")
      .all(kind)
      .map((r) => JSON.parse(r.body));
  }
  taskSummary(key) {
    const row = this.db
      .prepare("SELECT body FROM task_summaries WHERE id=?")
      .get(key);
    return row ? JSON.parse(row.body) : null;
  }
  taskTreeIds(taskId, { collectedOnly = false } = {}) {
    // Unary + removes the CTE's TEXT affinity (it does not convert the ID),
    // allowing SQLite to use the JSON parent-expression index for each hop.
    return this.db
      .prepare(
        `
      WITH RECURSIVE selected(id) AS (
        SELECT id FROM task_summaries WHERE id=?
        UNION
        SELECT child.id FROM selected parent JOIN task_summaries child
          ON json_extract(child.body,'$.parentId')=+parent.id
        WHERE ?=0 OR (child.status='completed' AND json_extract(child.body,'$.agentResultCollected')=1)
      ) SELECT id FROM selected
    `,
      )
      .all(taskId, Number(collectedOnly))
      .map((row) => row.id);
  }
  taskRecords(kind, taskIds, recordIds = []) {
    // Select via the task-reference and primary-key indexes. Keep durable
    // insertion order for version precedence without decoding unrelated rows.
    return this.db
      .prepare(
        `
      SELECT rowid AS position, body FROM records
      WHERE kind=? AND json_extract(body,'$.taskId') IN (SELECT value FROM json_each(?))
      UNION
      SELECT rowid AS position, body FROM records
      WHERE kind=? AND id IN (SELECT value FROM json_each(?)) ORDER BY position
    `,
      )
      .all(kind, JSON.stringify(taskIds), kind, JSON.stringify(recordIds))
      .map((row) => ({ position: row.position, value: JSON.parse(row.body) }));
  }
  tasksWithStatus(statuses) {
    return this.db
      .prepare(
        `SELECT r.body FROM task_summaries s
      JOIN records r ON r.kind='tasks' AND r.id=s.id
      WHERE s.status IN (SELECT value FROM json_each(?)) ORDER BY s.seq`,
      )
      .all(JSON.stringify(statuses))
      .map((row) => JSON.parse(row.body));
  }
  stateTasks() {
    return stateTasks(this.db);
  }
  tasksForBot(botId) {
    return this.db
      .prepare(
        "SELECT body FROM task_summaries WHERE bot_id=? AND ephemeral=0 ORDER BY created DESC,seq",
      )
      .all(botId)
      .map((r) => JSON.parse(r.body));
  }
  put(kind, value) {
    const result = { ...value, updatedAt: now() };
    this.db
      .prepare(
        "INSERT INTO records(kind,id,body) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body",
      )
      .run(kind, result.id, JSON.stringify(result));
    return result;
  }
  patch(kind, key, value) {
    const before = this.get(kind, key);
    if (!before) throw new Error("记录不存在");
    return this.put(kind, { ...before, ...value, id: key });
  }
  delete(kind, key) {
    this.db.prepare("DELETE FROM records WHERE kind=? AND id=?").run(kind, key);
  }
  message(conversation, role, content, extra = {}) {
    const value = {
      id: id("msg_"),
      conversation,
      role,
      content,
      createdAt: now(),
      ...extra,
    };
    this.db
      .prepare("INSERT INTO messages(id,conversation,body) VALUES(?,?,?)")
      .run(value.id, conversation, JSON.stringify(value));
    return value;
  }
  messages(conversation, limit = 150) {
    return this.db
      .prepare(
        "SELECT body FROM (SELECT seq,body FROM messages WHERE conversation=? ORDER BY seq DESC LIMIT ?) ORDER BY seq",
      )
      .all(conversation, limit)
      .map((r) => JSON.parse(r.body));
  }
  userTaskInputs(taskId) {
    return this.db
      .prepare(
        "SELECT json_extract(body,'$.content') AS content FROM messages WHERE json_extract(body,'$.role')='user' AND json_extract(body,'$.taskId')=? ORDER BY seq DESC LIMIT 200",
      )
      .all(taskId)
      .map((row) => row.content || "");
  }
  messagePage(
    conversation,
    { before = null, limit = 150, channel = "all" } = {},
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 150)
      throw new Error("消息分页大小应为 1–150。");
    if (before !== null && (!Number.isSafeInteger(before) || before < 1))
      throw new Error("消息游标无效。");
    const filters = {
      all: "",
      chat: "AND json_extract(body,'$.role') <> 'task_progress'",
      progress: "AND json_extract(body,'$.role') = 'task_progress'",
    };
    if (!Object.hasOwn(filters, channel)) throw new Error("消息类型无效。");
    const rows = this.db
      .prepare(
        `SELECT seq,body FROM messages WHERE conversation=? ${filters[channel]} AND (? IS NULL OR seq<?) ORDER BY seq DESC LIMIT ?`,
      )
      .all(conversation, before, before, limit + 1);
    const selected = rows.slice(0, limit).reverse();
    return {
      items: selected.map((r) => ({ ...JSON.parse(r.body), seq: r.seq })),
      beforeCursor: selected[0]?.seq ?? null,
      hasMore: rows.length > limit,
    };
  }
  contextMessages(
    conversation,
    excludeTaskId,
    limit = 18,
    allowedTaskIds = null,
  ) {
    return this.db
      .prepare(
        `SELECT body FROM (
      SELECT m.seq,m.body FROM messages m
      LEFT JOIN records t ON t.kind='tasks' AND t.id=json_extract(m.body,'$.taskId')
      WHERE m.conversation=? AND json_extract(m.body,'$.role') IN ('user','assistant')
        AND COALESCE(json_extract(m.body,'$.taskId'),'')<>?
        AND (? IS NULL OR json_extract(m.body,'$.taskId') IN (SELECT value FROM json_each(?)))
        AND COALESCE(json_extract(m.body,'$.interim'),0)=0
        AND json_extract(t.body,'$.parentId') IS NULL
        AND (t.id IS NULL OR json_extract(t.body,'$.status')='completed')
      ORDER BY m.seq DESC LIMIT ?) ORDER BY seq`,
      )
      .all(
        conversation,
        excludeTaskId,
        allowedTaskIds === null ? null : JSON.stringify(allowedTaskIds),
        JSON.stringify(allowedTaskIds || []),
        limit,
      )
      .map((row) => JSON.parse(row.body));
  }
  conversationPreviews(conversations) {
    // Reuse the conversation index; only a short preview crosses the API, never
    // the complete history or temporary agents' private work.
    const statement = this.db.prepare(`
      SELECT m.seq, substr(CASE WHEN json_extract(m.body,'$.role')='handoff'
        THEN COALESCE((SELECT json_extract(reply.body,'$.content') FROM messages reply
          WHERE reply.conversation=m.conversation
            AND json_extract(reply.body,'$.taskId')=json_extract(m.body,'$.taskId')
            AND json_extract(reply.body,'$.botId')=json_extract(t.body,'$.botId')
            AND json_extract(reply.body,'$.role')='assistant'
            AND COALESCE(json_extract(reply.body,'$.interim'),0)=0
          ORDER BY reply.seq DESC LIMIT 1), json_extract(m.body,'$.content'))
        ELSE json_extract(m.body,'$.content') END,1,500) AS text,
        json_array_length(m.body,'$.attachments') > 0 AS hasAttachments
      FROM messages m
      LEFT JOIN records t ON t.kind='tasks' AND t.id=json_extract(m.body,'$.taskId')
      WHERE m.conversation=? AND ((json_extract(m.body,'$.role') IN ('user','assistant')
        AND COALESCE(json_extract(m.body,'$.interim'),0)=0
        AND json_extract(m.body,'$.parentId') IS NULL
        AND (json_extract(t.body,'$.parentId') IS NULL OR (
          json_extract(t.body,'$.source')='delegation'
          AND json_extract(t.body,'$.agent') IS NULL
          AND json_extract(t.body,'$.botId')=json_extract(m.body,'$.botId')
          AND m.conversation='bot:' || json_extract(t.body,'$.botId')
        ))) OR (
          json_extract(m.body,'$.role')='handoff'
          AND json_extract(m.body,'$.handoff.stage') IN ('completed','collected')
          AND json_extract(t.body,'$.status')='completed'
          AND json_extract(t.body,'$.source')='delegation'
          AND json_extract(t.body,'$.agent') IS NULL
        ))
      ORDER BY m.seq DESC LIMIT 1`);
    return Object.fromEntries(
      conversations.flatMap((conversation) => {
        const row = statement.get(conversation);
        return row
          ? [
              [
                conversation,
                { ...row, hasAttachments: Boolean(row.hasAttachments) },
              ],
            ]
          : [];
      }),
    );
  }
  conversationCompletions(conversations) {
    // Use the durable message sequence, not the recent 250 tasks or timestamps.
    // Only completed task results count; progress and failures never turn blue.
    const statement = this.db.prepare(`
      SELECT MAX(m.seq) AS seq FROM messages m
      JOIN records t ON t.kind='tasks' AND t.id=json_extract(m.body,'$.taskId')
      WHERE m.conversation=? AND json_extract(t.body,'$.status')='completed'
        AND ((json_extract(m.body,'$.role')='assistant'
          AND COALESCE(json_extract(m.body,'$.interim'),0)=0)
          OR (json_extract(m.body,'$.role')='handoff'
            AND json_extract(m.body,'$.handoff.stage')='completed'))`);
    return Object.fromEntries(
      conversations.map((conversation) => [
        conversation,
        {
          seq: statement.get(conversation).seq || 0,
          readSeq: this.get("conversationReads", conversation)?.seq || 0,
        },
      ]),
    );
  }
  markConversationRead(conversation, throughSeq) {
    if (!Number.isSafeInteger(throughSeq) || throughSeq < 1)
      throw new Error("已读消息游标无效。");
    // A delayed acknowledgement must not mark newer messages or another chat.
    if (
      !this.db
        .prepare("SELECT 1 FROM messages WHERE conversation=? AND seq=?")
        .get(conversation, throughSeq)
    )
      throw new Error("消息不属于此会话。");
    const previous = this.get("conversationReads", conversation);
    if (throughSeq <= (previous?.seq || 0)) return false;
    this.put("conversationReads", { id: conversation, seq: throughSeq });
    return true;
  }
  call(key) {
    const row = this.db.prepare("SELECT body FROM calls WHERE id=?").get(key);
    return row ? JSON.parse(row.body) : null;
  }
  appendContext(taskId, message) {
    return Number(
      this.db
        .prepare("INSERT INTO context_entries(task_id,body) VALUES(?,?)")
        .run(taskId, JSON.stringify(message)).lastInsertRowid,
    );
  }
  contextEntry(seq) {
    const row = this.db
      .prepare("SELECT * FROM context_entries WHERE seq=?")
      .get(seq);
    return row ? { ...row, message: JSON.parse(row.body) } : null;
  }
  contextCount(taskId) {
    return this.db
      .prepare("SELECT count(*) AS n FROM context_entries WHERE task_id=?")
      .get(taskId).n;
  }
  recentContext(taskId, limit = 128) {
    return this.db
      .prepare(
        "SELECT seq,body FROM (SELECT seq,body FROM context_entries WHERE task_id=? ORDER BY seq DESC LIMIT ?) ORDER BY seq",
      )
      .all(taskId, Math.max(1, Math.min(128, Math.trunc(limit) || 128)))
      .map((row) => ({ ...JSON.parse(row.body), _contextId: row.seq }));
  }
  searchContext(taskId, query, offset = 0) {
    // Search original evidence, not an earlier search quoting that evidence.
    // Old archives lack _toolName; their saved call receipt supplies the name.
    const scope = `c.task_id=?
      AND COALESCE(json_extract(c.body,'$._toolName'),'') NOT IN ('history_search','history_read')
      AND NOT (json_extract(c.body,'$.role')='tool' AND EXISTS (
        SELECT 1 FROM calls receipt WHERE receipt.id=c.task_id || ':' || json_extract(c.body,'$.tool_call_id')
          AND json_extract(receipt.body,'$.name') IN ('history_search','history_read'))) `;
    const match = (
      term,
    ) => `(instr(history_lower(json_remove(c.body,'$.tool_calls')),history_lower(${term}))>0
        OR EXISTS (SELECT 1 FROM json_each(c.body,'$.tool_calls') tc
          WHERE COALESCE(json_extract(tc.value,'$.function.name'),'') NOT IN ('history_search','history_read')
            AND instr(history_lower(tc.value),history_lower(${term}))>0))`;
    let where = scope + `AND ${match("?")}`;
    let params = [taskId, query, query];
    let total = this.db
      .prepare(`SELECT count(*) AS n FROM context_entries c WHERE ${where}`)
      .get(...params).n;
    const terms = [
      ...new Set(String(query).trim().split(/\s+/u).filter(Boolean)),
    ].slice(0, 8);
    let matchMode = "exact_phrase";
    if (!total && terms.length > 1) {
      // A model often supplies several keywords as if this were a search
      // engine. Fall back only within the same authorized task, and label it
      // explicitly: a keyword hit is evidence to inspect, not a proven fact.
      where =
        scope +
        `AND EXISTS (SELECT 1 FROM json_each(?) keyword WHERE ${match("keyword.value")})`;
      params = [taskId, JSON.stringify(terms)];
      total = this.db
        .prepare(`SELECT count(*) AS n FROM context_entries c WHERE ${where}`)
        .get(...params).n;
      matchMode = "any_keyword";
    }
    return {
      total,
      matchMode,
      ...(matchMode === "any_keyword" ? { searchTerms: terms } : {}),
      rows: this.db
        .prepare(
          `SELECT c.* FROM context_entries c WHERE ${where} ORDER BY seq DESC LIMIT 5 OFFSET ?`,
        )
        .all(...params, offset)
        .map((row) => ({
          ref: `context:${row.seq}`,
          message: JSON.parse(row.body),
        })),
    };
  }
  searchMessages(conversation, query, offset = 0, allowedTaskIds = null) {
    const where =
      "conversation=? AND json_extract(body,'$.role') IN ('user','assistant') AND instr(lower(body),lower(?))>0 AND (? IS NULL OR json_extract(body,'$.taskId') IN (SELECT value FROM json_each(?)))";
    const params = [
      conversation,
      query,
      allowedTaskIds === null ? null : JSON.stringify(allowedTaskIds),
      JSON.stringify(allowedTaskIds || []),
    ];
    return {
      total: this.db
        .prepare(`SELECT count(*) AS n FROM messages WHERE ${where}`)
        .get(...params).n,
      rows: this.db
        .prepare(
          `SELECT * FROM messages WHERE ${where} ORDER BY seq DESC LIMIT 5 OFFSET ?`,
        )
        .all(...params, offset)
        .map((row) => ({
          ref: `message:${row.id}`,
          message: JSON.parse(row.body),
        })),
    };
  }
  messageById(key) {
    const row = this.db
      .prepare("SELECT body FROM messages WHERE id=?")
      .get(key);
    return row ? JSON.parse(row.body) : null;
  }
  saveCall(value) {
    this.db
      .prepare(
        "INSERT INTO calls(id,task_id,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
      )
      .run(value.id, value.taskId, JSON.stringify(value));
    return value;
  }
  calls(taskId) {
    return this.db
      .prepare("SELECT body FROM calls WHERE task_id=?")
      .all(taskId)
      .map((r) => JSON.parse(r.body));
  }
  recentCalls(taskId, limit = 160) {
    return this.db
      .prepare(
        "SELECT body FROM (SELECT rowid,body FROM calls WHERE task_id=? ORDER BY rowid DESC LIMIT ?) ORDER BY rowid",
      )
      .all(taskId, limit)
      .map((r) => JSON.parse(r.body));
  }
  event(type, taskId, detail = {}) {
    const value = { type, ...detail };
    this.db
      .prepare("INSERT INTO events(created,task_id,body) VALUES(?,?,?)")
      .run(now(), taskId || null, JSON.stringify(value));
  }
  events(taskId, limit = 200) {
    return this.db
      .prepare(
        "SELECT * FROM (SELECT * FROM events WHERE task_id=? ORDER BY seq DESC LIMIT ?) ORDER BY seq",
      )
      .all(taskId, limit)
      .map((r) => ({
        seq: r.seq,
        createdAt: r.created,
        ...JSON.parse(r.body),
      }));
  }
  lock(resource, owner, duration = 120_000) {
    return this.lockMany([resource], owner, duration);
  }
  lockMany(resources, owner, duration = 120_000) {
    return this.transaction(() => {
      for (const resource of resources) {
        const existing = this.db
          .prepare("SELECT * FROM locks WHERE resource=?")
          .get(resource);
        if (
          existing &&
          existing.owner !== owner &&
          existing.expires > Date.now()
        )
          return false;
      }
      for (const resource of resources) {
        this.db
          .prepare(
            "INSERT INTO locks VALUES(?,?,?) ON CONFLICT(resource) DO UPDATE SET owner=excluded.owner,expires=excluded.expires",
          )
          .run(resource, owner, Date.now() + duration);
      }
      return true;
    });
  }
  unlock(resource, owner) {
    this.db
      .prepare("DELETE FROM locks WHERE resource=? AND owner=?")
      .run(resource, owner);
  }
  renew(resource, owner, duration = 180_000) {
    this.db
      .prepare("UPDATE locks SET expires=? WHERE resource=? AND owner=?")
      .run(Date.now() + duration, resource, owner);
  }
  close() {
    this.db.close();
  }
}
