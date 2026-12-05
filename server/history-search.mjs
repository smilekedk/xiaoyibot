// Filter and page inside SQLite; only the requested rows become JS objects.
export function libraryPage(store, botId, { query, offset, excludeTaskId }) {
  const db = store.db;
  const owner = `(json_extract(m.body,'$.scope')='bot:'||? OR
    (json_extract(m.body,'$.scope')='task:'||json_extract(m.body,'$.sourceTaskId') AND EXISTS
      (SELECT 1 FROM task_summaries s WHERE s.id=json_extract(m.body,'$.sourceTaskId') AND s.bot_id=? AND s.ephemeral=0)))`;
  const memoryFilter = `m.kind='memories' AND ${owner} AND (?='' OR instr(history_lower(COALESCE(json_extract(m.body,'$.title'),'')||' '||COALESCE(json_extract(m.body,'$.content'),'')),?)>0)`;
  const memoryArgs = [botId, botId, query, query];
  const taskFilter = `s.bot_id=? AND s.ephemeral=0 AND s.id<>? AND (?='' OR
    instr(history_lower(json_extract(s.body,'$.goal')),?)>0 OR
    instr(history_lower(json_extract(s.body,'$.result')),?)>0 OR
    instr(history_lower(json_extract(s.body,'$.contextCheckpoint.content')),?)>0 OR
    EXISTS(SELECT 1 FROM records m WHERE m.kind='memories' AND json_extract(m.body,'$.sourceTaskId')=s.id
      AND (json_extract(m.body,'$.scope')='bot:'||s.bot_id OR json_extract(m.body,'$.scope')='task:'||s.id)
      AND instr(history_lower(json_extract(m.body,'$.content')),?)>0) OR
    EXISTS(SELECT 1 FROM context_entries e WHERE e.task_id=s.id AND instr(history_lower(json_extract(e.body,'$.content')),?)>0))`;
  const args = [
    botId,
    excludeTaskId || "",
    query,
    query,
    query,
    query,
    query,
    query,
  ];
  const total = db
    .prepare(`SELECT COUNT(*) AS n FROM task_summaries s WHERE ${taskFilter}`)
    .get(...args).n;
  const memoryTotal = db
    .prepare(`SELECT COUNT(*) AS n FROM records m WHERE ${memoryFilter}`)
    .get(...memoryArgs).n;
  return {
    total,
    memoryTotal,
    tasks: db
      .prepare(
        `SELECT s.body FROM task_summaries s WHERE ${taskFilter} ORDER BY created DESC,seq LIMIT 6 OFFSET ?`,
      )
      .all(...args, offset)
      .map((r) => JSON.parse(r.body)),
    memories: db
      .prepare(
        `SELECT m.body FROM records m WHERE ${memoryFilter} ORDER BY m.rowid LIMIT 6 OFFSET ?`,
      )
      .all(...memoryArgs, offset)
      .map((r) => JSON.parse(r.body)),
  };
}
