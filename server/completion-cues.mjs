// Durable completion events are independent of chat read/unread markers.
// Only user-facing root tasks ring; member handoffs stay in the progress panel.
export function installCompletionCues(db) {
  db.exec(`
    SAVEPOINT completion_cue_schema;
    CREATE TABLE IF NOT EXISTS completion_cues (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
      completed_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS completion_cue_task ON completion_cues(task_id);
    DROP TRIGGER IF EXISTS completion_cue_update;
    CREATE TRIGGER IF NOT EXISTS completion_cue_update_v2 AFTER UPDATE ON records
      WHEN NEW.kind='tasks'
        AND json_extract(NEW.body,'$.status')='completed'
        AND COALESCE(json_extract(OLD.body,'$.status'),'')<>'completed'
        AND COALESCE(json_extract(NEW.body,'$.parentId'),'')=''
        AND COALESCE((SELECT json_extract(body,'$.completionSound') FROM records WHERE kind='settings' AND id='global'),1)<>0
      BEGIN INSERT INTO completion_cues(task_id,completed_at)
        VALUES(NEW.id,COALESCE(json_extract(NEW.body,'$.completedAt'),strftime('%Y-%m-%dT%H:%M:%fZ','now'))); END;
    CREATE TRIGGER IF NOT EXISTS completion_cue_delete AFTER DELETE ON records
      WHEN OLD.kind='tasks'
      BEGIN DELETE FROM completion_cues WHERE task_id=OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS completion_cue_muted AFTER UPDATE ON records
      WHEN NEW.kind='settings' AND NEW.id='global' AND json_extract(NEW.body,'$.completionSound')=0
      BEGIN INSERT INTO records(kind,id,body) VALUES('notificationState','completion',
        json_object('id','completion','seq',COALESCE((SELECT MAX(seq) FROM completion_cues),0)))
        ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body; END;
    RELEASE completion_cue_schema;
  `);
}

export function completionCueSequence(store) {
  return store.db
    .prepare("SELECT COALESCE(MAX(seq),0) seq FROM completion_cues")
    .get().seq;
}

export function claimCompletionCue(store, clock = Date.now()) {
  return store.transaction(() => {
    const previous = store.get("notificationState", "completion")?.seq || 0;
    const through = completionCueSequence(store);
    const settings = store.get("settings", "global") || {};
    const since = new Date(clock - 60_000).toISOString();
    const rows = store.db
      .prepare(
        `SELECT c.task_id FROM completion_cues c
      JOIN task_summaries t ON t.id=c.task_id
      WHERE c.seq>? AND c.seq<=? AND c.completed_at>=? AND t.status='completed'
      GROUP BY c.task_id`,
      )
      .all(previous, through, since);
    // Claim before playing: concurrent windows and reloads cannot ring twice.
    // Muted and stale notifications are consumed, never replayed on unmute.
    if (through > previous)
      store.put("notificationState", { id: "completion", seq: through });
    const enabled = settings.completionSound !== false;
    return {
      play: enabled && rows.length > 0,
      count: rows.length,
      volume: settings.completionVolume ?? 0.35,
    };
  });
}
