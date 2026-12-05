// Disposable projections: records/context_entries remain the source of truth.
// Triggers also cover direct SQL maintenance and transaction rollback.
export function installHistoryIndex(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_summaries (
      id TEXT PRIMARY KEY, seq INTEGER NOT NULL, root_id TEXT NOT NULL,
      bot_id TEXT, status TEXT, created TEXT, ephemeral INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS task_summary_root ON task_summaries(root_id);
    CREATE INDEX IF NOT EXISTS task_summary_bot ON task_summaries(bot_id,ephemeral,created DESC);
    CREATE INDEX IF NOT EXISTS task_summary_seq ON task_summaries(seq);
    CREATE INDEX IF NOT EXISTS task_summary_status_seq ON task_summaries(status,seq);
    CREATE INDEX IF NOT EXISTS task_summary_conversation ON task_summaries(json_extract(body,'$.conversationId'));
    CREATE INDEX IF NOT EXISTS task_summary_origin ON task_summaries(json_extract(body,'$.originConversationId'));
    CREATE INDEX IF NOT EXISTS task_summary_parent ON task_summaries(json_extract(body,'$.parentId'));
    CREATE INDEX IF NOT EXISTS task_summary_active ON task_summaries(root_id)
      WHERE status NOT IN ('completed','failed','cancelled');
    CREATE INDEX IF NOT EXISTS calls_task ON calls(task_id);
    CREATE INDEX IF NOT EXISTS events_task ON events(task_id,seq);
    CREATE INDEX IF NOT EXISTS messages_user_task ON messages(json_extract(body,'$.taskId'),seq)
      WHERE json_extract(body,'$.role')='user';
    CREATE INDEX IF NOT EXISTS records_task_ref ON records(kind,json_extract(body,'$.taskId'));
    CREATE INDEX IF NOT EXISTS review_requests_root ON records(json_extract(body,'$.rootId')) WHERE kind='contentReviewRequests';
    CREATE INDEX IF NOT EXISTS records_memory_source ON records(json_extract(body,'$.sourceTaskId')) WHERE kind='memories';
  `);
  const values = (p) => `${p}.id,${p}.rowid,
    COALESCE(NULLIF(json_extract(${p}.body,'$.rootId'),''),${p}.id),
    json_extract(${p}.body,'$.botId'),json_extract(${p}.body,'$.status'),
    json_extract(${p}.body,'$.createdAt'),CASE WHEN json_extract(${p}.body,'$.agent') IS NULL THEN 0 ELSE 1 END,
    json_set(json_remove(${p}.body,'$.protocol','$.steering'),'$.pendingSteering',COALESCE(json_array_length(${p}.body,'$.steering'),0))`;
  for (const event of ["INSERT", "UPDATE"])
    db.exec(`
    CREATE TRIGGER IF NOT EXISTS task_summary_${event.toLowerCase()} AFTER ${event} ON records WHEN NEW.kind='tasks'
    BEGIN INSERT INTO task_summaries VALUES (${values("NEW")}) ON CONFLICT(id) DO UPDATE SET
      seq=excluded.seq,root_id=excluded.root_id,bot_id=excluded.bot_id,status=excluded.status,
      created=excluded.created,ephemeral=excluded.ephemeral,body=excluded.body; END;
  `);
  db.exec(`CREATE TRIGGER IF NOT EXISTS task_summary_delete AFTER DELETE ON records WHEN OLD.kind='tasks'
    BEGIN DELETE FROM task_summaries WHERE id=OLD.id; END;
    INSERT INTO task_summaries SELECT ${values("r")} FROM records r
      WHERE r.kind='tasks' AND NOT EXISTS(SELECT 1 FROM task_summaries s WHERE s.id=r.id);`);
  db.function("history_lower", { deterministic: true }, (s) =>
    String(s ?? "").toLowerCase(),
  );
}

export function stateTasks(db) {
  return db
    .prepare(
      `WITH recent AS (SELECT root_id FROM task_summaries ORDER BY seq DESC LIMIT 250),
    roots AS (SELECT root_id FROM recent UNION SELECT root_id FROM task_summaries WHERE status NOT IN ('completed','failed','cancelled'))
    SELECT body FROM task_summaries WHERE root_id IN (SELECT root_id FROM roots) ORDER BY seq`,
    )
    .all()
    .map((r) => JSON.parse(r.body));
}
