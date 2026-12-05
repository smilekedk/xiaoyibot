import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { writeFileSync, unlinkSync, renameSync } from "node:fs";
import { controlFixture } from "./control-fixture.mjs";
import { serve } from "../server/http.mjs";
import { hash } from "../server/runtime.mjs";

test("three paused media jobs do not starve a later runnable job and inflight jobs respect capacity", async (t) => {
  const f = controlFixture(t);
  const roots = Array.from({ length: 5 }, () => f.root());
  for (let i = 0; i < roots.length; i++) {
    f.store.patch("tasks", roots[i].id, {
      status: i < 3 ? "paused" : "waiting_media",
    });
    f.store.put("mediaJobs", {
      id: `queued-${i}`,
      taskId: roots[i].id,
      botId: f.bot.id,
      status: "queued",
      nextPollAt: 0,
      artifactIds: [],
    });
  }
  const polled = [];
  f.runtime.media.poll = async (key) => {
    polled.push(key);
  };
  for (let i = 0; i < 5; i++) f.runtime.media.tick();
  assert.equal(polled.filter((id) => id === "queued-3").length, 5);
  assert.ok(!polled.includes("queued-0"));
  polled.length = 0;
  f.runtime.media.inflight.set("queued-3", { promise: Promise.resolve() });
  f.runtime.media.tick();
  assert.deepEqual(polled, ["queued-4"]);
  f.runtime.media.inflight.clear();
  f.store.patch("tasks", roots[0].id, { status: "waiting_media" });
  polled.length = 0;
  f.runtime.media.tick();
  assert.deepEqual(polled, ["queued-0", "queued-3", "queued-4"]);
});
test("delegated out-of-group schedules can be listed and paused, retain source context when fired, and remain isolated", async (t) => {
  const f = controlFixture(t);
  const other = f.runtime.saveBot({ name: "群外接收者" });
  const group = f.runtime.saveGroup({
    name: "来源群",
    members: [f.bot.id],
    leaderId: f.bot.id,
    siteOrigin: "https://one.example",
  });
  const parent = f.runtime.enqueue({
    botId: f.bot.id,
    conversationId: `group:${group.id}`,
    goal: "请安排每周工作",
  });
  const child = f.runtime.enqueue({
    botId: other.id,
    parentId: parent.id,
    conversationId: `bot:${other.id}`,
    goal: "安排计划",
  });
  const plan = await f.exec(
    child,
    "schedule_create",
    {
      name: "来源计划",
      prompt: "检查源网站",
      kind: "weekly",
      time: "09:00",
      minutes: 60,
      weekdays: [1],
    },
    "create-plan",
  );
  assert.equal(plan.scopeConversationId, `group:${group.id}`);
  assert.equal(plan.botId, other.id);
  assert.equal(plan.conversationId, `bot:${other.id}`);
  assert.equal((await f.exec(child, "schedule_list", {})).length, 1);
  assert.equal(
    (await f.exec(child, "schedule_toggle", { id: plan.id, enabled: false }))
      .enabled,
    false,
  );
  const outsider = f.runtime.enqueue({
    botId: other.id,
    goal: "独立任务",
    siteOrigin: "https://two.example",
  });
  assert.deepEqual(await f.exec(outsider, "schedule_list", {}), []);
  assert.match(
    (await f.exec(outsider, "schedule_toggle", { id: plan.id, enabled: true }))
      .error,
    /不属于/,
  );
  // Legacy plans infer scope from their durable creation call ID.
  const legacy = { ...f.store.get("schedules", plan.id) };
  delete legacy.scopeConversationId;
  delete legacy.creationTaskId;
  f.store.put("schedules", legacy);
  await f.restart();
  assert.equal((await f.exec(child, "schedule_list", {})).length, 1);
  const next = f.runtime.enqueue({
    botId: plan.botId,
    conversationId: plan.conversationId,
    source: `schedule:${plan.id}`,
    goal: plan.prompt,
    siteOrigin: plan.siteOrigin,
  });
  assert.equal(next.originGroupId, group.id);
  assert.equal(next.knowledgeContext.groupId, group.id);
  assert.equal(next.knowledgeContext.siteOrigin, "https://one.example");
  assert.deepEqual(next.knowledgeContext.linkedTaskIds, []);
  assert.equal(next.parentId, null);
});
test("verified artifact snapshots remain downloadable and support ranges after originals move or disappear", async (t) => {
  const f = controlFixture(t),
    app = await serve(f.runtime, { port: 0 });
  t.after(() => app.close());
  const bytes = Buffer.from("immutable-original-file"),
    source = path.join(f.runtime.workspace, "original.txt");
  writeFileSync(source, bytes);
  f.store.put("artifacts", {
    id: "download-fixture",
    name: "历史成果.txt",
    path: "original.txt",
    workspace: f.runtime.workspace,
    sha256: hash(bytes),
  });
  const get = (headers = {}) =>
    fetch(`${app.url}/api/artifact/download-fixture`, {
      headers: { Authorization: `Bearer ${app.token}`, ...headers },
    });
  assert.equal(
    Buffer.from(await (await get()).arrayBuffer()).toString(),
    bytes.toString(),
  );
  const moved = path.join(f.runtime.workspace, "moved.txt");
  renameSync(source, moved);
  assert.equal((await get()).status, 200);
  unlinkSync(moved);
  const ranged = await get({ Range: "bytes=0-8" });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), "immutable");
  writeFileSync(source, "replacement bytes");
  assert.equal(await (await get()).text(), bytes.toString());
  // An uncached stale hash must still reject replacement bytes.
  f.store.put("artifacts", {
    id: "uncached",
    path: "original.txt",
    workspace: f.runtime.workspace,
    sha256: hash("old never cached"),
  });
  assert.equal(
    (
      await fetch(`${app.url}/api/artifact/uncached`, {
        headers: { Authorization: `Bearer ${app.token}` },
      })
    ).status,
    409,
  );
});
test("message cursor pagination reaches every older message and attachment without duplicates or other conversations", async (t) => {
  const f = controlFixture(t),
    conversation = `bot:${f.bot.id}`;
  for (let i = 0; i < 351; i++)
    f.store.message(
      conversation,
      "user",
      `message-${i}`,
      i === 0
        ? { attachments: [{ id: "historic-attachment", name: "old.pdf" }] }
        : {},
    );
  f.store.message("bot:unrelated", "user", "do-not-leak");
  const app = await serve(f.runtime, { port: 0 });
  t.after(() => app.close());
  const get = async (before) => {
    const r = await fetch(
      `${app.url}/api/messages?paginated=1&conversation=${encodeURIComponent(conversation)}${before ? `&before=${before}` : ""}`,
      { headers: { Authorization: `Bearer ${app.token}` } },
    );
    assert.equal(r.status, 200);
    return r.json();
  };
  const first = await get();
  assert.equal(first.items.length, 150);
  assert.equal(first.items[0].content, "message-201");
  f.store.message(conversation, "assistant", "new-during-pagination");
  const second = await get(first.beforeCursor),
    third = await get(second.beforeCursor);
  const all = [...third.items, ...second.items, ...first.items];
  assert.equal(third.hasMore, false);
  assert.equal(all.length, 351);
  assert.equal(new Set(all.map((m) => m.id)).size, 351);
  assert.equal(all[0].attachments[0].id, "historic-attachment");
  assert.ok(!all.some((m) => m.content === "do-not-leak"));
  assert.throws(
    () => f.store.messagePage(conversation, { before: NaN }),
    /游标/,
  );
});
