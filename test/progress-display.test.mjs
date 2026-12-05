import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { serve } from "../server/http.mjs";

test("chat pagination excludes progress before applying its limit while logs retain every entry and conversation boundary", async (t) => {
  const f = controlFixture(t),
    conversation = `bot:${f.bot.id}`;
  const messageIds = [],
    logIds = [];
  for (let n = 0; n < 180; n++) {
    messageIds.push(
      f.store.message(
        conversation,
        "user",
        `正文 ${n}`,
        n === 0
          ? { attachments: [{ id: "old-file", name: "original.pdf" }] }
          : {},
      ).id,
    );
    for (let k = 0; k < 3; k++)
      logIds.push(
        f.store.message(conversation, "task_progress", `进展 ${n}-${k}`, {
          progress: true,
        }).id,
      );
  }
  const warning = f.store.message(
    conversation,
    "task_status",
    "执行失败，请检查来源",
    { taskStatus: "failed" },
  );
  messageIds.push(warning.id);
  const reply = f.store.message(
    conversation,
    "assistant",
    "需要你补充网站地址",
    { interim: true },
  );
  messageIds.push(reply.id);
  f.store.message("group:unrelated", "task_progress", "不属于本聊天的进展");
  f.store.message("group:unrelated", "user", "不属于本聊天的要求");
  const app = await serve(f.runtime, { port: 0 });
  t.after(() => app.close());
  const headers = { Authorization: `Bearer ${app.token}` };
  const load = async (channel, before) => {
    const response = await fetch(
      `${app.url}/api/messages?paginated=1&channel=${channel}&conversation=${encodeURIComponent(conversation)}${before ? `&before=${before}` : ""}`,
      { headers },
    );
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await load("chat");
  assert.equal(first.items.length, 150);
  assert.ok(first.items.some((m) => m.id === warning.id));
  assert.ok(first.items.some((m) => m.id === reply.id));
  const second = await load("chat", first.beforeCursor);
  assert.equal(second.hasMore, false);
  assert.deepEqual(
    [...second.items, ...first.items].map((m) => m.id),
    messageIds,
  );
  assert.equal(second.items[0].attachments[0].id, "old-file");
  let before,
    pages = [];
  do {
    const page = await load("progress", before);
    pages.unshift(...page.items);
    if (!page.hasMore) break;
    before = page.beforeCursor;
  } while (true);
  assert.deepEqual(
    pages.map((m) => m.id),
    logIds,
  );
  assert.equal((await load("all")).items.length, 150);
  assert.equal(
    (
      await fetch(`${app.url}/api/messages?paginated=1&channel=bad`, {
        headers,
      })
    ).status,
    400,
  );
});

test("hiding the progress panel persists independently of authorization, workspace, and task state", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  f.runtime.control(task.id, "pause");
  f.store.patch("settings", "global", {
    operationPolicy: "ask_all",
    allowLocalNetwork: false,
  });
  const app = await serve(f.runtime, { port: 0 });
  t.after(() => app.close());
  const update = (body) =>
    fetch(`${app.url}/api/settings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${app.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  assert.equal((await update({ progressDisplay: "hidden" })).status, 200);
  const settings = f.store.get("settings", "global");
  assert.equal(settings.progressDisplay, "hidden");
  assert.equal(settings.operationPolicy, "ask_all");
  assert.equal(settings.workspace, f.runtime.workspace);
  assert.equal(settings.allowLocalNetwork, false);
  assert.equal(f.store.get("tasks", task.id).status, "paused");
  assert.equal(
    (await update({ progressDisplay: "invalid", operationPolicy: "workspace" }))
      .status,
    400,
  );
  assert.deepEqual(f.store.get("settings", "global"), settings);
  await app.close();
  await f.restart();
  assert.equal(f.store.get("settings", "global").progressDisplay, "hidden");
  assert.equal(f.store.get("tasks", task.id).status, "paused");
});
