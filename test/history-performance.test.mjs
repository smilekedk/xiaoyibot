import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { Store } from "../server/store.mjs";

test("scheduler queries fetch only eligible task bodies, preserve complete state and observe status changes", async (t) => {
  const f = controlFixture(t),
    archived = f.root(),
    queued = f.root(),
    waiting = f.root();
  const protocol = [
    { role: "assistant", content: "large historical context ".repeat(40000) },
  ];
  f.store.patch("tasks", archived.id, { status: "completed", protocol });
  f.store.patch("tasks", queued.id, {
    status: "queued",
    protocol: [{ role: "assistant", content: "current context" }],
    steering: [{ content: "current correction" }],
  });
  f.store.patch("tasks", waiting.id, { status: "waiting_media" });
  assert.deepEqual(f.store.tasksWithStatus(["queued"]), [
    f.store.get("tasks", queued.id),
  ]);
  assert.deepEqual(f.store.tasksWithStatus([]), []);
  assert.throws(
    () =>
      f.store.transaction(() => {
        f.store.patch("tasks", archived.id, { status: "queued" });
        throw Error("rollback");
      }),
    /rollback/,
  );
  assert.equal(f.store.tasksWithStatus(["queued"]).length, 1);
  const all = f.store.all.bind(f.store);
  f.store.all = (kind) => {
    if (kind === "tasks")
      throw Error("scheduler scanned historical task bodies");
    return all(kind);
  };
  const scheduled = [];
  f.runtime.run = async (id) => {
    scheduled.push(id);
  };
  f.runtime.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.store.get("tasks", waiting.id).status, "queued");
  assert(scheduled.includes(queued.id));
  assert.equal(scheduled.includes(archived.id), false);
  assert.deepEqual(f.store.get("tasks", archived.id).protocol, protocol);
});

test("history projection tracks SQL updates, delete and rollback, restores on upgrade without changing full protocols", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  const protocol = [{ role: "user", content: "原始上下文".repeat(2000) }];
  f.store.patch("tasks", task.id, {
    protocol,
    steering: [{ content: "补充" }],
  });
  assert.equal(f.store.taskSummary(task.id).protocol, undefined);
  assert.equal(f.store.taskSummary(task.id).pendingSteering, 1);
  assert.deepEqual(f.store.get("tasks", task.id).protocol, protocol);
  assert.throws(() =>
    f.store.transaction(() => {
      f.store.patch("tasks", task.id, { goal: "未提交" });
      throw Error("rollback");
    }),
  );
  assert.equal(f.store.taskSummary(task.id).goal, task.goal);
  f.store.db
    .prepare(
      "UPDATE records SET body=json_set(body,'$.goal',?) WHERE kind='tasks' AND id=?",
    )
    .run("直接 SQL 修改", task.id);
  assert.equal(f.store.taskSummary(task.id).goal, "直接 SQL 修改");
  f.store.db.exec("DELETE FROM task_summaries");
  const reopened = new Store(f.store.directory);
  assert.equal(reopened.taskSummary(task.id).goal, "直接 SQL 修改");
  reopened.close();
  f.store.delete("tasks", task.id);
  assert.equal(f.store.taskSummary(task.id), null);
});

test("state includes old active tasks and full recent root chains but excludes cold unrelated history", (t) => {
  const f = controlFixture(t),
    old = f.root();
  f.store.patch("tasks", old.id, { status: "completed" });
  const paused = f.root();
  f.store.patch("tasks", paused.id, { status: "paused" });
  const parent = f.root();
  f.store.patch("tasks", parent.id, { status: "completed" });
  for (let i = 0; i < 320; i++)
    f.store.put("tasks", {
      ...old,
      id: `cold-${i}`,
      rootId: `cold-${i}`,
      status: "completed",
    });
  f.store.put("tasks", {
    ...old,
    id: "recent-child",
    parentId: parent.id,
    rootId: parent.id,
    status: "completed",
  });
  const ids = new Set(f.store.stateTasks().map((t) => t.id));
  assert(ids.has(parent.id));
  assert(ids.has("recent-child"));
  assert(ids.has(paused.id));
  assert(!ids.has(old.id));
  assert(!ids.has("cold-0"));
  assert(
    f.store.db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT body FROM task_summaries WHERE bot_id=? AND ephemeral=0 ORDER BY created DESC",
      )
      .all(f.bot.id)
      .some((r) => r.detail.includes("task_summary_bot")),
  );
});

test("library search pages original ownership, Unicode, archived text and scoped memories without full task enumeration", (t) => {
  const f = controlFixture(t),
    base = f.root();
  for (let i = 0; i < 19; i++)
    f.store.put("tasks", {
      ...base,
      id: `own-${i}`,
      rootId: `own-${i}`,
      goal: `ÉTUDE ${i}`,
      status: "completed",
    });
  const other = f.runtime.saveBot({ name: "另一个 Bot" });
  f.store.put("tasks", {
    ...base,
    id: "other-task",
    botId: other.id,
    goal: "ÉTUDE private",
  });
  f.store.put("tasks", {
    ...base,
    id: "ephemeral-task",
    agent: { id: "temporary" },
    goal: "ÉTUDE temporary",
  });
  f.store.put("memories", {
    id: "peer-note",
    sourceTaskId: "own-1",
    scope: `bot:${other.id}`,
    content: "ONLY PEER",
    title: "private",
  });
  f.runtime.contexts.archive("own-2", {
    role: "user",
    content: "archived needle",
  });
  const all = f.store.all.bind(f.store);
  f.store.all = (kind) => {
    assert.notEqual(kind, "tasks");
    return all(kind);
  };
  const first = f.runtime.botLibrary.recall(f.bot.id, { query: "étude" });
  assert.equal(first.total, 19);
  assert.equal(first.items.length, 6);
  assert.equal(first.nextOffset, 6);
  assert.equal(
    f.runtime.botLibrary.recall(f.bot.id, { query: "ONLY PEER" }).total,
    0,
  );
  assert.equal(
    f.runtime.botLibrary.recall(f.bot.id, { query: "archived needle" }).items[0]
      .taskId,
    "own-2",
  );
  assert.equal(
    f.runtime.botLibrary.recall(f.bot.id, { query: "étude", offset: 18 }).items
      .length,
    1,
  );
  assert.equal(
    f.runtime.botLibrary.recall(f.bot.id, { query: "étude", offset: 99 }).total,
    19,
  );
});

test("usage aggregation keeps timezone boundaries and excludes cached/reasoning double counting", (t) => {
  const f = controlFixture(t);
  for (const [id, at] of [
    ["a", "2026-01-01T23:30:00Z"],
    ["b", "2026-01-02T01:00:00Z"],
  ])
    f.store.put("modelUsage", {
      id,
      createdAt: at,
      botId: f.bot.id,
      botName: f.bot.name,
      model: "fixture",
      provider: "fixture",
      connectionId: "fixture",
      input: 100,
      output: 20,
      cached: 50,
      reasoning: 10,
    });
  const china = f.runtime.usage.summary({
    from: "2026-01-02",
    to: "2026-01-02",
    timeZone: "Asia/Shanghai",
  });
  assert.equal(china.total.requests, 2);
  assert.equal(china.total.input, 200);
  assert.equal(china.total.output, 40);
  assert.equal(china.days.length, 1);
  assert.equal(
    f.runtime.usage.summary({
      from: "2026-01-01",
      to: "2026-01-01",
      timeZone: "UTC",
    }).total.requests,
    1,
  );
});
