import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { controlFixture } from "./control-fixture.mjs";
import { complete, ModelError } from "../server/model.mjs";
import { requestCharacters } from "../server/context.mjs";
import {
  applyOutputLimit,
  modelOutput,
  outputLimit,
  outputMode,
} from "../shared/output-limits.mjs";

const say = (content = "完整交付已完成") => ({
  role: "assistant",
  content,
  reasoning_content: "",
});
const call = (name, args, id = "fixture") => ({
  role: "assistant",
  content: null,
  reasoning_content: "完整思考",
  tool_calls: [
    {
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
const partial = () => ({
  ...call(
    "file_write",
    { path: "must-not-write.txt", content: "未完整确认", expectedHash: "" },
    "partial-valid",
  ),
  content: "尚未完成的片段",
  reasoning_content: "未完成思考".repeat(1000),
  _finishReason: "length",
  tool_calls: [
    ...call(
      "file_write",
      { path: "must-not-write.txt", content: "未完整确认", expectedHash: "" },
      "partial-valid",
    ).tool_calls,
    {
      id: "partial-invalid",
      type: "function",
      function: { name: "file_delete", arguments: '{"path":"unfinished' },
    },
  ],
});
const run = (f, task) => f.runtime.run(task.id, new AbortController().signal);
const current = (f, task) => f.store.get("tasks", task.id);

test("a correction received during a long completed answer stays actionable without a context-budget pause", async (t) => {
  let requests = 0,
    task;
  const article = "长篇文章正文".repeat(15000) + "COMPLETE_ARTICLE_END";
  const f = controlFixture(t, {
    complete: async (_bot, messages) => {
      if (requests++ === 0) {
        f.runtime.control(task.id, "steer", "继续检查文章的事实来源");
        return { ...say(article), reasoning_content: "完整思考".repeat(20000) };
      }
      assert.match(JSON.stringify(messages), /继续检查文章的事实来源/);
      assert.match(JSON.stringify(messages), /responseRef/);
      return say("已按补充要求核查完成");
    },
  });
  f.runtime.saveBot({
    id: f.bot.id,
    contextBudget: 60000,
    contextMode: "custom",
  });
  task = f.root();
  await run(f, task);
  assert.equal(current(f, task).status, "completed");
  assert.equal(requests, 2);
  assert.equal(
    f.store.searchContext(task.id, "COMPLETE_ARTICLE_END", 0).rows[0].message
      .content,
    article,
  );
});

test("a large successful write and thought remain archived with explicit receipts instead of forcing a context pause or replay", async (t) => {
  let requests = 0;
  const text = "分节写作内容".repeat(18000) + "ARTICLE_END";
  const f = controlFixture(t, {
    complete: async (_bot, messages, tools) => {
      if (requests++ === 0)
        return {
          ...call("file_write", {
            path: "long.txt",
            content: text,
            expectedHash: "",
          }),
          reasoning_content: "完整思考".repeat(25000),
        };
      assert.ok(requestCharacters(messages, tools) <= 60000);
      assert.match(JSON.stringify(messages), /最新一批工具已返回/);
      assert.match(JSON.stringify(messages), /long.txt/);
      assert.ok(!messages.some((m) => m.tool_calls?.length));
      assert.ok(!JSON.stringify(messages).includes("_completedExchange"));
      return say();
    },
  });
  f.runtime.saveBot({
    id: f.bot.id,
    contextBudget: 60000,
    contextMode: "custom",
  });
  const task = f.root();
  await run(f, task);
  assert.equal(current(f, task).status, "completed");
  assert.equal(requests, 2);
  assert.equal(f.store.calls(task.id).length, 1);
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, "long.txt"), "utf8"),
    text,
  );
  const original = f.store.searchContext(task.id, "ARTICLE_END", 0).rows[0];
  assert.ok(
    original.message.tool_calls[0].function.arguments.includes("ARTICLE_END"),
  );
  assert.equal(original.message.reasoning_content.length, 100000);
});

test("partial-response notices cannot evict the last completed tool receipt during compaction", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  f.runtime.contexts.append(task.id, [
    { role: "user", content: "保留我的完整目标" },
    { ...say("旧资料".repeat(20000)) },
    call("file_write", {
      path: "already.txt",
      content: "done",
      expectedHash: "",
    }),
    {
      role: "tool",
      tool_call_id: "fixture",
      content: "ALREADY_WRITTEN_RECEIPT",
    },
  ]);
  f.runtime.contexts.interruptResponse(task.id, partial());
  const messages = f.runtime.contexts.prepare(
    current(f, task),
    f.bot,
    "system",
    [],
  );
  assert.match(JSON.stringify(messages), /ALREADY_WRITTEN_RECEIPT/);
  assert.match(JSON.stringify(messages), /保留我的完整目标/);
  assert.ok(
    !messages.some((m) =>
      m.tool_calls?.some((c) => c.id === "partial-invalid"),
    ),
  );
});

test("model maxima replace the legacy 4096 default, manual caps remain explicit, and provider/agent rebinding does not inherit another model's cap", async (t) => {
  const f = controlFixture(t);
  assert.equal(outputLimit(f.bot), 393216);
  const old = { ...f.bot, outputMode: undefined, maxOutputTokens: 4096 };
  f.store.put("bots", old);
  assert.equal(outputLimit(f.runtime.getBot(f.bot.id)), 393216);
  assert.equal(
    outputMode(f.runtime.saveBot({ id: f.bot.id, name: "升级后" })),
    "model",
  );
  f.runtime.saveBot({
    id: f.bot.id,
    outputMode: "custom",
    maxOutputTokens: 4096,
  });
  assert.equal(outputLimit(f.runtime.getBot(f.bot.id)), 4096);
  await f.restart();
  assert.equal(outputLimit(f.runtime.getBot(f.bot.id)), 4096);
  assert.throws(
    () => f.runtime.saveBot({ id: f.bot.id, maxOutputTokens: 393217 }),
    /模型最大输出/,
  );
  for (const cap of [0, -1, 1.1, "100000", Number.MAX_SAFE_INTEGER + 1])
    assert.throws(
      () =>
        f.runtime.saveBot({
          id: f.bot.id,
          outputMode: "custom",
          maxOutputTokens: cap,
        }),
      /正整数/,
    );
  f.runtime.saveBot({ id: f.bot.id, outputMode: "model" });
  const writer = f.runtime.saveBot({
    name: "GLM 写作",
    provider: "glm",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-5.3",
    apiKey: "local-fixture-not-real",
  });
  assert.equal(outputLimit(writer), 131072);
  const profile = f.runtime.modelConnections
    .agentCandidates()
    .find((p) => p.model === writer.model);
  const parent = f.root();
  const agent = f.runtime.agents.spawn(
    {
      name: "临时写作",
      role: "写作",
      task: "撰写",
      modelProfileId: profile.id,
    },
    {
      bot: f.runtime.getBot(f.bot.id),
      task: parent,
      callId: "spawn-output",
      signal: new AbortController().signal,
    },
  );
  assert.equal(outputLimit(f.runtime.getBot(agent.agentId)), 131072);
  const unknown = {
    baseUrl: "https://gateway.example/v1",
    model: "deepseek-flash",
    maxOutputTokens: 4096,
  };
  assert.equal(modelOutput(unknown).tokens, null);
  assert.equal(outputLimit(unknown), null);
  assert.equal(
    modelOutput({
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen-plus",
    }).providerDefaultMax,
    true,
  );
  assert.deepEqual(
    applyOutputLimit(
      { max_tokens: 4096, max_completion_tokens: 2048 },
      unknown,
    ),
    {},
  );
});

test("real HTTP cutoff archives the entire unexecuted batch, automatically resumes after restart and writes exactly once", async (t) => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    const message =
      requests.length === 1
        ? partial()
        : requests.length === 2
          ? call("file_write", {
              path: "complete.txt",
              content: "完整成果",
              expectedHash: "",
            })
          : say();
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            message,
            finish_reason:
              message._finishReason ||
              (message.tool_calls ? "tool_calls" : "stop"),
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: requests.length === 1 ? 131072 : 30,
        },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const f = controlFixture(t);
  f.runtime.saveBot({
    id: f.bot.id,
    provider: "custom",
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    model: "fixture",
    reasoningProtocol: "deepseek",
    maxOutputTokens: 131072,
  });
  const task = f.root();
  await run(f, task);
  assert.equal(current(f, task).status, "queued");
  assert.equal(current(f, task).outputRecovery.attempts, 1);
  assert.equal(f.store.calls(task.id).length, 0);
  assert.equal(
    existsSync(path.join(f.runtime.workspace, "must-not-write.txt")),
    false,
  );
  assert.match(
    f.runtime.contexts.read({ ref: current(f, task).partialResponse.ref }, task)
      .content,
    /未完成思考/,
  );
  assert.ok(
    f.store
      .messages(task.conversationId)
      .some((m) => /正在自动恢复/.test(m.content)),
  );
  await f.restart();
  await run(f, task);
  assert.equal(current(f, task).status, "completed");
  assert.equal(
    f.store.calls(task.id).filter((c) => c.name === "file_write").length,
    1,
  );
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, "complete.txt"), "utf8"),
    "完整成果",
  );
  assert.equal(
    existsSync(path.join(f.runtime.workspace, "must-not-write.txt")),
    false,
  );
  assert.deepEqual(
    requests.map((r) => r.max_tokens),
    [131072, 131072, 131072],
  );
  assert.match(
    requests[1].messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n"),
    /最多一个完整工具调用/,
  );
  assert.ok(!JSON.stringify(requests[1].messages).includes('"partial-valid"'));
  assert.ok(!JSON.stringify(requests[1].messages).includes('"_internal"'));
  assert.equal(
    requests[2].messages.find((m) => m.role === "assistant").tool_calls[0].id,
    "fixture",
  );
});

test("three failed automatic recovery attempts pause durably; steering restarts an exhausted output budget but never a user pause", async (t) => {
  let calls = 0;
  const f = controlFixture(t, {
    complete: async () => {
      calls++;
      return partial();
    },
  });
  const task = f.root();
  for (let i = 0; i < 4; i++) await run(f, task);
  assert.equal(calls, 4);
  assert.equal(current(f, task).pauseReason, "output_limit");
  assert.equal(current(f, task).status, "paused");
  assert.equal(f.store.calls(task.id).length, 0);
  await f.restart();
  f.store.patch("tasks", task.id, { status: "queued" }); // crash between durable recovery decision and status transition
  await run(f, task);
  assert.equal(calls, 4);
  assert.equal(current(f, task).status, "paused");
  f.runtime.control(task.id, "steer", "改为简短回复");
  assert.equal(current(f, task).status, "queued");
  f.runtime.complete = async (_bot, messages) => {
    assert.match(JSON.stringify(messages), /改为简短回复/);
    return say();
  };
  await run(f, task);
  assert.equal(current(f, task).status, "completed");
  const manual = f.root();
  f.runtime.control(manual.id, "pause");
  f.runtime.control(manual.id, "steer", "还要检查事实");
  assert.equal(current(f, manual).status, "paused");
});

test("non-length interruptions stay paused even with automatic continuation enabled", async (t) => {
  const f = controlFixture(t);
  for (const reason of [
    "content_filter",
    "insufficient_system_resource",
    "aborted",
  ]) {
    let requests = 0;
    f.runtime.complete = async () => {
      requests++;
      return { ...partial(), _finishReason: reason };
    };
    const task = f.root();
    await run(f, task);
    assert.equal(requests, 1);
    assert.equal(current(f, task).status, "paused");
    assert.equal(current(f, task).pauseReason, "provider_interrupted");
    assert.equal(f.store.calls(task.id).length, 0);
  }
});

test("provider cap rejection retries once with a visible provider-default fallback; other HTTP errors are not misclassified", async (t) => {
  const limits = [];
  const f = controlFixture(t, {
    complete: async (bot) => {
      limits.push(outputLimit(bot));
      if (limits.length === 1)
        throw Object.assign(new ModelError("模型接口返回 HTTP 400"), {
          outputLimitRejected: true,
        });
      return say();
    },
  });
  const task = f.root();
  await run(f, task);
  assert.equal(current(f, task).status, "queued");
  await f.restart();
  await run(f, task);
  assert.deepEqual(limits, [393216, null]);
  assert.equal(current(f, task).status, "completed");
  assert.ok(
    f.store
      .messages(task.conversationId)
      .some((m) => /API 通道拒绝/.test(m.content)),
  );
  assert.equal(outputLimit(f.runtime.getBot(f.bot.id)), 393216);
  const unrelated = f.root();
  f.runtime.complete = async (bot) => {
    assert.equal(outputLimit(bot), 393216);
    throw new ModelError("模型接口返回 HTTP 401");
  };
  await run(f, unrelated);
  assert.equal(current(f, unrelated).status, "failed");
  assert.equal(current(f, unrelated).outputRecovery, undefined);
});

test("late cutoff or completed tool reply cannot undo user pause/cancel during a model request", async (t) => {
  const f = controlFixture(t);
  for (const action of ["pause", "cancel"]) {
    let entered, release;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    f.runtime.complete = async () => {
      entered();
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    const task = f.root(),
      pending = run(f, task);
    await started;
    f.runtime.control(task.id, action);
    release(
      action === "pause"
        ? partial()
        : call("file_write", {
            path: "late.txt",
            content: "不应执行",
            expectedHash: "",
          }),
    );
    await pending;
    assert.equal(
      current(f, task).status,
      action === "pause" ? "paused" : "cancelled",
    );
    assert.equal(f.store.calls(task.id).length, 0);
    assert.equal(current(f, task).outputRecovery, undefined);
  }
});

test("a delegated worker automatically recovers then the main Bot collects the actual result once", async (t) => {
  const f = controlFixture(t);
  const worker = f.runtime.saveBot({ name: "选题成员" });
  let mainCalls = 0,
    workerCalls = 0;
  f.runtime.complete = async (bot) => {
    if (bot.id === worker.id)
      return workerCalls++ === 0 ? partial() : say("选题已核查，附来源");
    if (mainCalls++ === 0)
      return call("delegate_task", { botId: worker.id, task: "核对选题" });
    return say("已汇总成员的真实核查结果");
  };
  const task = f.root();
  await run(f, task);
  const child = f.store.all("tasks").find((x) => x.parentId === task.id);
  assert.equal(current(f, task).status, "waiting_children");
  await run(f, child);
  assert.equal(current(f, child).status, "queued");
  assert.equal(current(f, task).status, "waiting_children");
  await run(f, child);
  await run(f, task);
  assert.equal(current(f, child).status, "completed");
  assert.equal(current(f, task).status, "completed");
  assert.equal(f.store.all("tasks").length, 2);
  assert.ok(
    f.store
      .calls(task.id)
      .some((c) => c.name === "wait_for_tasks" && /选题已核查/.test(c.result)),
  );
  assert.equal(
    f.store
      .messages(task.conversationId)
      .filter((m) => m.handoff?.stage === "collected").length,
    1,
  );
});

test("actual model adapter transmits the full model maximum without a hidden 32768 clamp and does not leak provider error bodies", async (t) => {
  const requests = [];
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(
      JSON.stringify({ choices: [{ message: say(), finish_reason: "stop" }] }),
    );
  };
  await complete(
    {
      provider: "deepseek",
      model: "deepseek-flash",
      baseUrl: "https://api.deepseek.com/v1",
      maxOutputTokens: 4096,
    },
    [{ role: "user", content: "写作" }],
    [],
    "",
  );
  assert.equal(requests[0].max_tokens, 393216);
  assert.equal(requests[0].max_completion_tokens, undefined);
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        error: {
          message: "max_tokens invalid PRIVATE_PROVIDER_TEXT",
          param: "max_tokens",
        },
      }),
      { status: 400 },
    );
  await assert.rejects(
    () =>
      complete({ baseUrl: "http://127.0.0.1:9", model: "fixture" }, [], [], ""),
    (error) =>
      error.outputLimitRejected &&
      !error.message.includes("PRIVATE_PROVIDER_TEXT"),
  );
});
