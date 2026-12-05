import test from "node:test";
import assert from "node:assert/strict";
import { outputLimit } from "../shared/output-limits.mjs";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Runtime } from "../server/runtime.mjs";
import { requestCharacters } from "../server/context.mjs";
import { retainedFileResults } from "../server/context-receipts.mjs";

const say = (content) => ({ role: "assistant", content });
const call = (name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: "fixture",
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
function fixture(t, model = async () => say("完成")) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/context-"));
  const values = new Map();
  const f = {
    directory,
    values,
    options: {
      autostart: false,
      workspace: path.join(directory, "workspace"),
      complete: model,
    },
    vault: {
      has: (key) => values.has(key),
      get: (key) => values.get(key) || "",
      set: (key, value) => values.set(key, value),
      redact: (value) => {
        let text = typeof value === "string" ? value : JSON.stringify(value);
        for (const secret of values.values())
          if (secret) text = text.split(secret).join("[REDACTED]");
        return text;
      },
    },
  };
  f.open = () => {
    f.store = new Store(directory);
    f.runtime = new Runtime(f.store, f.vault, f.options);
    f.bot = f.runtime.saveBot({
      id: f.store.all("bots")[0].id,
      contextBudget: 60000,
      contextMode: "custom",
    });
  };
  f.restart = async () => {
    await f.runtime.close();
    f.store.close();
    f.open();
  };
  f.open();
  t.after(async () => {
    await f.runtime.close();
    f.store.close();
  });
  f.enqueue = (goal = "长期研究，保留证据", extra = {}) =>
    f.runtime.enqueue({ botId: f.bot.id, goal, ...extra });
  return f;
}
function assertProtocol(messages) {
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    assert.equal(
      message._contextId,
      undefined,
      "internal archive IDs never leak into the API schema",
    );
    if (message.tool_calls) {
      const replies = messages.slice(i + 1, i + 1 + message.tool_calls.length);
      assert.deepEqual(
        new Set(replies.map((m) => m.tool_call_id)),
        new Set(message.tool_calls.map((c) => c.id)),
      );
      assert.ok(replies.every((m) => m.role === "tool"));
    }
    if (message.role === "tool") {
      const assistant = messages.slice(0, i).findLast((m) => m.role !== "tool");
      assert.ok(
        assistant?.tool_calls?.some((c) => c.id === message.tool_call_id),
      );
    }
  }
}

test("long execution survives repeated compaction and restart, retains corrections and checkpoints and recalls the original early result", async (t) => {
  let index = 0,
    task,
    controller = new AbortController(),
    recalled = false;
  const requests = [];
  const fact = "ARCHIVE_ONLY_FACT_7391: 原始证据在第 17,000 字之后。";
  const correction = "本轮只写英文；准确保留 REVISION_42；不要发布。";
  const f = fixture(t, async (bot, messages, tools, _key, _signal, usage) => {
    const step = index++;
    requests.push({ step, messages });
    assert.ok(requestCharacters(messages, tools) <= bot.contextBudget);
    assertProtocol(messages);
    if (step > 1)
      assert.ok(
        messages.some(
          (m) => m.role === "system" && /CHECKPOINT_61/.test(m.content),
        ),
      );
    if (step > 5)
      assert.ok(
        messages.some(
          (m) => m.role === "user" && m.content.includes(correction),
        ),
      );
    usage({ prompt_tokens: 12345, completion_tokens: 80 });
    if (step === 0)
      return call("context_checkpoint", {
        content: "CHECKPOINT_61：先核实资料，输出 reports/long.md，尚未发布。",
      });
    if (step === 1)
      return call("file_read", { path: "early.txt", limit: 20000 });
    if (step === 5) {
      f.runtime.control(task.id, "steer", correction);
      return say("收到补充，下一轮重新规划。");
    }
    if (step === 40) {
      controller.abort();
      return say("此回复不可提交");
    }
    // A long task reads new segments and hands back usable stages instead of
    // rereading the same segment. Keep the compaction/restart stress while
    // allowing the production loop guard to remain enabled.
    if (step === 20 || step === 35 || step === 60)
      return call("submit_work", {
        content: `阶段 ${step}：已整理当前文件里的中间材料，可用于提纲。早期资料的具体事实仍需按原始引用回读后核实；尚未发布。`,
      });
    if (step === 81)
      return call("history_search", {
        query: "ARCHIVE_ONLY_FACT_7391",
        scope: "task",
      });
    if (step === 82) {
      const result = JSON.parse(
        messages.findLast((m) => m.role === "tool").content,
      );
      const original = result.entries.find((entry) => entry.role === "tool");
      assert.ok(original, "the original early tool result remains searchable");
      return call("history_read", {
        ref: original.ref,
        offset: original.offset,
      });
    }
    if (step === 83) {
      assert.match(
        JSON.parse(messages.findLast((m) => m.role === "tool").content).content,
        /ARCHIVE_ONLY_FACT_7391/,
      );
      recalled = true;
      return say("已从原始记录恢复关键证据；遵守英文要求并保留 REVISION_42。");
    }
    return call("file_read", {
      path: "filler.txt",
      offset: step * 15000,
      limit: 15000,
    });
  });
  f.bot = f.runtime.saveBot({ id: f.bot.id, maxSteps: 100 });
  writeFileSync(
    path.join(f.runtime.workspace, "early.txt"),
    "早期资料。".repeat(3500) + fact,
  );
  writeFileSync(
    path.join(f.runtime.workspace, "filler.txt"),
    "普通中间材料，不是早期证据。".repeat(100000),
  );
  task = f.enqueue("完成长期研究；GOAL_27 不得遗忘。");
  await f.runtime.run(task.id, controller.signal);
  assert.equal(index, 41);
  const countBeforeRestart = f.store.contextCount(task.id);
  assert.ok(f.store.get("tasks", task.id).contextState.compactions > 5);
  assert.ok(
    requests
      .filter((r) => r.step > 10)
      .every(
        (r) => !JSON.stringify(r.messages).includes("ARCHIVE_ONLY_FACT_7391"),
      ),
  );
  await f.restart();
  assert.equal(f.store.get("tasks", task.id).status, "queued");
  assert.equal(f.store.contextCount(task.id), countBeforeRestart);
  controller = new AbortController();
  await f.runtime.run(task.id, controller.signal);
  const finished = f.store.get("tasks", task.id);
  assert.equal(finished.status, "completed", finished.error);
  assert.ok(recalled);
  assert.match(finished.contextCheckpoint.content, /CHECKPOINT_61/);
  assert.ok(finished.contextState.compactions > 30);
  assert.equal(finished.contextState.lastInputTokens, 12345);
  assert.ok(finished.contextState.omittedMessages > 100);
  assert.equal(
    f.store
      .searchContext(task.id, "ARCHIVE_ONLY_FACT_7391")
      .rows.some((r) => r.message.role === "tool"),
    true,
  );
  assert.equal(
    new Set(f.store.calls(task.id).map((c) => c.id)).size,
    f.store.calls(task.id).length,
  );
});

test("identical reads keep one copy in a model request while changed versions, distinct inputs, write receipts and archives remain separate", (t) => {
  const f = fixture(t),
    task = f.enqueue("核对稿件");
  const source = "可追溯原文 ".repeat(350),
    changed = source + "新版";
  const reads = [
    ["file_read", "draft.md", source],
    ["file_read", "draft.md", source],
    ["file_read", "draft.md", changed],
    ["file_read", "other.md", source],
    ["file_write", "draft.md", source],
    ["file_write", "draft.md", source],
  ];
  const protocol = reads.flatMap(([name, path, content], index) => {
    const caller = call(name, { path });
    caller.tool_calls[0].id = String(index);
    return [
      caller,
      { role: "tool", tool_call_id: String(index), _toolName: name, content },
    ];
  });
  const saved = f.runtime.contexts.append(task.id, protocol);
  const replies = f.runtime.contexts
    .prepare(saved, f.bot, "核对", [])
    .filter((m) => m.role === "tool");
  const first = JSON.parse(replies[0].content);
  assert.equal(first.unchanged, true);
  assert.equal(
    f.runtime.contexts.read({ ref: first.historyRef }, task).content,
    source,
  );
  assert.equal(
    f.runtime.contexts.read({ ref: first.sameAs }, task).content,
    source,
  );
  assert.deepEqual(
    replies.slice(1).map((m) => m.content),
    [source, changed, source, source, source],
  );
  assert.ok(replies.every((m) => m._readDigest === undefined));
  assert.equal(f.store.get("tasks", task.id).protocol[1].content, source);
});

test("new complete editor snapshots supersede only the same tab, keeping old failures and user instructions", (t) => {
  const f = fixture(t),
    task = f.enqueue();
  const snapshot = (id, pageId, value, extra = {}) => {
    const caller = call("browser_read", { pageId });
    caller.tool_calls[0].id = id;
    return [
      caller,
      {
        role: "tool",
        tool_call_id: id,
        _toolName: "browser_read",
        content: JSON.stringify({
          url: "https://example.com/edit",
          inputCount: 1,
          nextInputOffset: null,
          offset: 0,
          nextOffset: null,
          inputs: [{ name: "body", value }],
          notices: [],
          text: "editor",
          ...extra,
        }),
      },
    ];
  };
  const saved = f.runtime.contexts.append(task.id, [
    { role: "user", content: "必须保留这条发布要求" },
    ...snapshot("a", "first", "OLD", {
      notices: ["Incomplete edition"],
      status: "partial",
      completedActions: 2,
      notExecuted: [{ kind: "click", target: "#publish" }],
    }),
    ...snapshot("b", "second", "OTHER_TAB"),
    ...snapshot("c", "first", "CURRENT"),
    ...snapshot("d", "first", "FOCUSED", {
      requestedFields: ["body"],
      missingFields: [],
    }),
    ...snapshot("e", "article", "search", {
      text: "FIRST_UNIQUE_TEXT_PAGE",
      nextOffset: 18000,
    }),
    ...snapshot("f", "article", "search", {
      text: "LAST_UNIQUE_TEXT_PAGE",
      offset: 18000,
    }),
  ]);
  const messages = f.runtime.contexts.prepare(saved, f.bot, "核对", []);
  assertProtocol(messages);
  assert.equal(messages[1].content, "必须保留这条发布要求");
  const replies = messages
    .filter((m) => m.role === "tool")
    .map((m) => JSON.parse(m.content));
  assert.equal(replies[0].inputs, undefined);
  assert.equal(replies[0].completedActions, 2);
  assert.deepEqual(replies[0].notExecuted, [
    { kind: "click", target: "#publish" },
  ]);
  assert.deepEqual(replies[0].notices, ["Incomplete edition"]);
  assert.equal(
    JSON.parse(
      f.runtime.contexts.read({ ref: replies[0].historyRef }, task).content,
    ).inputs[0].value,
    "OLD",
  );
  assert.equal(replies[1].inputs[0].value, "OTHER_TAB");
  assert.equal(replies[2].inputs[0].value, "CURRENT");
  assert.equal(replies[3].inputs[0].value, "FOCUSED");
  assert.equal(replies[4].text, "FIRST_UNIQUE_TEXT_PAGE");
  assert.equal(replies[5].text, "LAST_UNIQUE_TEXT_PAGE");
});

test("large tool JSON has an explicit complete archive and can be paged without corruption", async (t) => {
  const f = fixture(t);
  const task = f.enqueue();
  const raw = JSON.stringify({
    text: '"\\\n汉字'.repeat(9000),
    last: "TAIL_993",
  });
  const saved = f.runtime.contexts.append(task.id, [
    { role: "tool", tool_call_id: "large", content: raw },
  ]);
  const preview = JSON.parse(saved.protocol[0].content);
  assert.equal(preview.truncated, true);
  let content = "",
    offset = 0,
    pages = 0;
  do {
    const result = f.runtime.contexts.read(
      { ref: preview.historyRef, offset },
      task,
    );
    assert.ok(JSON.stringify(result).length < 14000);
    content += result.content;
    offset = result.nextOffset;
    pages++;
  } while (offset !== null);
  assert.ok(pages > 5);
  assert.equal(content, raw);
  assert.equal(JSON.parse(content).last, "TAIL_993");
});

test("previous conversations remain searchable beyond the recent-message window; unrelated chats and worker trees are inaccessible", async (t) => {
  const f = fixture(t);
  const prior = f.enqueue("早期约定");
  f.store.message(
    prior.conversationId,
    "user",
    "PREFERENCE_314：文章中不要出现电话号码。",
    { taskId: prior.id },
  );
  for (let n = 0; n < 80; n++)
    f.store.message(prior.conversationId, "assistant", `后续对话 ${n}`);
  f.store.patch("tasks", prior.id, { status: "completed" });
  await f.restart();
  const current = f.enqueue("继续写作", { contextTaskId: prior.id });
  const found = f.runtime.contexts.search(
    { query: "PREFERENCE_314", scope: "conversation" },
    current,
  );
  assert.equal(found.total, 1);
  assert.match(
    f.runtime.contexts.read({ ref: found.entries[0].ref }, current).content,
    /不要出现电话号码/,
  );
  const otherBot = f.runtime.saveBot({ name: "无关 Bot" });
  const other = f.runtime.enqueue({ botId: otherBot.id, goal: "无关任务" });
  const otherContext = f.runtime.contexts.append(other.id, [
    say("PRIVATE_212"),
  ]);
  assert.throws(
    () =>
      f.runtime.contexts.read(
        { ref: `context:${otherContext.protocol[0]._contextId}` },
        current,
      ),
    /无权/,
  );
  assert.throws(
    () =>
      f.runtime.contexts.search(
        { query: "", scope: "task", taskId: other.id },
        current,
      ),
    /无权/,
  );
  const agent = {
    ...current,
    id: "test-agent-task",
    agent: { ownerBotId: f.bot.id },
  };
  assert.throws(
    () =>
      f.runtime.contexts.search({ query: "", scope: "conversation" }, agent),
    /临时 Agent/,
  );
  assert.throws(
    () => f.runtime.contexts.read({ ref: found.entries[0].ref }, agent),
    /无权/,
  );
  const own = f.runtime.contexts.append(current.id, [say("本轮上下文")]);
  assert.match(
    f.runtime.contexts.read(
      { ref: `context:${own.protocol[0]._contextId}` },
      agent,
    ).content,
    /本轮上下文/,
  );
});

test("insufficient context budget pauses instead of discarding any user instruction; raising budget resumes", async (t) => {
  let requests = 0;
  const f = fixture(t, async () => {
    requests++;
    return say("已读取全部要求");
  });
  const goal = "完整用户目标".repeat(10000) + "GOAL_END_8";
  const task = f.enqueue(goal);
  const correction = "完整用户补充".repeat(4000) + "STEERING_END_8";
  f.runtime.control(task.id, "steer", correction);
  await f.runtime.run(task.id, new AbortController().signal);
  const paused = f.store.get("tasks", task.id);
  assert.equal(paused.status, "paused");
  assert.match(paused.error, /上下文文字预算不足/);
  assert.equal(requests, 0);
  assert.equal(paused.goal, goal);
  assert.ok(paused.protocol.some((m) => m.content.includes("STEERING_END_8")));
  f.runtime.saveBot({ id: f.bot.id, contextBudget: 200000 });
  f.runtime.control(task.id, "resume");
  await f.runtime.run(task.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  assert.equal(requests, 1);
});

test("budget compaction retains both read pages of the current handoff before removing unrelated history", (t) => {
  const f = fixture(t);
  const task = f.enqueue("读取同事已经交回的原文并完成交接");
  for (let offset = 0; offset < 8000; offset += 4000) {
    f.runtime.contexts.append(task.id, [
      call("history_read", { ref: "context:123", offset, limit: 4000 }),
      {
        role: "tool",
        tool_call_id: "fixture",
        content: JSON.stringify({
          ref: "context:123",
          totalChars: 8000,
          offset,
          content:
            "内容".repeat(1900) +
            (offset ? "HANDOFF_SECOND_PAGE" : "HANDOFF_FIRST_PAGE"),
          nextOffset: offset ? null : 4000,
        }),
      },
    ]);
  }
  for (let i = 0; i < 16; i++)
    f.runtime.contexts.append(task.id, [
      say("已处理历史 " + i + "旧记录".repeat(1000)),
    ]);
  const messages = f.runtime.contexts.prepare(
    f.store.get("tasks", task.id),
    f.bot,
    "s".repeat(26000),
    [],
  );
  assert(requestCharacters(messages, []) <= 60000);
  assertProtocol(messages);
  assert.match(JSON.stringify(messages), /HANDOFF_FIRST_PAGE/);
  assert.match(JSON.stringify(messages), /HANDOFF_SECOND_PAGE/);
  assert(f.store.get("tasks", task.id).contextState.compactions > 0);
});

test("budget compaction preserves a full draft over redundant receipts and invalidates old versions", (t) => {
  const f = fixture(t);
  const task = f.enqueue("审核这篇稿件，不要反复回读");
  const full = "DRAFT_START_47" + "真实稿件".repeat(2600) + "DRAFT_END_47";
  const appendRead = (args, data) =>
    f.runtime.contexts.append(task.id, [
      call("file_read", { path: "draft.txt", ...args }),
      { role: "tool", tool_call_id: "fixture", content: JSON.stringify(data) },
    ]);
  appendRead(
    { limit: 20000 },
    { path: "draft.txt", content: full, sha256: "v1", nextOffset: null },
  );
  appendRead(
    { limit: 100 },
    {
      path: "draft.txt",
      content: full.slice(0, 100),
      sha256: "v1",
      nextOffset: 100,
      truncated: true,
    },
  );
  for (let i = 0; i < 16; i++)
    f.runtime.contexts.append(task.id, [
      say(`已核对部分 ${i}:` + "旧记录".repeat(1000)),
    ]);
  const messages = f.runtime.contexts.prepare(
    f.store.get("tasks", task.id),
    f.bot,
    "s".repeat(26000),
    [],
  );
  assert.ok(requestCharacters(messages, []) <= 60000);
  assertProtocol(messages);
  assert.match(JSON.stringify(messages), /DRAFT_END_47/);
  assert.ok(f.store.get("tasks", task.id).contextState.compactions > 0);
  appendRead(
    { limit: 100 },
    {
      path: "draft.txt",
      content: "新版本片段",
      sha256: "v2",
      nextOffset: 100,
      truncated: true,
    },
  );
  const kept = retainedFileResults(f.store.get("tasks", task.id).protocol);
  assert.ok([...kept].every((m) => JSON.parse(m.content).sha256 === "v2"));
});

test("budget includes system and tool definitions, protects complete tool batches, and counts images separately", async (t) => {
  const f = fixture(t);
  const task = f.enqueue();
  f.runtime.contexts.append(task.id, [
    { role: "user", content: "不可删除的目标" },
    { ...call("file_read", { path: "a" }), content: "a".repeat(30000) },
    { role: "tool", tool_call_id: "fixture", content: "done" },
    { role: "user", content: "不可删除的纠正" },
    say("b".repeat(9000)),
  ]);
  const system = "s".repeat(26000);
  const tools = [{ description: "t".repeat(10000) }];
  const images = [
    {
      role: "user",
      content: [
        {
          type: "image_url",
          image_url: { url: "data:image/png;base64," + "x".repeat(100000) },
        },
      ],
    },
  ];
  const messages = f.runtime.contexts.prepare(
    f.store.get("tasks", task.id),
    f.bot,
    system,
    tools,
    images,
  );
  assert.ok(requestCharacters(messages, tools) <= 60000);
  assertProtocol(messages);
  assert.ok(messages.some((m) => m.content === "不可删除的纠正"));
  assert.equal(f.store.get("tasks", task.id).contextState.images, 1);
  assert.ok(!messages.some((m) => m.tool_call_id === "fixture"));
  assert.equal(f.store.contextCount(task.id), 5);
});

test("archive migration is idempotent; checkpoint and recalled data are redacted; defaults use characters, not 1M tokens", async (t) => {
  const f = fixture(t);
  assert.equal(f.bot.contextBudget, 60000);
  assert.equal(outputLimit(f.bot), 393216);
  for (const budget of [0, -1, 19999, 4000001, NaN, "1000000"])
    assert.throws(
      () => f.runtime.saveBot({ id: f.bot.id, contextBudget: budget }),
      /请求文本预算/,
    );
  f.values.set("test-secret", "fake-key-do-not-leak");
  const task = f.enqueue();
  f.store.patch("tasks", task.id, {
    protocol: [
      { role: "user", content: "旧版目标" },
      say("fake-key-do-not-leak"),
    ],
  });
  f.runtime.contexts.ensure(f.store.get("tasks", task.id));
  f.runtime.contexts.ensure(f.store.get("tasks", task.id));
  assert.equal(f.store.contextCount(task.id), 2);
  const matches = f.runtime.contexts.search(
    { query: "REDACTED", scope: "task" },
    task,
  );
  assert.equal(matches.total, 1);
  assert.equal(
    f.runtime.contexts.read({ ref: matches.entries[0].ref }, task).content,
    "[REDACTED]",
  );
  f.runtime.contexts.checkpoint("已处理 fake-key-do-not-leak", task);
  assert.match(
    f.store.get("tasks", task.id).contextCheckpoint.content,
    /REDACTED/,
  );
  assert.throws(
    () => f.runtime.contexts.checkpoint("x".repeat(8001), task),
    /8000/,
  );
});

test("latest tool exchange stays visible and oversized completed calls retain archived originals and explicit receipts", async (t) => {
  const f = fixture(t);
  const task = f.enqueue();
  const batch = {
    role: "assistant",
    content: null,
    tool_calls: Array.from({ length: 6 }, (_, i) => ({
      id: `batch_${i}`,
      type: "function",
      function: {
        name: "file_read",
        arguments: JSON.stringify({ path: `${i}.txt` }),
      },
    })),
  };
  let saved = f.runtime.contexts.append(task.id, [
    { role: "user", content: "继续" },
    batch,
    ...batch.tool_calls.map((c) => ({
      role: "tool",
      tool_call_id: c.id,
      content: "证据".repeat(7000),
    })),
  ]);
  const messages = f.runtime.contexts.prepare(
    saved,
    f.bot,
    "system".repeat(5000),
    [],
  );
  assertProtocol(messages);
  assert.equal(messages.filter((m) => m.role === "tool").length, 6);
  for (const m of messages.filter((m) => m.role === "tool")) {
    const preview = JSON.parse(m.content);
    assert.ok(preview.historyRef);
    assert.match(
      f.runtime.contexts.read({ ref: preview.historyRef }, task).content,
      /证据/,
    );
  }
  saved = f.runtime.contexts.append(task.id, [
    call("file_write", { content: "x".repeat(70000) }),
    { role: "tool", tool_call_id: "fixture", content: "已写入" },
  ]);
  const count = f.store.contextCount(task.id);
  const large = f.runtime.contexts.prepare(saved, f.bot, "system", []);
  assert.ok(requestCharacters(large, []) <= 60000);
  assert.match(JSON.stringify(large), /已写入/);
  assert.ok(!large.some((m) => m.tool_calls?.length));
  assert.equal(f.store.contextCount(task.id), count);
  assert.equal(
    f.store.contextEntry(count - 1)?.message?.tool_calls?.[0]?.function
      ?.arguments?.length > 70000,
    true,
  );
});

test("new task history keeps whole-message references and is not crowded out by interim or temporary-agent chatter", async (t) => {
  let captured;
  const f = fixture(t, async (_bot, messages) => {
    captured = messages;
    return say("完成");
  });
  const prior = f.enqueue("原先的任务");
  f.store.message(
    prior.conversationId,
    "user",
    "VISIBLE_PREFERENCE_713：引用原始来源。",
    {
      taskId: prior.id,
      attachments: [{ id: "upload-context-fixture", name: "原始证据.pdf" }],
    },
  );
  const longMessage = f.store.message(
    prior.conversationId,
    "assistant",
    "长回复".repeat(12000) + "HISTORY_TAIL_824",
    { taskId: prior.id },
  );
  const child = f.store.put("tasks", {
    ...prior,
    id: "context-fixture-child",
    parentId: prior.id,
    status: "completed",
  });
  for (let n = 0; n < 40; n++) {
    f.store.message(prior.conversationId, "assistant", `CHILD_NOISE_${n}`, {
      taskId: child.id,
    });
    f.store.message(prior.conversationId, "assistant", `INTERIM_NOISE_${n}`, {
      taskId: prior.id,
      interim: true,
    });
  }
  f.store.patch("tasks", prior.id, { status: "completed" });
  const task = f.enqueue("接着处理", { contextTaskId: prior.id });
  await f.runtime.run(task.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  const initial = captured.find((m) => m.role === "user").content;
  assert.match(initial, /VISIBLE_PREFERENCE_713/);
  assert.match(initial, new RegExp(`message:${longMessage.id}`));
  assert.doesNotMatch(initial, /CHILD_NOISE_|INTERIM_NOISE_|HISTORY_TAIL_824/);
  const full = f.runtime.contexts.read(
    { ref: `message:${longMessage.id}`, offset: 35000 },
    task,
  );
  assert.match(full.content, /HISTORY_TAIL_824/);
  const attachmentMessage = f.runtime.contexts.search(
    { query: "VISIBLE_PREFERENCE_713", scope: "conversation" },
    task,
  );
  assert.match(
    f.runtime.contexts.read({ ref: attachmentMessage.entries[0].ref }, task)
      .content,
    /原始证据.pdf/,
  );
});
