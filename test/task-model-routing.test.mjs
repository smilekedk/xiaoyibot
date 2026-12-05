import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import { assessTask } from "../shared/model-capabilities.mjs";

function setup(t, base = "http://127.0.0.1:9") {
  const f = controlFixture(t);
  f.store.patch("modelConnections", f.bot.modelConnectionId, {
    provider: "custom",
    baseUrl: base + "/owner",
    defaultModel: "base",
  });
  f.store.patch("bots", f.bot.id, {
    provider: "custom",
    baseUrl: base + "/owner",
    model: "base",
    modelRouting: "auto",
    extraBody: { owner_only: true },
  });
  f.vault.set(`model:${f.bot.modelConnectionId}`, "fixture-owner-key");
  f.profile = (name, capabilities, maxComplexity, costTier = 2, other = {}) => {
    const id = `connection-${name}`;
    f.store.put("modelConnections", {
      id,
      name,
      provider: "custom",
      baseUrl: `${base}/${name}`,
      defaultModel: name,
    });
    f.vault.set(`model:${id}`, `fixture-${name}-key`);
    return f.runtime.modelConnections.saveAgentModel({
      connectionId: id,
      model: name,
      capabilities,
      maxComplexity,
      costTier,
      toolSupport: "supported",
      ...other,
    });
  };
  f.task = (goal, extra = {}) =>
    f.runtime.enqueue({ botId: f.bot.id, goal, ...extra });
  f.resolve = (task) =>
    f.runtime.modelRouting.resolve(task, f.runtime.getBot(task.botId));
  return f;
}

test("task complexity chooses low cost capable models, keeps parallel tasks separate and falls back when knowledge is missing", (t) => {
  const f = setup(t);
  f.profile("small-writer", ["writing"], 1, 1);
  f.profile("complex-writer", ["writing"], 3, 3);
  f.profile("reviewer", ["review"], 3, 2);
  f.profile("misleading-super-intelligent-model", [], 0, 1);
  f.profile("no-tools", ["writing"], 3, 1, { toolSupport: "unsupported" });
  const simple = f.task("写作一个简短标题"),
    complex = f.task("撰写复杂的三语文章"),
    review = f.task("审核文章中的逻辑与事实");
  assert.equal(f.resolve(simple).model, "small-writer");
  assert.equal(f.resolve(complex).model, "complex-writer");
  assert.equal(f.resolve(review).model, "reviewer");
  assert.equal(f.resolve(f.task("研究一组资料")).model, "base");
  assert.equal(f.store.get("bots", f.bot.id).model, "base");
  assert.equal(
    f.store.get("tasks", simple.id).modelSelection.model,
    "small-writer",
  );
  assert.equal(assessTask({ goal: "开发一个复杂系统" }).complexity, 3);
});

test("selection remains pinned across restart, disabled candidate falls back once and explicit user fixed mode wins", async (t) => {
  const f = setup(t),
    p = f.profile("writer", ["writing"], 3, 2),
    task = f.task("撰写文章");
  assert.equal(f.resolve(task).model, "writer");
  await f.restart();
  assert.equal(f.resolve(task).model, "writer");
  f.runtime.modelConnections.saveAgentModel({ ...p, enabled: false });
  assert.equal(f.resolve(task).model, "base");
  f.runtime.modelConnections.saveAgentModel({ ...p, enabled: true });
  assert.equal(f.resolve(task).model, "base");
  const task2 = f.task("撰写文章");
  assert.equal(f.resolve(task2).model, "writer");
  f.runtime.saveBot({ id: f.bot.id, modelRouting: "fixed" });
  assert.equal(f.resolve(task2).model, "base");
  assert.equal(f.store.get("tasks", task2.id).modelSelection.mode, "fixed");
});

test("Bot can refine complexity through a real tool call without changing peer tasks or escalating permissions; repeated selections are idempotent and bounded", async (t) => {
  const f = setup(t),
    small = f.profile("small", ["writing"], 1, 1),
    large = f.profile("large", ["writing"], 3, 3),
    reviewer = f.profile("review", ["review"], 3, 2);
  const a = f.task("写作简短标题"),
    b = f.task("写作简短标题");
  f.resolve(a);
  f.resolve(b);
  const args = {
    capability: "writing",
    complexity: 3,
    modelProfileId: large.id,
    reason: "需要复杂论证与完整长文",
  };
  let result = await f.exec(a, "select_task_model", args);
  assert.equal(result.profileId, large.id);
  assert.equal(f.resolve(a).model, "large");
  assert.equal(f.resolve(b).model, "small");
  assert.deepEqual(
    f.resolve(a).permissions,
    f.runtime.getBot(f.bot.id).permissions,
  );
  result = await f.exec(a, "select_task_model", args);
  assert.equal(result.adjustments, 1);
  result = await f.exec(a, "select_task_model", {
    capability: "review",
    complexity: 3,
    modelProfileId: reviewer.id,
    reason: "进入独立核对阶段",
  });
  assert.equal(result.adjustments, 2);
  result = await f.exec(a, "select_task_model", {
    capability: "writing",
    complexity: 1,
    modelProfileId: small.id,
    reason: "再切回",
  });
  assert.match(result.error, /两次/);
  f.store.patch("bots", f.bot.id, { modelRouting: "fixed" });
  result = await f.exec(b, "select_task_model", args);
  assert(result.error);
});

test("actual HTTP model request uses selected API, key and usage attribution, with no classifier request or owner-only parameters", async (t) => {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push({
      url: req.url,
      authorization: req.headers.authorization,
      body: JSON.parse(raw),
    });
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: "A brief title: Tea at Dawn",
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 123, completion_tokens: 9 },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const f = setup(t, `http://127.0.0.1:${server.address().port}`);
  f.profile("writer", ["writing"], 2, 1);
  const task = f.task("写作简短标题");
  await f.runtime.run(task.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/writer/chat/completions");
  assert.equal(calls[0].authorization, "Bearer fixture-writer-key");
  assert.equal(calls[0].body.model, "writer");
  assert.equal(calls[0].body.owner_only, undefined);
  assert(!JSON.stringify(calls[0].body).includes("fixture-writer-key"));
  const ledger = f.store.all("modelUsage");
  assert.equal(ledger[0].model, "writer");
  assert.equal(ledger[0].connectionId, "connection-writer");
  assert.equal(ledger[0].input, 123);
});

test("candidate revoked during asynchronous preparation is rechecked before request; no stale API or key is sent", async (t) => {
  const f = setup(t),
    p = f.profile("writer", ["writing"], 3, 1),
    task = f.task("撰写一篇文章");
  let prepared = false;
  f.runtime.uploads.images = async () => {
    if (!prepared) {
      prepared = true;
      f.runtime.modelConnections.saveAgentModel({ ...p, enabled: false });
    }
    return [];
  };
  const seen = [];
  f.runtime.complete = async (bot, _messages, _schemas, key) => {
    seen.push({ model: bot.model, key });
    return { role: "assistant", content: "已完成" };
  };
  await f.runtime.run(task.id, new AbortController().signal);
  assert.deepEqual(seen, [{ model: "base", key: "fixture-owner-key" }]);
});

test("temporary assistants can auto select using the delegated work complexity and inherit safely for unknown capabilities", async (t) => {
  const f = setup(t);
  f.profile("writer", ["writing"], 3, 2);
  const task = f.task("协调团队");
  const a = await f.exec(task, "spawn_agent", {
    name: "临时写作",
    role: "写作者",
    task: "写作一篇复杂文章",
  });
  assert(!a.error);
  assert.equal(f.runtime.getBot(a.agentId).model, "writer");
  const b = await f.exec(task, "spawn_agent", {
    name: "临时研究",
    role: "研究员",
    task: "研究资料",
  });
  assert(!b.error);
  assert.equal(f.runtime.getBot(b.agentId).model, "base");
  const incapable = f.profile("no-tool-candidate", ["writing"], 3, 1, {
    toolSupport: "unsupported",
  });
  assert.equal(incapable.available, false);
  assert(
    !f.runtime.modelConnections
      .agentPage()
      .models.some((m) => m.id === incapable.id),
  );
  const c = await f.exec(task, "spawn_agent", {
    name: "不能误选",
    role: "写作者",
    task: "写作一篇文章",
    modelProfileId: incapable.id,
  });
  assert(!c.error);
  assert.equal(f.runtime.getBot(c.agentId).model, "base");
});
