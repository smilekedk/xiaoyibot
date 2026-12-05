import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  existsSync,
} from "node:fs";
import path from "node:path";
import http from "node:http";
import { Store } from "../server/store.mjs";
import { Runtime, Suspend, hash, nextSchedule } from "../server/runtime.mjs";
import { workspacePath, privateAddress } from "../server/tools.mjs";
import { ModelError, complete } from "../server/model.mjs";
import { serve } from "../server/http.mjs";
import { Vault } from "../server/vault.mjs";
import { modelKeyId } from "../server/model-connections.mjs";

const output = path.resolve("test-output");
mkdirSync(output, { recursive: true });
class TestVault {
  constructor() {
    this.values = new Map();
  }
  has(k) {
    return this.values.has(k);
  }
  get(k) {
    return this.values.get(k) || "";
  }
  set(k, v) {
    if (v) this.values.set(k, v);
    else this.values.delete(k);
  }
  redact(value) {
    let out = typeof value === "string" ? value : JSON.stringify(value);
    for (const v of this.values.values()) out = out.split(v).join("[REDACTED]");
    return out;
  }
}
const say = (content) => ({ role: "assistant", content });
const call = (name, args, callId = "call_1") => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: callId,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
function fixture(t, model = async () => say("完成")) {
  const dir = mkdtempSync(path.join(output, "runtime-"));
  const store = new Store(dir);
  const vault = new TestVault();
  const runtime = new Runtime(store, vault, {
    workspace: path.join(dir, "workspace"),
    autostart: false,
    complete: model,
  });
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  return { dir, store, vault, runtime, bot: store.all("bots")[0] };
}
async function pump(runtime, condition, limit = 400) {
  for (let n = 0; n < limit; n++) {
    runtime.tick();
    if (condition()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Task did not reach expected state");
}
async function fixtureServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("Bot avatars survive restarts and partial edits without changing other Bots or legacy colors", async (t) => {
  const directory = mkdtempSync(path.join(output, "avatars-"));
  const vault = new TestVault();
  let store = new Store(directory);
  let runtime = new Runtime(store, vault, { autostart: false });
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  const first = store.all("bots")[0];
  const legacy = { ...first, color: "#5e75a3" };
  delete legacy.avatarStyle;
  store.put("bots", legacy);
  assert.equal(runtime.publicBot(legacy).avatarStyle, "robot");
  const second = runtime.saveBot({
    name: "审阅员",
    avatarStyle: "star",
    color: "#2884f5",
    apiKey: "avatar-test-only",
  });
  runtime.saveBot({ id: first.id, role: "原有助手" });
  assert.equal(store.get("bots", first.id).color, "#5e75a3");
  runtime.saveBot({ id: second.id, role: "事实核对" });
  assert.throws(
    () => runtime.saveBot({ id: second.id, avatarStyle: "unknown" }),
    /头像造型/,
  );
  assert.throws(
    () => runtime.saveBot({ id: second.id, color: "invalid" }),
    /头像颜色/,
  );
  await runtime.close();
  store.close();
  store = new Store(directory);
  runtime = new Runtime(store, vault, { autostart: false });
  assert.equal(store.get("bots", first.id).color, "#5e75a3");
  assert.equal(store.get("bots", second.id).avatarStyle, "star");
  assert.equal(store.get("bots", second.id).color, "#2884f5");
  assert.equal(store.get("bots", second.id).role, "事实核对");
  assert.equal(
    vault.get(modelKeyId(store.get("bots", second.id))),
    "avatar-test-only",
  );
});

test("model-selected file tools create a real artifact and consume persisted tool results", async (t) => {
  const f = fixture(t, async (_bot, messages) =>
    messages.at(-1).role === "tool"
      ? say("报告已写入。")
      : call("file_write", {
          path: "reports/result.md",
          content: "# 工作成果\n真实文件",
          expectedHash: "",
        }),
  );
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "写报告" });
  await f.runtime.run(task.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, "reports/result.md"), "utf8"),
    "# 工作成果\n真实文件",
  );
  assert.equal(f.store.all("artifacts").length, 1);
  const originalCall = f.store
    .get("tasks", task.id)
    .protocol.find((m) => m.tool_calls).tool_calls[0];
  await f.runtime.executeCall(
    task,
    f.bot,
    originalCall,
    new AbortController().signal,
  );
  assert.equal(
    f.store.all("artifacts").length,
    1,
    "a committed tool call is not executed twice",
  );
});

test("file version checks prevent overwriting changes, with ordinary tool errors", async (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.runtime.workspace, "a.txt"), "external edit");
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "编辑文件" });
  const result = await f.runtime.executeCall(
    task,
    f.bot,
    call("file_write", {
      path: "a.txt",
      content: "wrong",
      expectedHash: hash("old"),
    }).tool_calls[0],
    new AbortController().signal,
  );
  assert.match(JSON.parse(result).error, /文件已变化/);
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, "a.txt"), "utf8"),
    "external edit",
  );
  assert.equal(f.store.call(`${task.id}:call_1`).status, "done");
});

test("groups enforce eight members and delegation prevents cycles", (t) => {
  const f = fixture(t);
  const bots = [
    f.bot,
    ...Array.from({ length: 8 }, (_, i) =>
      f.runtime.saveBot({ name: `同事 ${i}` }),
    ),
  ];
  assert.throws(
    () =>
      f.runtime.saveGroup({
        name: "超员",
        members: bots.map((b) => b.id),
        leaderId: f.bot.id,
      }),
    /1–8/,
  );
  const group = f.runtime.saveGroup({
    name: "团队",
    members: bots.slice(0, 8).map((b) => b.id),
    leaderId: f.bot.id,
  });
  const parent = f.runtime.enqueue({
    botId: f.bot.id,
    conversationId: `group:${group.id}`,
    goal: "总任务",
  });
  const child = f.runtime.enqueue({
    botId: bots[1].id,
    conversationId: parent.conversationId,
    goal: "子任务",
    parentId: parent.id,
  });
  assert.throws(
    () =>
      f.runtime.enqueue({
        botId: f.bot.id,
        goal: "回到父任务",
        parentId: child.id,
      }),
    /循环委派/,
  );
});

test("delegation checkpoints survive a runtime restart without duplicating child work", async (t) => {
  const f = fixture(t);
  const helper = f.runtime.saveBot({ name: "研究员" });
  const model = async (bot, messages) => {
    if (bot.id === helper.id) return say("资料已核对");
    const toolMessages = messages.filter((m) => m.role === "tool");
    if (!toolMessages.length)
      return call(
        "delegate_task",
        { botId: helper.id, task: "查资料" },
        "delegate",
      );
    if (toolMessages.length === 1)
      return call(
        "wait_for_tasks",
        { taskIds: [JSON.parse(toolMessages[0].content).taskId] },
        "wait",
      );
    assert.match(toolMessages.at(-1).content, /资料已核对/);
    return say("结合资料完成总任务");
  };
  f.runtime.complete = model;
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "研究" });
  await f.runtime.run(task.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", task.id).status, "waiting_children");
  await f.runtime.close();
  const replacement = new Runtime(f.store, f.vault, {
    autostart: false,
    complete: model,
  });
  t.after(() => replacement.close());
  await pump(
    replacement,
    () => f.store.get("tasks", task.id).status === "completed",
  );
  assert.equal(f.store.all("tasks").length, 2);
  assert.match(f.store.get("tasks", task.id).result, /完成总任务/);
});

test("leader discovers specialists, delegates separate files, receives results and produces a combined artifact", async (t) => {
  const f = fixture(t);
  const research = f.runtime.saveBot({
    name: "研究子 Bot",
    role: "资料研究",
    model: "research-model",
  });
  const editor = f.runtime.saveBot({
    name: "编辑子 Bot",
    role: "英文编辑",
    model: "editor-model",
  });
  const group = f.runtime.saveGroup({
    name: "自主协作",
    members: [f.bot.id, research.id, editor.id],
    leaderId: f.bot.id,
  });
  const usedModels = new Map();
  f.runtime.complete = async (bot, messages) => {
    usedModels.set(bot.id, bot.model);
    const allResults = messages.filter((m) => m.role === "tool");
    const isWait = (m) => {
      const r = JSON.parse(m.content);
      return Array.isArray(r) && r.every((item) => item.status);
    };
    const latestWait = allResults.findLast(isWait);
    const results = allResults.filter((m) => !isWait(m) || m === latestWait);
    if (bot.id !== f.bot.id) {
      const file =
        bot.id === research.id ? "team/research.md" : "team/style.md";
      const content =
        bot.id === research.id
          ? "研究资料：茶文化来源待核对。"
          : "编辑建议：Use clear English and cite sources.";
      return results.length
        ? say(`已完成，成果 ${file}`)
        : call("file_write", { path: file, content, expectedHash: "" });
    }
    if (!results.length) return call("list_bots", {});
    if (results.length === 1) {
      const members = JSON.parse(results[0].content);
      assert.ok(members.some((b) => b.id === research.id));
      return {
        role: "assistant",
        content: "将研究和编辑分给两个成员，分别保存成果。",
        tool_calls: [
          call(
            "delegate_task",
            {
              botId: research.id,
              task: "只负责 team/research.md，交付研究资料及来源状态。",
            },
            "research",
          ).tool_calls[0],
          call(
            "delegate_task",
            {
              botId: editor.id,
              task: "只负责 team/style.md，交付英文写作规范。",
            },
            "editor",
          ).tool_calls[0],
        ],
      };
    }
    if (results.length === 3)
      return call("wait_for_tasks", {
        taskIds: results.slice(1).map((r) => JSON.parse(r.content).taskId),
      });
    if (results.length === 4) {
      const finished = JSON.parse(results.at(-1).content);
      if (finished.some((r) => r.status !== "completed"))
        return call("wait_for_tasks", { taskIds: finished.map((r) => r.id) });
      assert.ok(
        finished.every(
          (r) => r.status === "completed" && /成果/.test(r.result),
        ),
      );
      return {
        role: "assistant",
        content: null,
        tool_calls: [
          call("file_read", { path: "team/research.md" }, "read-research")
            .tool_calls[0],
          call("file_read", { path: "team/style.md" }, "read-style")
            .tool_calls[0],
        ],
      };
    }
    if (results.length === 6)
      return call("file_write", {
        path: "team/delivery.md",
        content: results
          .slice(-2)
          .map((r) => JSON.parse(r.content).content)
          .join("\n"),
        expectedHash: "",
      });
    return say("两项子任务已完成并核对，统一交付 team/delivery.md。");
  };
  const task = f.runtime.enqueue({
    conversationId: `group:${group.id}`,
    goal: "自主拆分研究与编辑工作，汇总文件交付。",
  });
  await pump(
    f.runtime,
    () => f.store.get("tasks", task.id).status === "completed",
  );
  assert.equal(f.store.all("tasks").length, 3);
  assert.equal(f.store.all("artifacts").length, 3);
  assert.equal(usedModels.get(research.id), "research-model");
  assert.equal(usedModels.get(editor.id), "editor-model");
  const output = readFileSync(
    path.join(f.runtime.workspace, "team/delivery.md"),
    "utf8",
  );
  assert.match(output, /茶文化/);
  assert.match(output, /cite sources/);
  assert.equal(
    f.store
      .all("tasks")
      .filter((t) => t.parentId === task.id && t.status === "completed").length,
    2,
  );
});

test("group reviewer can approve exact generic HTTP action and publish once", async (t) => {
  let posts = 0;
  const url = await fixtureServer(t, (req, res) => {
    if (req.method === "POST") posts++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ published: true, id: 123 }));
  });
  const f = fixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const reviewer = f.runtime.saveBot({ name: "审核员" });
  const group = f.runtime.saveGroup({
    name: "协作",
    members: [f.bot.id, reviewer.id],
    leaderId: f.bot.id,
    reviewerId: reviewer.id,
  });
  const action = {
    name: "http_request",
    args: {
      method: "POST",
      url: `${url}/posts`,
      body: JSON.stringify({ title: "已审核文章" }),
      connectionId: "",
    },
  };
  f.runtime.complete = async (bot, messages) => {
    const results = messages.filter((m) => m.role === "tool");
    if (bot.id === reviewer.id)
      return results.length
        ? say("审核完成")
        : call(
            "review_decision",
            { approved: true, reason: "测试材料和操作一致" },
            "review",
          );
    if (!results.length)
      return call(
        "request_review",
        { action: JSON.stringify(action), evidence: "待审核的文章和来源" },
        "request",
      );
    if (results.length === 1)
      return call(
        "wait_for_tasks",
        { taskIds: [JSON.parse(results[0].content).taskId] },
        "wait",
      );
    if (results.length === 2) return call(action.name, action.args, "publish");
    assert.equal(JSON.parse(results.at(-1).content).status, 200);
    return say("发布完成");
  };
  const task = f.runtime.enqueue({
    botId: f.bot.id,
    conversationId: `group:${group.id}`,
    goal: "审核后发布",
  });
  await pump(
    f.runtime,
    () => f.store.get("tasks", task.id).status === "completed",
  );
  assert.equal(posts, 1);
  assert.equal(f.store.all("approvals").length, 0);
  assert.equal(f.store.all("reviews")[0].status, "approved");
  const taskNow = f.store.get("tasks", task.id);
  const publish = taskNow.protocol.find((m) =>
    m.tool_calls?.some((c) => c.id.endsWith("_publish")),
  ).tool_calls[0];
  await f.runtime.executeCall(
    taskNow,
    f.bot,
    publish,
    new AbortController().signal,
  );
  assert.equal(posts, 1);
  const altered = call(
    "http_request",
    { ...action.args, body: "changed content" },
    "altered",
  ).tool_calls[0];
  const result = JSON.parse(
    await f.runtime.executeCall(
      taskNow,
      f.bot,
      altered,
      new AbortController().signal,
    ),
  );
  assert.match(result.error, /需审核/);
  assert.equal(posts, 1);
});

test("an interrupted write is reconciled, never automatically replayed after restart", async (t) => {
  const f = fixture(t);
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "可能已发布" });
  const response = call(
    "terminal_run",
    { command: "echo fixture" },
    "side_effect",
  );
  f.store.patch("tasks", task.id, {
    status: "running",
    protocol: [{ role: "user", content: task.goal }, response],
  });
  f.store.saveCall({
    id: `${task.id}:side_effect`,
    taskId: task.id,
    effect: true,
    status: "started",
    name: "terminal_run",
    args: { command: "echo fixture" },
  });
  await f.runtime.close();
  const restored = new Runtime(f.store, f.vault, {
    autostart: false,
    complete: async () => say("已核对并继续"),
  });
  t.after(() => restored.close());
  assert.equal(f.store.get("tasks", task.id).status, "needs_attention");
  restored.resolveUncertain(task.id, false, "操作已完成");
  await restored.run(task.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  assert.match(
    f.store.get("tasks", task.id).protocol.find((m) => m.role === "tool")
      .content,
    /已完成/,
  );
});

test("a correction arriving during a model call is consumed before completion", async (t) => {
  let release, called;
  const entered = new Promise((r) => {
    called = r;
  });
  const pending = new Promise((r) => {
    release = r;
  });
  let requests = 0;
  const f = fixture(t, async (_bot, messages) => {
    requests++;
    if (requests === 1) {
      called();
      await pending;
      return say("初步结果");
    }
    assert.match(messages.at(-1).content, /改成中文/);
    return say("中文结果");
  });
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "写报告" });
  f.runtime.tick();
  await entered;
  f.runtime.control(task.id, "steer", "改成中文");
  release();
  await pump(
    f.runtime,
    () => f.store.get("tasks", task.id).status === "completed",
  );
  assert.equal(requests, 2);
  assert.equal(f.store.get("tasks", task.id).result, "中文结果");
});

test("pause and cancel stop model execution and preserve durable state", async (t) => {
  let started;
  const entered = new Promise((r) => {
    started = r;
  });
  const f = fixture(t, async (_bot, _messages, _tools, _key, signal) => {
    started();
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("abort")), {
        once: true,
      }),
    );
  });
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "长任务" });
  f.runtime.tick();
  await entered;
  f.runtime.control(task.id, "pause");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(f.store.get("tasks", task.id).status, "paused");
  assert.equal(f.runtime.active.size, 0);
  f.runtime.control(task.id, "cancel");
  assert.equal(f.store.get("tasks", task.id).status, "cancelled");
});

test("steering skips an unexecuted mutation returned by an in-flight model request", async (t) => {
  let release, entered;
  const started = new Promise((r) => {
    entered = r;
  });
  const pending = new Promise((r) => {
    release = r;
  });
  let requests = 0;
  const f = fixture(t, async (_bot, messages) => {
    if (++requests === 1) {
      entered();
      await pending;
      return call("file_write", {
        path: "cancelled.txt",
        content: "obsolete",
        expectedHash: "",
      });
    }
    assert.match(messages.at(-1).content, /不要写文件/);
    assert.equal(
      JSON.parse(messages.find((m) => m.role === "tool").content)
        .interrupted_by_user,
      true,
    );
    return say("已改为只说明，不写文件");
  });
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "写文件" });
  f.runtime.tick();
  await started;
  f.runtime.control(task.id, "steer", "不要写文件，只说明");
  release();
  await pump(
    f.runtime,
    () => f.store.get("tasks", task.id).status === "completed",
  );
  assert.equal(
    existsSync(path.join(f.runtime.workspace, "cancelled.txt")),
    false,
  );
  assert.equal(f.store.all("artifacts").length, 0);
});

test("steering replaces a suspended approval without executing the obsolete command", async (t) => {
  const f = fixture(t, async (_bot, messages) =>
    messages.some((m) => m.role === "tool")
      ? say("已按最新要求结束")
      : call("terminal_run", { command: "obsolete" }),
  );
  let effects = 0;
  f.runtime.tools.get("terminal_run").run = async () => {
    effects++;
    return { ok: true };
  };
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "运行命令" });
  await f.runtime.run(task.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", task.id).status, "waiting_approval");
  f.runtime.control(task.id, "steer", "取消原操作，只作说明");
  assert.equal(f.store.get("tasks", task.id).status, "queued");
  await f.runtime.run(task.id, new AbortController().signal);
  assert.equal(effects, 0);
  assert.equal(f.store.all("approvals")[0].status, "superseded");
  assert.equal(f.store.get("tasks", task.id).status, "completed");
});

test("review approval never overrides a tool configured to ask the human", async (t) => {
  const f = fixture(t);
  const reviewer = f.runtime.saveBot({ name: "审核员" });
  const bot = f.runtime.saveBot({
    id: f.bot.id,
    reviewerId: reviewer.id,
    permissions: { ...f.bot.permissions, shell: "ask" },
  });
  const task = f.runtime.enqueue({ botId: bot.id, goal: "需要人工确认" });
  const action = { name: "terminal_run", args: { command: "fixture" } };
  f.store.put("reviews", {
    id: "review-test",
    taskId: task.id,
    reviewerId: reviewer.id,
    actionHash: hash(action),
    status: "approved",
    fingerprint: "",
  });
  let effects = 0;
  f.runtime.tools.get("terminal_run").run = async () => {
    effects++;
    return { ok: true };
  };
  await assert.rejects(
    f.runtime.executeCall(
      task,
      bot,
      call(action.name, action.args).tool_calls[0],
      new AbortController().signal,
    ),
    (e) => e instanceof Suspend && e.status === "waiting_approval",
  );
  assert.equal(effects, 0);
  assert.equal(f.store.all("approvals")[0].status, "pending");
});

test("approval persists and executing after approval consumes it only once", async (t) => {
  const f = fixture(t);
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "运行经授权的命令" });
  let effects = 0;
  const original = f.runtime.tools.get("terminal_run");
  original.run = async () => {
    effects++;
    return { ok: true };
  };
  const request = call("terminal_run", { command: "test fixture" }, "approval")
    .tool_calls[0];
  await assert.rejects(
    f.runtime.executeCall(task, f.bot, request, new AbortController().signal),
    (e) => e instanceof Suspend && e.status === "waiting_approval",
  );
  assert.equal(effects, 0);
  const approval = f.store.all("approvals")[0];
  f.runtime.answer(approval.id, true);
  await f.runtime.executeCall(
    task,
    f.bot,
    request,
    new AbortController().signal,
  );
  await f.runtime.executeCall(
    task,
    f.bot,
    request,
    new AbortController().signal,
  );
  assert.equal(effects, 1);
});

test("memory scope isolation, updates and recoverable versions", async (t) => {
  const f = fixture(t);
  const other = f.runtime.saveBot({ name: "另一位" });
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "记住偏好" });
  const run = (name, args, key) =>
    f.runtime.executeCall(
      task,
      f.bot,
      call(name, args, key).tool_calls[0],
      new AbortController().signal,
    );
  await run(
    "memory_save",
    { title: "风格", content: "中文简洁", scope: "bot", source: "用户" },
    "first",
  );
  await run(
    "memory_save",
    { title: "风格", content: "中文详细", scope: "bot", source: "用户修正" },
    "second",
  );
  assert.equal(f.store.all("memories").length, 1);
  assert.equal(f.store.all("versions").length, 1);
  const memory = f.store.all("memories")[0];
  assert.equal(memory.version, 2);
  assert.equal(
    f.runtime.memoryVisible(
      memory,
      f.runtime.enqueue({ botId: other.id, goal: "另一任务" }),
    ),
    false,
  );
  assert.equal(f.runtime.memoryVisible(memory, task), true);
});

test("resource leases exclude other owners and cannot be released by a different task", (t) => {
  const f = fixture(t);
  assert.equal(f.store.lock("article:1", "a"), true);
  assert.equal(f.store.lock("article:1", "b"), false);
  f.store.unlock("article:1", "b");
  assert.equal(f.store.lock("article:1", "b"), false);
  f.store.unlock("article:1", "a");
  assert.equal(f.store.lock("article:1", "b"), true);
});

test(
  "Windows case aliases wait for the same file lease before a competing Bot can write",
  { skip: process.platform !== "win32" },
  async (t) => {
    const f = fixture(t);
    const other = f.runtime.saveBot({ name: "另一个写作者" });
    const owner = f.runtime.enqueue({ botId: f.bot.id, goal: "占用文件" });
    const waiting = f.runtime.enqueue({
      botId: other.id,
      goal: "等待修改同一文件",
    });
    writeFileSync(path.join(f.runtime.workspace, "shared.md"), "original");
    const key = await f.runtime.tools
      .get("file_write")
      .resource({ path: "shared.md" });
    assert.equal(f.store.lock(key, owner.id), true);
    const write = call("file_write", {
      path: "SHARED.MD",
      content: "updated",
      expectedHash: hash("original"),
    }).tool_calls[0];
    await assert.rejects(
      f.runtime.executeCall(
        waiting,
        other,
        write,
        new AbortController().signal,
      ),
      (e) => e instanceof Suspend && e.status === "waiting_lock",
    );
    assert.equal(
      readFileSync(path.join(f.runtime.workspace, "shared.md"), "utf8"),
      "original",
    );
    f.store.unlock(key, owner.id);
    const result = JSON.parse(
      await f.runtime.executeCall(
        waiting,
        other,
        write,
        new AbortController().signal,
      ),
    );
    assert.ok(result.id);
    assert.equal(
      readFileSync(path.join(f.runtime.workspace, "shared.md"), "utf8"),
      "updated",
    );
  },
);

test("scheduler coalesces missed runs, prevents overlap, and handles Shanghai time", async (t) => {
  const f = fixture(t);
  f.store.put("schedules", {
    id: "daily",
    name: "每日任务",
    kind: "daily",
    time: "09:00",
    timeZone: "Asia/Shanghai",
    prompt: "检查",
    botId: f.bot.id,
    conversationId: `bot:${f.bot.id}`,
    enabled: true,
    nextRunAt: Date.now() - 10 * 86400000,
  });
  f.runtime.tick();
  f.runtime.tick();
  assert.equal(f.store.all("tasks").length, 1);
  assert.ok(f.store.get("schedules", "daily").nextRunAt > Date.now());
  assert.equal(
    new Date(
      nextSchedule(
        { kind: "daily", time: "09:00", timeZone: "Asia/Shanghai" },
        Date.parse("2026-10-28T00:30:00Z"),
      ),
    ).toISOString(),
    "2026-10-28T01:00:00.000Z",
  );
});

test("invalid schedules are paused without blocking valid schedules or queued work", async (t) => {
  const f = fixture(t);
  const worker = f.runtime.saveBot({ name: "计划执行者" });
  const group = f.runtime.saveGroup({
    name: "计划群组",
    members: [f.bot.id, worker.id],
    leaderId: f.bot.id,
  });
  const schedule = {
    name: "计划",
    kind: "interval",
    minutes: 1,
    prompt: "检查",
    enabled: true,
    nextRunAt: Date.now() - 1000,
  };
  f.store.put("schedules", {
    ...schedule,
    id: "removed-member",
    botId: worker.id,
    conversationId: `group:${group.id}`,
  });
  f.runtime.saveGroup({ ...group, members: [f.bot.id] });
  f.store.put("schedules", {
    ...schedule,
    id: "deleted-group",
    botId: f.bot.id,
    conversationId: "group:deleted",
  });
  f.store.put("schedules", {
    ...schedule,
    id: "invalid-timezone",
    botId: f.bot.id,
    kind: "daily",
    time: "09:00",
    timeZone: "invalid/timezone",
  });
  f.store.put("schedules", { ...schedule, id: "valid", botId: f.bot.id });
  const ordinary = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "独立的正常任务",
  });
  const errors = [];
  f.runtime.on("runtime-error", (error) => errors.push(error.message));
  f.runtime.tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(
    f.store.get("tasks", ordinary.id).status,
    "completed",
    "an invalid schedule must not starve queued work",
  );
  await pump(f.runtime, () =>
    f.store
      .all("tasks")
      .filter((task) => task.source === "schedule:valid")
      .some((task) => task.status === "completed"),
  );
  for (const key of ["removed-member", "deleted-group", "invalid-timezone"]) {
    assert.equal(f.store.get("schedules", key).enabled, false);
    assert.ok(f.store.get("schedules", key).lastError);
    assert.equal(
      f.store.all("tasks").some((task) => task.source === `schedule:${key}`),
      false,
    );
  }
  f.runtime.tick();
  assert.equal(
    errors.length,
    3,
    "failed schedules should not repeat on every tick",
  );
});

test("transient model failures use bounded exponential retry", async (t) => {
  const f = fixture(t, async () => {
    throw new ModelError("limited", true);
  });
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "请求" });
  for (let n = 0; n < 4; n++)
    await f.runtime.run(task.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", task.id).status, "failed");
  assert.equal(f.store.get("tasks", task.id).retries, 4);
});

test("workspace checks reject traversal, NTFS alternate streams and escaping junctions", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    workspacePath(f.runtime.workspace, "../credentials.json", true),
    /超出/,
  );
  await assert.rejects(
    workspacePath(f.runtime.workspace, "file.txt:hidden", true),
    /相对路径/,
  );
  const external = path.join(f.dir, "private");
  mkdirSync(external);
  writeFileSync(path.join(external, "secret.txt"), "test");
  symlinkSync(
    external,
    path.join(f.runtime.workspace, "escape"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(
    workspacePath(f.runtime.workspace, "escape/secret.txt"),
    /链接目标/,
  );
  assert.equal(privateAddress("127.0.0.1"), true);
  assert.equal(privateAddress("::ffff:192.168.0.2"), true);
  assert.equal(privateAddress("8.8.8.8"), false);
});

test("model adapter sends credentials only as headers and preserves tool protocol", async (t) => {
  let received;
  const url = await fixtureServer(t, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    received = {
      url: req.url,
      auth: req.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks)),
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              ...call("file_list", { path: "." }),
              reasoning_content: "internal fixture reasoning",
            },
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 4 },
      }),
    );
  });
  let usage;
  const result = await complete(
    {
      baseUrl: `${url}/v1`,
      model: "test-model",
      extraBody: { thinking: { type: "disabled" } },
    },
    [{ role: "user", content: "list" }],
    [
      {
        type: "function",
        function: { name: "file_list", parameters: { type: "object" } },
      },
    ],
    "fixture-key",
    new AbortController().signal,
    (u) => {
      usage = u;
    },
  );
  assert.equal(received.url, "/v1/chat/completions");
  assert.equal(received.auth, "Bearer fixture-key");
  assert.equal(JSON.stringify(received.body).includes("fixture-key"), false);
  assert.equal(result.tool_calls[0].function.name, "file_list");
  assert.equal(usage.prompt_tokens, 12);
});

test("HTTP API binds auth/origin and does not expose stored credentials", async (t) => {
  const f = fixture(t);
  f.runtime.saveBot({ id: f.bot.id, apiKey: "super-secret-fixture" });
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  assert.equal((await fetch(`${server.url}/api/state`)).status, 401);
  assert.equal(
    (
      await fetch(`${server.url}/api/bootstrap`, {
        headers: { Origin: "https://attacker.example" },
      })
    ).status,
    403,
  );
  const response = await fetch(`${server.url}/api/state`, {
    headers: { Authorization: `Bearer ${server.token}` },
  });
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.equal(text.includes("super-secret-fixture"), false);
  assert.equal(JSON.parse(text).bots[0].hasKey, true);
});

test("vault round trips an encrypted credential without plaintext on disk", (t) => {
  const dir = mkdtempSync(path.join(output, "vault-"));
  const vault = new Vault(dir);
  vault.set("model", "credential-fixture-only");
  assert.equal(
    readFileSync(path.join(dir, "credentials.json"), "utf8").includes(
      "credential-fixture-only",
    ),
    false,
  );
  const reopened = new Vault(dir);
  assert.equal(reopened.get("model"), "credential-fixture-only");
  assert.equal(
    reopened.redact("echo credential-fixture-only"),
    "echo [REDACTED]",
  );
  reopened.set("escaped", 'fixture-"quoted"\\key');
  const value = {
    content: 'fixture-"quoted"\\key',
    encoded: encodeURIComponent('fixture-"quoted"\\key'),
  };
  assert.deepEqual(JSON.parse(reopened.redact(value)), {
    content: "[REDACTED]",
    encoded: "[REDACTED]",
  });
  assert.deepEqual(JSON.parse(reopened.redact(JSON.stringify(value))), {
    content: "[REDACTED]",
    encoded: "[REDACTED]",
  });
});
