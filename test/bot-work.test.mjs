import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import { Suspend } from "../server/runtime.mjs";

test("same Bot's group/private website writes wait for a durable owner, do not repeat approvals, and release after explicit pause", async (t) => {
  const f = controlFixture(t);
  let writes = 0,
    models = 0;
  f.runtime.complete = async () => {
    models++;
    return { role: "assistant", content: "完成" };
  };
  const server = http.createServer((req, res) => {
    if (req.method === "POST") writes++;
    res.end("ok");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const url = `http://127.0.0.1:${server.address().port}/article`;
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const group = f.runtime.saveGroup({
    name: "群",
    members: [f.bot.id],
    leaderId: f.bot.id,
  });
  const a = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "群内发布",
    conversationId: `group:${group.id}`,
  });
  const b = f.runtime.enqueue({ botId: f.bot.id, goal: "私聊重复发布" });
  const args = { url, method: "POST", body: "{}", connectionId: "" };
  assert.equal((await f.exec(a, "http_request", args)).status, 200);
  assert.equal(writes, 1);
  let blocked;
  try {
    await f.exec(b, "http_request", args, "blocked");
  } catch (e) {
    blocked = e;
  }
  assert.ok(blocked instanceof Suspend);
  assert.equal(blocked.status, "waiting_lock");
  assert.equal(blocked.detail.blockedByTaskId, a.id);
  f.store.patch("tasks", b.id, { status: blocked.status, ...blocked.detail });
  f.store.patch("tasks", a.id, { status: "waiting_user" });
  assert.equal(f.store.all("approvals").length, 0);
  assert.equal(
    (await f.exec(b, "http_request", { ...args, method: "GET" })).status,
    200,
  );
  await f.restart();
  f.runtime.complete = async () => {
    models++;
    return { role: "assistant", content: "完成" };
  };
  for (let n = 0; n < 5; n++) f.runtime.tick();
  assert.equal(f.store.get("tasks", b.id).status, "waiting_lock");
  assert.equal(models, 0);
  assert.equal(writes, 1);
  f.runtime.control(a.id, "pause");
  assert.equal(f.runtime.botWork.waiting(f.store.get("tasks", b.id)), false);
  f.store.patch("tasks", b.id, { status: "queued" });
  assert.equal((await f.exec(b, "http_request", args, "blocked")).status, 200);
  assert.equal(writes, 2);
  assert.equal(f.store.get("tasks", a.id).status, "paused");
});

test("unknown effects retain the website claim, ordinary completed owners release it and unrelated sites remain independent", (t) => {
  const f = controlFixture(t),
    a = f.root(),
    b = f.root(),
    resource = "site:https://one.example";
  assert.equal(f.runtime.botWork.acquire(a, f.bot, [resource]), null);
  assert.equal(
    f.runtime.botWork.acquire(b, f.bot, ["site:https://two.example"]),
    null,
  );
  f.store.saveCall({
    id: "uncertain",
    taskId: a.id,
    status: "started",
    effect: true,
    name: "http_request",
  });
  f.runtime.control(a.id, "pause");
  assert.equal(f.runtime.botWork.acquire(b, f.bot, [resource]).rootId, a.id);
  f.store.saveCall({
    id: "uncertain",
    taskId: a.id,
    status: "done",
    effect: true,
    name: "http_request",
    result: '{"status":200}',
  });
  f.store.patch("tasks", a.id, { status: "completed" });
  assert.equal(f.runtime.botWork.acquire(b, f.bot, [resource]), null);
});

test("mutual site ownership cannot leave two roots waiting forever", async (t) => {
  const f = controlFixture(t),
    a = f.root(),
    b = f.root();
  f.runtime.tools.set("http_request", {
    name: "http_request",
    validate: () => true,
    effect: true,
    resource: (args) => `site:${new URL(args.url).origin}`,
    run: () => ({ status: 200 }),
  });
  await f.exec(a, "http_request", { url: "https://a.example" });
  await f.exec(b, "http_request", { url: "https://b.example" });
  try {
    await f.exec(a, "http_request", { url: "https://b.example" });
    assert.fail("must wait");
  } catch (e) {
    assert.equal(e.status, "waiting_lock");
    f.store.patch("tasks", a.id, { status: e.status, ...e.detail });
  }
  await assert.rejects(
    f.exec(b, "http_request", { url: "https://a.example" }),
    (e) => e.status === "paused" && e.detail.pauseReason === "work_conflict",
  );
  assert.equal(f.store.get("tasks", b.id).pauseReason, "work_conflict");
  assert.equal(f.runtime.botWork.waiting(f.store.get("tasks", a.id)), false);
});
