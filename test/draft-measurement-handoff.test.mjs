import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { MAX_DRAFT_MEASUREMENTS } from "../server/work-delivery.mjs";
import {
  executionReceipts,
  retainedFileResults,
} from "../server/context-receipts.mjs";
import { textStatistics } from "../server/text-statistics.mjs";

const call = (name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: "operation",
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});

test("an author can measure a draft after research is stopped and commit its exact text once", async (t) => {
  let turns = 0;
  const prose =
    "## First\n" + "Verified writing. ".repeat(80) + "\n## Last\nDone.";
  const f = controlFixture(t, {
    complete: async (_bot, messages, schemas) => {
      turns++;
      const names = schemas.map((s) => s.function.name);
      if (turns <= 3) assert.deepEqual(names, ["text_stats", "file_write"]);
      if (turns === 1)
        return call("web_read", { url: "https://example.test/again" });
      if (turns === 2) return call("text_stats", { text: prose });
      if (turns === 3) {
        const state = f.store.get("tasks", work.id);
        assert.equal(state.deliveryReview.attempts, 0);
        assert.equal(state.deliveryReview.draftMeasures, 1);
        assert.equal(state.deliveryReview.draftCalls, 0);
        const measured = JSON.parse(
          messages.findLast((m) => m.role === "tool").content,
        );
        assert.equal(measured.markdownHeadings, 2);
        return call("file_write", {
          path: "draft/article.json",
          expectedHash: "",
          content: '{"en":{"body":""}}',
          draftFields: [{ pointer: "/en/body", textRef: measured.textRef }],
        });
      }
      return call("submit_work", {
        content: "稿件已写入 draft/article.json，交给主 Bot 审核。",
        finishTask: true,
      });
    },
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "自主选题并发布一篇新文章",
    siteOrigin: "https://example.test",
  });
  const author = f.runtime.saveBot({ name: "作者" });
  const work = f.runtime.enqueue({
    botId: author.id,
    parentId: root.id,
    source: "delegation",
    goal: "用 file_write 新建 draft/article.json 并交付。",
  });
  f.store.patch("tasks", work.id, { deliveryFlow: { queries: 12 } });
  await f.runtime.run(work.id, new AbortController().signal);
  assert.equal(turns, 4);
  assert.equal(f.store.get("tasks", work.id).status, "completed");
  const calls = f.store.calls(work.id);
  assert.equal(calls.filter((c) => c.name === "web_read").length, 0);
  assert.equal(calls.filter((c) => c.name === "text_stats").length, 1);
  assert.equal(calls.filter((c) => c.name === "file_write").length, 1);
  const read = await f.exec(work, "file_read", {
    path: "draft/article.json",
    jsonPointer: "/en/body",
  });
  assert.equal(read.content, prose);
});

test("draft measurement has a finite budget and cannot enable queries, overwrites or partial mixed batches", (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "发布一篇新文章",
    siteOrigin: "https://example.test",
  });
  const work = f.runtime.enqueue({
    botId: f.runtime.saveBot({ name: "预算测试作者" }).id,
    parentId: root.id,
    source: "delegation",
    goal: "用 file_write 新建 draft/article.json",
  });
  const delivery = f.runtime.deliveries;
  const targets = delivery.draftTargets(work);
  const measured = call("text_stats", { text: "draft" });
  assert.equal(
    delivery.allowedDraftBatch(
      {
        ...work,
        deliveryReview: { draftMeasures: MAX_DRAFT_MEASUREMENTS - 1 },
      },
      measured,
      targets,
    ),
    true,
  );
  assert.equal(
    delivery.allowedDraftBatch(
      { ...work, deliveryReview: { draftMeasures: MAX_DRAFT_MEASUREMENTS } },
      measured,
      targets,
    ),
    false,
  );
  const mixed = structuredClone(measured);
  mixed.tool_calls.push(
    ...call("web_read", { url: "https://example.test" }).tool_calls,
  );
  assert.equal(delivery.allowedDraftBatch(work, mixed, targets), false);
  mixed.tool_calls[1] = call("file_write", {
    path: "draft/article.json",
    expectedHash: "old-hash",
    content: "replace",
  }).tool_calls[0];
  assert.equal(delivery.allowedDraftBatch(work, mixed, targets), false);
  const create = call("file_write", {
    path: "draft/article.json",
    expectedHash: "",
    content: "new",
  });
  assert.equal(
    delivery.allowedDraftBatch(
      { ...work, deliveryReview: { draftCalls: 2 } },
      create,
      targets,
    ),
    false,
  );
  assert.equal(delivery.allowedDraftBatch(work, measured, []), false);
});

test("a measured draft can correct a later mixed batch and keeps the declared subdirectory", async (t) => {
  let turns = 0,
    measured;
  const prose = "Verified source text. ".repeat(60);
  const f = controlFixture(t, {
    complete: async (_bot, messages) => {
      turns++;
      if (turns === 1) return call("history_read", { ref: "context:missing" });
      if (turns === 2) return call("text_stats", { text: prose });
      if (turns === 3)
        measured = JSON.parse(
          messages.findLast((m) => m.role === "tool").content,
        );
      if (turns === 3 || turns === 4) {
        const response = call("file_write", {
          path: "draft/article.json",
          expectedHash: "",
          content: '{"en":{"body":""}}',
          draftFields: [{ pointer: "/en/body", textRef: measured.textRef }],
        });
        if (turns === 3)
          response.tool_calls.push({
            ...call("spawn_image_agent", { prompt: "premature image" })
              .tool_calls[0],
            id: "image",
          });
        else {
          assert.equal(
            f.store.get("tasks", work.id).deliveryReview.attempts,
            1,
          );
          assert.equal(
            f.store.all("artifacts").length,
            0,
            "invalid mixed batch never partially writes",
          );
        }
        return response;
      }
      return call("submit_work", {
        content:
          "稿件已落盘 draft/article.json，原文与计数版本一致，交回主 Bot 审核。",
        finishTask: true,
      });
    },
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "发布一篇新文章",
    siteOrigin: "https://example.test",
  });
  const work = f.runtime.enqueue({
    botId: f.runtime.saveBot({ name: "作者" }).id,
    parentId: root.id,
    source: "delegation",
    goal: `工作目录（本次专用）：${f.runtime.workspace}/draft/\n在该目录使用 file_write 保存 article.json。`,
  });
  f.store.patch("tasks", work.id, { deliveryFlow: { queries: 12 } });
  assert.deepEqual(f.runtime.deliveries.draftTargets(work), [
    "draft/article.json",
  ]);
  await f.runtime.run(work.id, new AbortController().signal);
  assert.equal(turns, 5);
  assert.equal(f.store.get("tasks", work.id).status, "completed");
  assert.equal(f.store.all("agents").length, 0);
  assert.equal(
    f.store.calls(work.id).filter((c) => c.name === "file_write").length,
    1,
  );
  assert.equal(
    (
      await f.exec(work, "file_read", {
        path: "draft/article.json",
        jsonPointer: "/en/body",
      })
    ).content,
    prose,
  );
});

test("a translated draft does not owe a new copy of its received source manuscript", async (t) => {
  const f = controlFixture(t),
    root = f.runtime.enqueue({
      botId: f.bot.id,
      goal: "发布一篇新文章",
      siteOrigin: "https://example.test",
    });
  const source = await f.exec(root, "file_write", {
    path: "draft/en-master.json",
    expectedHash: "",
    content: '{"en":{"body":"Source text"}}',
  });
  const artifact = f.store.get("artifacts", source.id);
  assert(artifact);
  const writer = f.runtime.saveBot({ name: "译者", role: "文章翻译" });
  const work = f.runtime.enqueue({
    botId: writer.id,
    parentId: root.id,
    source: "delegation",
    inputArtifacts: [artifact],
    goal: "依据 draft/en-master.json 翻译。使用 file_write 交付文件 draft/zh-master.json。",
  });
  assert.deepEqual(f.runtime.deliveries.draftTargets(work), [
    "draft/zh-master.json",
  ]);
  assert.deepEqual(f.runtime.deliveries.missingAssignedFiles(work), [
    "draft/zh-master.json",
  ]);
  const translated = await f.exec(work, "file_write", {
    path: "draft/zh-master.json",
    expectedHash: "",
    content: '{"zh":{"body":"译文"}}',
  });
  assert(translated.sha256, JSON.stringify(translated));
  assert.deepEqual(
    f.runtime.deliveries.missingAssignedFiles(f.store.get("tasks", work.id)),
    [],
  );
  assert.equal(
    (await f.exec(root, "file_read", { path: "draft/en-master.json" })).sha256,
    source.sha256,
  );
});

test("the current written JSON's body counts survive projection and newer versions invalidate them", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  const body = "## First\n" + "Words. ".repeat(100) + "\n## Last\nThe end.";
  assert.equal(textStatistics(body).markdownHeadings, 2);
  let first;
  const append = async (id, name, args) => {
    const result = await f.exec(task, name, args);
    f.runtime.contexts.append(task.id, [
      {
        ...call(name, args),
        reasoning_content: "analysis ".repeat(500),
        tool_calls: [{ ...call(name, args).tool_calls[0], id }],
      },
      {
        role: "tool",
        tool_call_id: id,
        _toolName: name,
        content: JSON.stringify(result),
      },
    ]);
    return result;
  };
  first = await append("first", "file_write", {
    path: "article.json",
    expectedHash: "",
    content: JSON.stringify({ en: { body } }),
  });
  await append("next", "file_list", { path: "." });
  let protocol = f.store.get("tasks", task.id).protocol;
  const written = protocol.find((m) => m.tool_call_id === "first");
  assert(retainedFileResults(protocol, f.runtime.workspace, true).has(written));
  const wire = JSON.stringify(
    executionReceipts(protocol, 1, f.runtime.workspace, false, true),
  );
  assert.match(wire, /markdownHeadings\\?":2/);
  assert.match(wire, new RegExp(first.sha256));
  assert(!wire.includes(body));
  await append("second", "file_write", {
    path: "article.json",
    expectedHash: first.sha256,
    jsonEdits: [{ pointer: "/en/body", value: "## One\nRevised." }],
  });
  protocol = f.store.get("tasks", task.id).protocol;
  const retained = retainedFileResults(protocol, f.runtime.workspace, true);
  assert(!retained.has(protocol.find((m) => m.tool_call_id === "first")));
  assert(retained.has(protocol.find((m) => m.tool_call_id === "second")));
  await f.restart();
  assert(
    retainedFileResults(
      f.store.get("tasks", task.id).protocol,
      f.runtime.workspace,
      true,
    ).size > 0,
  );
});

test("an in-range draft is ready for translation, but a newer out-of-range or failed measurement invalidates that advice", async (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal: "自主选题并发布一篇新文章，英文正文 600–800 词。",
  });
  const result = await f.exec(root, "spawn_agent", {
    name: "作者",
    role: "文章作者",
    task: "写入 article.json",
  });
  const task = () => f.store.get("tasks", result.taskId);
  const hint = () => f.runtime.deliveries.guidance(task(), false, "writer");
  await f.exec(task(), "text_stats", { text: "word ".repeat(780) });
  assert.match(hint(), /780 词/);
  assert.match(hint(), /满足最终用户 600–800/);
  await f.exec(task(), "text_stats", { text: "word ".repeat(810) });
  assert.doesNotMatch(hint(), /满足最终用户/);
  await f.exec(task(), "text_stats", { text: "word ".repeat(700) });
  assert.match(hint(), /700 词/);
  f.store.saveCall({
    id: "measurement-failed",
    taskId: task().id,
    name: "text_stats",
    status: "done",
    result: JSON.stringify({ error: "统计未完成" }),
  });
  assert.doesNotMatch(hint(), /满足最终用户/);
  await f.exec(task(), "text_stats", { text: "word ".repeat(750) });
  await f.exec(task(), "file_write", {
    path: "article.json",
    expectedHash: "",
    content: '{"en":{"body":"different version"}}',
  });
  assert.doesNotMatch(
    hint(),
    /满足最终用户/,
    "a committed file supersedes temporary text statistics",
  );
});
