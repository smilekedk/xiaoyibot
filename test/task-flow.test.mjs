import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { controlFixture } from "./control-fixture.mjs";

const call = (name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: "call",
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
const say = (content) => ({ role: "assistant", content });
const run = (f, task) => f.runtime.run(task.id, new AbortController().signal);

test("productive long tasks continue across round boundaries, persist feedback and never replay writes", async (t) => {
  let step = 0;
  const f = controlFixture(t, {
    complete: async () =>
      step < 5
        ? call("file_write", {
            path: `part-${step++}.txt`,
            content: "result",
            expectedHash: "",
          })
        : say("五份成果已完成"),
  });
  f.runtime.saveBot({ id: f.bot.id, maxSteps: 2, maxAutoRounds: 3 });
  const task = f.root();
  for (
    let i = 0;
    i < 4 && f.store.get("tasks", task.id).status !== "completed";
    i++
  )
    await run(f, task);
  const current = f.store.get("tasks", task.id);
  assert.equal(current.status, "completed");
  assert.equal(current.autoRounds, 2);
  assert.equal(f.store.all("artifacts").length, 5);
  const notices = f.store
    .messages(task.conversationId)
    .filter((m) => m.role === "task_progress");
  assert.ok(notices.some((m) => /自动续接/.test(m.content)));
  assert.ok(notices.every((m) => m.taskId === task.id));
  const saved = current.flow;
  await f.restart();
  assert.deepEqual(f.store.get("tasks", task.id).flow, saved);
  assert.equal(f.store.all("artifacts").length, 5);
});

test("automatic continuation has a finite budget and never resumes manual pauses from a correction", async (t) => {
  let step = 0;
  const f = controlFixture(t, {
    complete: async () =>
      call("context_checkpoint", { content: `阶段 ${step++}` }),
  });
  f.runtime.saveBot({ id: f.bot.id, maxSteps: 1, maxAutoRounds: 1 });
  const task = f.root();
  await run(f, task);
  await run(f, task);
  assert.equal(f.store.get("tasks", task.id).pauseReason, "auto_budget");
  f.runtime.control(task.id, "steer", "请只交付已完成部分");
  assert.equal(f.store.get("tasks", task.id).status, "queued");
  await run(f, task);
  await run(f, task);
  assert.equal(
    f.store
      .messages(task.conversationId)
      .filter((m) => m.role === "task_status" && m.taskStatus === "paused")
      .length,
    2,
    "a later pause after a correction must explain its current cause again",
  );
  f.runtime.control(task.id, "pause");
  f.runtime.control(task.id, "steer", "稍后再处理");
  assert.equal(f.store.get("tasks", task.id).status, "paused");
  assert.equal(f.store.get("tasks", task.id).pauseReason, "user");
  f.runtime.control(task.id, "resume");
  f.runtime.saveBot({ id: f.bot.id, autoContinue: false });
  await run(f, task);
  assert.equal(f.store.get("tasks", task.id).pauseReason, "step_limit");
});

test("history searches return original evidence instead of recursively quoting their own requests and results", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  f.runtime.contexts.append(task.id, [
    { role: "user", content: "SOURCE_TOKEN 原始后台地址" },
  ]);
  for (let i = 0; i < 12; i++) {
    const key = `history-${i}`;
    f.store.saveCall({
      id: `${task.id}:${key}`,
      taskId: task.id,
      name: "history_search",
      status: "done",
    });
    f.runtime.contexts.append(task.id, [
      {
        ...call("history_search", { query: "SOURCE_TOKEN" }),
        tool_calls: [
          {
            id: key,
            function: {
              name: "history_search",
              arguments: '{"query":"SOURCE_TOKEN"}',
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: key,
        content: '{"text":"SOURCE_TOKEN 搜索结果引用"}',
        ...(i % 2 ? { _toolName: "history_search" } : {}),
      },
    ]);
  }
  const result = f.runtime.contexts.search(
    { query: "SOURCE_TOKEN", scope: "task" },
    task,
  );
  assert.equal(result.total, 1);
  assert.equal(result.entries[0].role, "user");
  assert.match(result.entries[0].content, /原始后台地址/);
  assert.equal(
    f.store.contextCount(task.id),
    25,
    "search excludes feedback without deleting history",
  );
});

test("silent repeated history searches receive corrective guidance and stop only after continued nonprogress", async (t) => {
  let requests = 0,
    warned = false;
  const f = controlFixture(t, {
    complete: async (_bot, messages) => {
      warned ||= messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n")
        .includes("执行器检测到反复历史搜索");
      return call("history_search", {
        query: `missing-${requests++}`,
        scope: "task",
      });
    },
  });
  const task = f.root();
  await run(f, task);
  const current = f.store.get("tasks", task.id);
  assert.equal(current.pauseReason, "stalled");
  assert.ok(
    warned && requests <= 12,
    "bounded delivery attempts follow the loop warning",
  );
  assert.equal(
    f.store.events(task.id).filter((e) => e.type === "delivery_retry").length,
    2,
  );
  assert.ok(
    f.store.calls(task.id).filter((c) => c.name === "history_search").length <=
      10,
  );
  assert.ok(
    f.store
      .messages(task.conversationId)
      .some((m) => m.role === "task_progress" && /调整做法/.test(m.content)),
  );
  assert.equal(f.store.all("approvals").length, 0);
});

test("mixed history requests retain searchable original prose and other tool arguments", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  f.runtime.contexts.append(task.id, [
    {
      role: "assistant",
      content: "ORIGINAL_PROSE 已找到需要处理的文件",
      tool_calls: [
        ...call("history_search", { query: "QUERY_ECHO" }).tool_calls,
        {
          id: "write",
          type: "function",
          function: {
            name: "file_write",
            arguments:
              '{"path":"ORIGINAL_PATH.txt","content":"ORIGINAL_VALUE"}',
          },
        },
      ],
    },
  ]);
  for (const query of ["ORIGINAL_PROSE", "ORIGINAL_PATH", "ORIGINAL_VALUE"])
    assert.equal(
      f.runtime.contexts.search({ query, scope: "task" }, task).total,
      1,
    );
  assert.equal(
    f.runtime.contexts.search({ query: "QUERY_ECHO", scope: "task" }, task)
      .total,
    0,
  );
});

test("consecutive history searches that find new original evidence do not count as a stall", async (t) => {
  let step = 0;
  const f = controlFixture(t, {
    complete: async () =>
      step < 12
        ? call("history_search", {
            query: `EvidenceKey${step++}End`,
            scope: "task",
          })
        : say("已核对十二项不同证据"),
  });
  const task = f.root();
  f.runtime.contexts.append(
    task.id,
    Array.from({ length: 12 }, (_, i) => ({
      role: "user",
      content: `EvidenceKey${i}End 独立原始证据`,
    })),
  );
  await run(f, task);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  assert.ok(
    !f.store
      .messages(task.conversationId)
      .some((m) => /没有推进下一步/.test(m.content)),
  );
});

test("a silent tool call explains its approval wait, and corrections invalidate stale prompts immediately", async (t) => {
  const f = controlFixture(t, {
    complete: async () => call("terminal_run", { command: "echo test" }),
  });
  const task = f.root();
  await run(f, task);
  assert.equal(f.store.get("tasks", task.id).status, "waiting_approval");
  assert.ok(
    f.store
      .messages(task.conversationId)
      .some((m) => /需要你批准运行系统命令/.test(m.content)),
  );
  const approval = f.store.all("approvals")[0];
  f.runtime.control(task.id, "steer", "不要运行命令，直接说明目前进展");
  assert.equal(f.store.get("approvals", approval.id).status, "superseded");
  assert.throws(() => f.runtime.answer(approval.id, true), /已处理/);
  f.runtime.complete = async () =>
    say("已收到，不运行命令。当前等待你的进一步安排。");
  await run(f, task);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  assert.equal(
    f.store
      .calls(task.id)
      .filter((c) => c.name === "terminal_run" && c.startedAt).length,
    0,
  );
});

async function website(t) {
  const server = http.createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(
      '<h1>Fixture</h1><button id="a" onclick="this.textContent=\'done\'">Go</button><input id="upload" type="file">',
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  return `http://127.0.0.1:${server.address().port}`;
}
test("revoking a site grant before the approved action starts prevents its later activation", async (t) => {
  const url = await website(t),
    f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  const task = f.root(),
    page = await f.exec(task, "browser_open", { url });
  const args = {
    pageId: page.pageId,
    actions: [{ kind: "click", target: "#a", value: "" }],
  };
  await assert.rejects(
    f.exec(task, "browser_action", args, "deferred"),
    (e) => e.status === "waiting_approval",
  );
  f.runtime.answer(f.store.all("approvals")[0].id, true, "", "task_site");
  f.runtime.control(task.id, "revoke_site_approvals");
  assert.match(
    (await f.exec(task, "browser_action", args, "deferred")).error || "",
    /授权范围或权限配置已变化/,
  );
  assert.deepEqual(f.store.get("tasks", task.id).siteApprovals, []);
});
test("explicit site grants cover only this task and origin, exclude uploads, honor revoke and ask-all", async (t) => {
  const first = await website(t),
    second = await website(t);
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", {
    operationPolicy: "balanced",
    allowLocalNetwork: true,
  });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  const task = f.root(),
    opened = await f.exec(task, "browser_open", { url: first });
  const args = {
    pageId: opened.pageId,
    actions: [{ kind: "click", target: "#a", value: "" }],
  };
  await assert.rejects(
    f.exec(task, "browser_action", args, "first"),
    (e) => e.status === "waiting_approval",
  );
  const approval = f.store.all("approvals")[0];
  assert.equal(f.runtime.siteApprovals.offer(approval).origin, first);
  f.runtime.answer(approval.id, true, "", "task_site");
  assert.equal(
    (await f.exec(task, "browser_action", args, "first")).completedActions,
    1,
  );
  assert.equal(
    (await f.exec(task, "browser_action", args, "next")).completedActions,
    1,
  );
  assert.equal(f.store.all("approvals").length, 1);
  writeFileSync(path.join(f.runtime.workspace, "upload.txt"), "fixture");
  await assert.rejects(
    f.exec(
      task,
      "browser_action",
      {
        pageId: opened.pageId,
        actions: [{ kind: "upload", target: "#upload", value: "upload.txt" }],
      },
      "upload",
    ),
    (e) => e.status === "waiting_approval",
  );
  assert.equal(
    f.runtime.siteApprovals.offer(f.store.all("approvals").at(-1)),
    null,
  );
  const another = await f.exec(task, "browser_open", { url: second });
  await assert.rejects(
    f.exec(
      task,
      "browser_action",
      { ...args, pageId: another.pageId },
      "other-origin",
    ),
    (e) => e.status === "waiting_approval",
  );
  const otherTask = f.root(),
    otherPage = await f.exec(otherTask, "browser_open", { url: first });
  await assert.rejects(
    f.exec(otherTask, "browser_action", { ...args, pageId: otherPage.pageId }),
    (e) => e.status === "waiting_lock",
  );
  f.runtime.control(task.id, "pause");
  await assert.rejects(
    f.exec(otherTask, "browser_action", { ...args, pageId: otherPage.pageId }),
    (e) => e.status === "waiting_approval",
  );
  f.runtime.control(otherTask.id, "pause");
  f.runtime.control(task.id, "resume");
  f.runtime.control(task.id, "revoke_site_approvals");
  await assert.rejects(
    f.exec(task, "browser_action", args, "revoked"),
    (e) => e.status === "waiting_approval",
  );
  f.store.patch("settings", "global", { operationPolicy: "ask_all" });
  const pending = f.store
    .all("approvals")
    .findLast((a) => a.taskId === task.id);
  assert.equal(f.runtime.siteApprovals.offer(pending), null);
  assert.throws(
    () => f.runtime.answer(pending.id, true, "", "task_site"),
    /不能扩大/,
  );
  assert.equal(f.store.get("approvals", pending.id).status, "pending");
});
