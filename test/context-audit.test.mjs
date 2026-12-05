import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { runProcess } from "../server/tools.mjs";
import { skillReviewHash } from "../server/skills.mjs";

function fixture(t) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/context-audit-"));
  const store = new Store(directory);
  const runtime = new Runtime(store, new Vault(directory), {
    workspace: path.join(directory, "workspace"),
    autostart: false,
    browserHeadless: true,
  });
  const bot = store.all("bots")[0];
  const task = runtime.enqueue({ botId: bot.id, goal: "检查长内容是否完整" });
  let index = 0;
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  return {
    runtime,
    store,
    bot,
    task,
    execute: async (name, args) =>
      JSON.parse(
        await runtime.executeCall(
          task,
          runtime.getBot(bot.id),
          {
            id: `audit-${index++}`,
            function: { name, arguments: JSON.stringify(args) },
          },
          new AbortController().signal,
        ),
      ),
  };
}
async function server(t, handler) {
  const s = http.createServer(handler);
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => s.close(resolve)));
  return `http://127.0.0.1:${s.address().port}`;
}

test("provider length cutoff is never completed or executed, including a syntactically valid partial tool batch; resume uses a fresh complete response", async (t) => {
  const f = fixture(t);
  let phase = 0;
  const url = await server(t, async (req, res) => {
    for await (const chunk of req) {
    }
    const tool = {
      id: "write",
      type: "function",
      function: {
        name: "file_write",
        arguments: JSON.stringify({
          path: "cutoff.txt",
          content: "完整交付",
          expectedHash: "",
        }),
      },
    };
    const choice =
      phase++ === 0
        ? {
            finish_reason: "length",
            message: { content: "只写到一半……", tool_calls: [tool] },
          }
        : phase === 2
          ? {
              finish_reason: "tool_calls",
              message: { content: null, tool_calls: [tool] },
            }
          : { finish_reason: "stop", message: { content: "完整交付已写入" } };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [choice],
        usage: { prompt_tokens: 80, completion_tokens: 4096 },
      }),
    );
  });
  f.runtime.saveBot({
    id: f.bot.id,
    baseUrl: url,
    provider: "custom",
    model: "cutoff-fixture",
    autoContinue: false,
  });
  await f.runtime.run(f.task.id, new AbortController().signal);
  const paused = f.store.get("tasks", f.task.id);
  assert.equal(
    paused.status,
    "paused",
    "a provider cutoff must not be accepted as a completed response",
  );
  assert.match(paused.error, /输出.*上限/);
  assert.equal(existsSync(path.join(f.runtime.workspace, "cutoff.txt")), false);
  assert.equal(f.store.calls(f.task.id).length, 0);
  assert.equal(paused.partialResponse.reason, "length");
  assert.match(
    f.runtime.contexts.read({ ref: paused.partialResponse.ref }, f.task)
      .content,
    /只写到一半/,
  );
  f.runtime.control(f.task.id, "resume");
  await f.runtime.run(f.task.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", f.task.id).status, "completed");
  assert.equal(
    f.store.calls(f.task.id).filter((c) => c.name === "file_write").length,
    1,
  );
});

test("plain text and file listings expose explicit continuations through the end", async (t) => {
  const f = fixture(t);
  writeFileSync(
    path.join(f.runtime.workspace, "long.txt"),
    "x".repeat(25000) + "TEXT_TAIL_71",
  );
  const first = await f.execute("file_read", {
    path: "long.txt",
    limit: 10000,
  });
  assert.equal(first.nextOffset, 10000);
  assert.equal(first.hasMore, true);
  const last = await f.execute("file_read", {
    path: "long.txt",
    offset: 20000,
  });
  assert.equal(last.nextOffset, null);
  assert.match(last.content, /TEXT_TAIL_71/);
  for (let n = 0; n < 321; n++)
    writeFileSync(
      path.join(f.runtime.workspace, `${String(n).padStart(3, "0")}.txt`),
      "",
    );
  const names = [];
  let offset = 0;
  do {
    const page = await f.execute("file_list", { path: ".", offset, limit: 60 });
    assert.equal(page.total, 322);
    names.push(...page.entries.map((entry) => entry.name));
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(new Set(names).size, 322);
});

test("empty reasoning cutoffs and provider interruptions pause with usage and partial records", async (t) => {
  const f = fixture(t);
  let reason = "length";
  const url = await server(t, async (request, response) => {
    for await (const chunk of request) {
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: reason,
            message: { content: null, reasoning_content: "未完成的思考" },
          },
        ],
        usage: { prompt_tokens: 19, completion_tokens: 4096 },
      }),
    );
  });
  f.runtime.saveBot({
    id: f.bot.id,
    baseUrl: url,
    provider: "custom",
    model: "interrupted-fixture",
    autoContinue: false,
  });
  for (reason of [
    "length",
    "content_filter",
    "insufficient_system_resource",
    "aborted",
  ]) {
    const task = f.runtime.enqueue({
      botId: f.bot.id,
      goal: "不得把中断当完成",
    });
    await f.runtime.run(task.id, new AbortController().signal);
    const paused = f.store.get("tasks", task.id);
    assert.equal(paused.status, "paused");
    assert.equal(paused.partialResponse.reason, reason);
    assert.equal(paused.usage.output, 4096);
    assert.equal(paused.result, undefined);
    assert.ok(
      paused.protocol.every(
        (message) => !message.tool_calls && !message._finishReason,
      ),
    );
  }
});

test("memory and skill catalogs indicate omitted content and paginate all authorized records", async (t) => {
  const f = fixture(t);
  for (let n = 0; n < 65; n++)
    for (const kind of ["memories", "skills"]) {
      const item = {
        id: `${kind}_${n}`,
        scopeVersion: 1,
        status: "confirmed",
        category: kind === "skills" ? "procedure" : "preference",
        title: `偏好 ${n}`,
        name: `技能 ${n}`,
        description: "完整说明",
        content: "正文".repeat(10000) + `END_${n}`,
        scope: `bot:${f.bot.id}`,
      };
      if (kind === "skills")
        Object.assign(item, { skillPolicyVersion: 1, skillKind: "general" });
      if (kind === "skills") item.generalReviewHash = skillReviewHash(item);
      f.store.put(kind, item);
    }
  f.store.put("memories", {
    id: "private-memory",
    title: "不属于当前 Bot",
    content: "PRIVATE",
    scope: "bot:other",
  });
  const prompt = f.runtime.prompt(f.bot, f.task);
  assert.match(prompt, /memory_search/);
  assert.match(prompt, /skill_search/);
  for (const [tool, field] of [
    ["memory_search", "memories"],
    ["skill_search", "skills"],
  ]) {
    const ids = [];
    let offset = 0;
    do {
      const page = await f.execute(tool, { query: "", offset });
      assert.equal(page.total, 65);
      ids.push(...page.items.map((entry) => entry.id));
      offset = page.nextOffset;
    } while (offset !== null);
    assert.equal(new Set(ids).size, 65);
    const full = await f.execute(
      field === "memories" ? "memory_read" : "skill_read",
      { id: `${field}_0` },
    );
    assert.match(full.content, /END_0/);
  }
  assert.match(
    (await f.execute("memory_read", { id: "private-memory" })).error,
    /不可访问/,
  );
});

test("public web reads retain the full source and browser pages expose text and control continuations", async (t) => {
  const f = fixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const url = await server(t, (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      `<html><body><p>${"长网页文字".repeat(7000)}WEB_TAIL_83</p>${Array.from({ length: 141 }, (_, n) => `<button id="b${n}">按钮 ${n}</button>`).join("")}</body></html>`,
    );
  });
  const web = await f.execute("web_read", { url });
  assert.equal(web.truncated, true);
  let source = web.text,
    offset = web.nextOffset;
  while (offset !== null) {
    const page = await f.execute("history_read", {
      ref: web.fullTextRef,
      offset,
    });
    source += page.content;
    offset = page.nextOffset;
  }
  assert.match(source, /WEB_TAIL_83/);
  const opened = await f.execute("browser_open", { url });
  assert.equal(opened.nextOffset, 18000);
  const rest = await f.execute("browser_read", {
    pageId: opened.pageId,
    offset: opened.nextOffset,
    elementOffset: 120,
  });
  assert.match(rest.text, /WEB_TAIL_83/);
  assert.equal(rest.elements.length, 21);
  assert.equal(rest.elementCount, 141);
  assert.equal(rest.nextElementOffset, null);
});

test("conversation recall exposes the source task so earlier execution evidence remains discoverable", async (t) => {
  const f = fixture(t);
  f.runtime.contexts.append(f.task.id, [
    { role: "tool", tool_call_id: "old", content: "OLD_TASK_EVIDENCE_48" },
  ]);
  f.store.patch("tasks", f.task.id, { status: "completed" });
  const later = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "接着处理",
    contextTaskId: f.task.id,
  });
  const result = f.runtime.contexts.search(
    { scope: "conversation", query: "检查长内容" },
    later,
  );
  assert.equal(result.entries[0].taskId, f.task.id);
  const evidence = f.runtime.contexts.search(
    {
      scope: "task",
      query: "OLD_TASK_EVIDENCE_48",
      taskId: result.entries[0].taskId,
    },
    later,
  );
  assert.equal(evidence.total, 1);
});

test("historical assistant text retains its original tool arguments for later verification", async (t) => {
  const f = fixture(t);
  const saved = f.runtime.contexts.append(f.task.id, [
    {
      role: "assistant",
      content: "我会写文件",
      tool_calls: [
        {
          id: "old-call",
          type: "function",
          function: {
            name: "file_write",
            arguments: JSON.stringify({
              path: "reports/ORIGINAL_PATH_22.md",
              content: "原始数据",
            }),
          },
        },
      ],
    },
  ]);
  const ref = `context:${saved.protocol[0]._contextId}`;
  const read = f.runtime.contexts.read({ ref }, f.task);
  const original = JSON.parse(read.content);
  assert.equal(original.content, "我会写文件");
  assert.equal(
    JSON.parse(original.tool_calls[0].function.arguments).path,
    "reports/ORIGINAL_PATH_22.md",
  );
});

test("terminal output explicitly marks retained tails and decodes UTF-8 across chunk boundaries", async () => {
  const output = await runProcess(process.execPath, [
    "-e",
    "process.stdout.write('x'.repeat(35000)+'末尾');process.stderr.write('y'.repeat(12000)+'结束')",
  ]);
  assert.equal(output.stdoutCharacters, 35002);
  assert.equal(output.stderrCharacters, 12002);
  assert.equal(output.stdoutTruncated, true);
  assert.equal(output.stderrTruncated, true);
  assert.ok(output.stdout.endsWith("末尾"));
  assert.match(output.note, /不是完整日志/);
});
