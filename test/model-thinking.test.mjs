import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { complete, modelRequestMessages } from "../server/model.mjs";
import { requestCharacters } from "../server/context.mjs";
import { modelProtocol } from "../server/model-protocol.mjs";
import { applyReasoning, validateReasoning } from "../shared/model-options.mjs";
import { controlFixture } from "./control-fixture.mjs";

const tool = {
  type: "function",
  function: {
    name: "list_bots",
    description: "List",
    parameters: { type: "object", properties: { scope: { type: "string" } } },
  },
};
async function provider(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    let data;
    try {
      data = respond(body, requests.length);
    } catch (error) {
      res.writeHead(400);
      return res.end(JSON.stringify({ error: { message: error.message } }));
    }
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            message: data,
            finish_reason: data.tool_calls?.length ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, requests };
}
test("provider-specific reasoning options send documented fields and reject unsupported strength", () => {
  assert.deepEqual(
    applyReasoning(
      {},
      { provider: "deepseek", model: "deepseek-flash", reasoningEffort: "max" },
    ),
    { thinking: { type: "enabled" }, reasoning_effort: "max" },
  );
  assert.deepEqual(
    applyReasoning(
      { reasoning_effort: "high", thinking_budget: 12 },
      { provider: "deepseek", model: "deepseek-flash", reasoningEffort: "off" },
    ),
    { thinking: { type: "disabled" } },
  );
  assert.deepEqual(
    applyReasoning(
      {},
      { provider: "qwen", model: "qwen-plus", reasoningEffort: "medium" },
    ),
    { enable_thinking: true, thinking_budget: 4096 },
  );
  assert.deepEqual(
    applyReasoning(
      {},
      { provider: "glm", model: "glm-5.3", reasoningEffort: "low" },
    ),
    { thinking: { type: "enabled" }, reasoning_effort: "low" },
  );
  assert.throws(
    () =>
      validateReasoning({
        provider: "glm",
        model: "glm-5.3",
        reasoningEffort: "off",
      }),
    /不支持/,
  );
  assert.throws(
    () =>
      validateReasoning({
        provider: "glm",
        model: "glm-4.7",
        reasoningEffort: "high",
      }),
    /不支持/,
  );
  assert.deepEqual(
    applyReasoning(
      { thinking: { type: "disabled" } },
      { provider: "custom", model: "unknown" },
    ),
    { thinking: { type: "disabled" } },
  );
});
test("real HTTP adapter preserves empty reasoning, original call IDs and exact subsequent reasoning", async (t) => {
  const original = "Provider reasoning is preserved verbatim.";
  const p = await provider(t, (body, n) => {
    if (n === 1)
      return {
        role: "assistant",
        content: null,
        reasoning_content: original,
        tool_calls: [
          {
            id: "provider-original",
            type: "function",
            function: { name: "list_bots", arguments: "{}" },
          },
        ],
      };
    const a = body.messages.find((m) => m.role === "assistant");
    assert.equal(a.reasoning_content, original);
    assert.equal(a.tool_calls[0].id, "provider-original");
    assert.equal(body.messages.at(-1).tool_call_id, "provider-original");
    assert.ok(!JSON.stringify(body).includes("_providerId"));
    return { role: "assistant", content: "完成", reasoning_content: "" };
  });
  const bot = {
    provider: "deepseek",
    baseUrl: p.url,
    model: "deepseek-flash",
    reasoningEffort: "high",
  };
  const first = await complete(
    bot,
    [{ role: "user", content: "检查" }],
    [tool],
    "",
  );
  first.tool_calls[0]._providerId = first.tool_calls[0].id;
  first.tool_calls[0].id = "xy_1_0_provider-original";
  const second = await complete(
    bot,
    [
      { role: "user", content: "检查" },
      first,
      { role: "tool", tool_call_id: first.tool_calls[0].id, content: "[]" },
    ],
    [tool],
    "",
  );
  assert.equal(second.reasoning_content, "");
  assert.equal(p.requests[0].reasoning_effort, "high");
});
test("eight-member group passes a strict thinking provider and old failed wait protocol can resume without duplicating members", async (t) => {
  const p = await provider(t, (body) => {
    for (const m of body.messages)
      if (m.role === "assistant") {
        assert.equal(
          typeof m.reasoning_content,
          "string",
          "missing reasoning_content",
        );
        for (const call of m.tool_calls || [])
          assert.notEqual(call.id, "group_member_replies");
      }
    assert.ok(!JSON.stringify(body).includes('"_internal"'));
    return { role: "assistant", content: "群回应完成", reasoning_content: "" };
  });
  const f = controlFixture(t),
    leader = f.runtime.saveBot({
      id: f.bot.id,
      baseUrl: p.url,
      provider: "deepseek",
      model: "deepseek-flash",
      reasoningEffort: "low",
    });
  const members = [
    leader,
    ...Array.from({ length: 7 }, (_, i) =>
      f.runtime.saveBot({ name: `成员 ${i + 1}`, model: "deepseek-flash" }),
    ),
  ];
  const group = f.runtime.saveGroup({
    name: "八人验证",
    members: members.map((b) => b.id),
    leaderId: leader.id,
  });
  const root = f.runtime.enqueue({
    conversationId: `group:${group.id}`,
    goal: "大家好",
    groupParticipation: true,
  });
  await f.runtime.run(root.id, new AbortController().signal);
  const children = f.store
    .all("tasks")
    .filter((task) => task.parentId === root.id);
  assert.equal(children.length, 7);
  for (const child of children)
    await f.runtime.run(child.id, new AbortController().signal);
  // Simulate the exact legacy saved protocol: no _internal marker or thinking field.
  const old = f.store.get("tasks", root.id);
  old.protocol.forEach((m) => delete m._internal);
  f.store.patch("tasks", root.id, {
    protocol: old.protocol,
    status: "failed",
    error: "模型接口返回 HTTP 400",
  });
  await f.restart();
  f.runtime.control(root.id, "resume");
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", root.id).status, "completed");
  assert.equal(f.store.all("tasks").length, 8);
  assert.equal(p.requests.length, 8);
  assert.equal(f.runtime.usage.summary().total.requests, 8);
});
test("synthetic waits and legacy non-reasoning history remain explicit data, not fabricated thought", () => {
  const messages = [
    { role: "assistant", content: "历史结论" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "xy_2_0_collect_media_results",
          type: "function",
          function: { name: "wait_for_media", arguments: "{}" },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "xy_2_0_collect_media_results",
      content: '{"status":"succeeded"}',
    },
  ];
  const wire = modelProtocol(messages, { requireReasoning: true });
  assert.ok(wire.every((m) => m.role === "system"));
  assert.match(wire.at(-1).content, /succeeded/);
  assert.ok(!wire.some((m) => Object.hasOwn(m, "reasoning_content")));
});
test("provider error diagnostics classify known faults without echoing secrets or prompts", async (t) => {
  const p = await provider(t, () => {
    throw new Error(
      "missing reasoning_content; sk-secret-should-never-appear; private prompt",
    );
  });
  await assert.rejects(
    () =>
      complete(
        { provider: "deepseek", model: "deepseek-flash", baseUrl: p.url },
        [{ role: "user", content: "a" }],
        [tool],
        "",
      ),
    (error) =>
      /思考模式/.test(error.message) &&
      !error.message.includes("private") &&
      !error.message.includes("sk-secret"),
  );
});

test("long-task budget includes internal-history wire encoding while preserving the latest result and user requirements", (t) => {
  const f = controlFixture(t);
  const bot = f.runtime.saveBot({
    id: f.bot.id,
    provider: "deepseek",
    model: "deepseek-flash",
    contextBudget: 20000,
  });
  const task = f.root();
  f.runtime.contexts.append(task.id, [
    { role: "user", content: "REQUIREMENT_KEEP" },
  ]);
  for (let i = 0; i < 20; i++) {
    f.runtime.contexts.append(task.id, [
      {
        role: "assistant",
        _internal: true,
        content: null,
        tool_calls: [
          {
            id: `internal-${i}`,
            type: "function",
            function: { name: "wait_for_tasks", arguments: "{}" },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: `internal-${i}`,
        content: JSON.stringify({
          result: `latest-${i}`,
          details: '"quoted\\value"'.repeat(200),
        }),
      },
    ]);
  }
  const messages = f.runtime.contexts.prepare(
    f.store.get("tasks", task.id),
    bot,
    "Test system",
    [tool],
  );
  const measured = requestCharacters(
    modelRequestMessages(bot, messages, [tool]),
    [tool],
  );
  assert.ok(measured <= 20000);
  assert.equal(
    measured,
    f.store.get("tasks", task.id).contextState.requestCharacters,
  );
  assert.match(JSON.stringify(messages), /REQUIREMENT_KEEP/);
  assert.match(JSON.stringify(messages), /latest-19/);
  assert.ok(f.store.get("tasks", task.id).contextState.omittedMessages > 0);
  assert.equal(f.store.contextCount(task.id), 41);
});
