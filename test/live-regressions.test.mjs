import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { contextBudget, contextMode } from "../shared/context-limits.mjs";
import { hasUnexecutedToolMarkup } from "../server/work-delivery.mjs";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { serve } from "../server/http.mjs";

test("a correction can target the coordinator alone; a tree-wide correction retains its actual recipient inside the child's model input", async (t) => {
  let seen;
  const f = controlFixture(t, {
    complete: async (_bot, messages) => {
      seen = messages;
      return { role: "assistant", content: "已按自己的分工完成翻译" };
    },
  });
  const worker = f.runtime.saveBot({ name: "翻译" });
  const root = f.root();
  const child = f.runtime.enqueue({
    botId: worker.id,
    parentId: root.id,
    source: "delegation",
    goal: "只翻译，不操作网站",
  });
  f.store.patch("tasks", child.id, { status: "waiting_approval" });
  f.store.put("approvals", {
    id: "waiting-child",
    taskId: child.id,
    type: "action",
    status: "pending",
  });
  const server = await serve(f.runtime, {
    port: 0,
    token: "isolated-correction",
  });
  t.after(() => server.close());
  const send = async (scope, content) =>
    fetch(server.url + "/api/chat", {
      method: "POST",
      headers: {
        authorization: "Bearer isolated-correction",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        conversationId: root.conversationId,
        botId: root.botId,
        taskId: root.id,
        mode: "steer",
        steerScope: scope,
        content,
      }),
    });
  assert.equal((await send("task", "请把后台标题改成获准稿标题")).status, 200);
  assert.deepEqual(f.store.get("tasks", child.id).steering, []);
  assert.equal(f.store.get("tasks", child.id).status, "waiting_approval");
  assert.equal(f.store.get("approvals", "waiting-child").status, "pending");
  assert.equal((await send("tree", "全组使用修订后的史料日期")).status, 200);
  assert.equal(f.store.get("approvals", "waiting-child").status, "superseded");
  await f.runtime.run(child.id, new AbortController().signal);
  const update = seen.find(
    (m) =>
      m.role === "user" &&
      typeof m.content === "string" &&
      m.content.includes("全组使用修订后的史料日期"),
  );
  assert.ok(update?.content.includes(root.id));
  assert.ok(update?.content.includes(f.bot.name));
  assert.ok(
    !seen.some(
      (m) =>
        m.role === "user" &&
        String(m.content).includes("请把后台标题改成获准稿标题"),
    ),
  );
});

test("official long-context defaults retain a working draft while custom and gateway budgets remain explicit", (t) => {
  const f = controlFixture(t);
  assert.equal(contextMode(f.bot), "auto");
  assert.equal(contextBudget(f.bot), 200000);
  assert.equal(
    contextBudget({ ...f.bot, contextBudget: 60000, contextMode: undefined }),
    200000,
  );
  assert.equal(
    contextBudget({ ...f.bot, baseUrl: "https://gateway.test/v1" }),
    60000,
  );
  const custom = f.runtime.saveBot({ id: f.bot.id, contextBudget: 60000 });
  assert.equal(contextMode(custom), "custom");
  assert.equal(contextBudget(custom), 60000);
  const auto = f.runtime.saveBot({ id: f.bot.id, contextMode: "auto" });
  const task = f.root();
  f.runtime.contexts.append(task.id, [
    { role: "user", content: "请把这份完整草稿交给审核 Bot" },
    { role: "assistant", content: "draft ".repeat(16000) },
  ]);
  const messages = f.runtime.contexts.prepare(
    f.store.get("tasks", task.id),
    auto,
    "rules",
    [],
  );
  assert.ok(messages.some((m) => m.content === "draft ".repeat(16000)));
});

test("literal DeepSeek tool markup is not a deliverable or executable call; correction is bounded", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  const text =
    '正在核对。<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="web_read">...</｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>';
  assert.equal(hasUnexecutedToolMarkup(text), true);
  f.runtime.deliveries.begin(task);
  await f.runtime.deliveries.acceptReview(f.store.get("tasks", task.id), {
    content: text,
  });
  assert.equal(f.store.get("tasks", task.id).stageDelivery, undefined);
  assert.equal(f.store.calls(task.id).length, 0);
  await assert.rejects(
    () =>
      f.runtime.deliveries.acceptReview(f.store.get("tasks", task.id), {
        content: text,
      }),
    (e) => e.status === "paused",
  );
  assert.equal(f.store.get("tasks", task.id).stageDelivery, undefined);
});

test("document word counts are available without a terminal request or changing the file", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  const body = "Lu You's long-term memory.\n唐婉與陸游。";
  writeFileSync(path.join(f.runtime.workspace, "draft.md"), body);
  const read = await f.exec(task, "file_read", { path: "draft.md", limit: 3 });
  assert.equal(read.content, "Lu ");
  assert.equal(read.statistics.latinWords, 4);
  assert.equal(read.statistics.hanCharacters, 5);
  const part = await f.exec(task, "file_read", {
    path: "draft.md",
    countFrom: "You's",
    countUntil: "唐婉",
    limit: 1,
  });
  assert.equal(part.statistics.latinWords, 3);
  assert.equal(part.statistics.hanCharacters, 0);
  const stats = await f.exec(task, "text_stats", { text: body });
  assert.deepEqual(stats, read.statistics);
  assert.equal(f.store.all("approvals").length, 0);
  assert.equal(
    f.store.calls(task.id).filter((c) => c.name === "terminal_run").length,
    0,
  );
});
