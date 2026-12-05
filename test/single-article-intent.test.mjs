import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import {
  privateArticleTask,
  singleArticleGoal,
} from "../server/work-instructions.mjs";
import { automaticEditorialTask } from "../server/editorial-handoff.mjs";

test("numeric, spaced and full-width single-article instructions activate the same handoff", () => {
  for (const count of ["一篇", "1篇", "1 篇", "１　篇", "单篇"]) {
    const task = {
      id: "root",
      rootId: "root",
      botId: "main",
      source: "chat",
      conversationId: "bot:main",
      knowledgeContext: { siteOrigin: "https://example.test" },
      goal: `自主派活，正式发布 ${count}新文章，由独立审核 Bot 审核最后稿件。`,
    };
    assert.equal(singleArticleGoal(task.goal), true, count);
    assert.equal(privateArticleTask(task), true, count);
    assert.equal(automaticEditorialTask(task), true, count);
    assert.equal(
      privateArticleTask({ ...task, conversationId: "group:other" }),
      false,
    );
    assert.equal(privateArticleTask({ ...task, parentId: "parent" }), false);
  }
  for (const goal of [
    "publish one new article",
    "publish a single approved manuscript",
  ])
    assert.equal(singleArticleGoal(goal), true);
  for (const goal of [
    "发布11篇文章",
    "发布 21 篇文章",
    "发布１１篇文章",
    "发布十一篇文章",
    "发布二十一篇文章",
    "发布1.1篇文章",
    "管理网站",
    "publish eleven articles",
  ])
    assert.equal(singleArticleGoal(goal), false, goal);
});

test("seven-language assigned files can be committed during delivery protection without overwrites or extra reads", async (t) => {
  const names = ["en", "zh", "zh-hant", "ja", "fr", "de", "es"].map(
    (lang) => `issue/${lang}.json`,
  );
  let turns = 0;
  const f = controlFixture(t, {
    complete: async (_bot, _messages, schemas) => {
      turns++;
      if (turns === 1) {
        assert.deepEqual(
          schemas.map((s) => s.function.name),
          ["text_stats", "file_write"],
        );
        return {
          role: "assistant",
          content: null,
          tool_calls: names.map((name, i) => ({
            id: `draft${i}`,
            type: "function",
            function: {
              name: "file_write",
              arguments: JSON.stringify({
                path: name,
                expectedHash: "",
                content: JSON.stringify({
                  title: name,
                  body: "Verified source material for this language.",
                }),
              }),
            },
          })),
        };
      }
      assert.equal(turns, 2);
      return {
        role: "assistant",
        content: "已完成约定的七份文件，交给独立审核；尚未发布。",
      };
    },
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal: "发布 1 篇七语新文章",
  });
  const writer = f.runtime.saveBot({ name: "作者", role: "稿件作者" });
  const task = f.runtime.enqueue({
    botId: writer.id,
    parentId: root.id,
    source: "delegation",
    goal: `交付文件，必须实际落盘：\n${names.join("\n")}\n用 file_write 新建以上文件。`,
  });
  assert.deepEqual(f.runtime.deliveries.draftTargets(task), names);
  f.store.patch("tasks", task.id, { deliveryFlow: { queries: 24 } });
  await f.runtime.run(task.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  assert.equal(turns, 2);
  const calls = f.store.calls(task.id);
  assert.equal(calls.filter((c) => c.name === "file_write").length, 7);
  assert.equal(
    calls.filter((c) => /read|terminal|http/.test(c.name)).length,
    0,
  );
  assert.equal(f.runtime.taskDeliveries(task.id).artifacts.length, 7);
  const overwritten = {
    role: "assistant",
    tool_calls: [
      {
        id: "overwrite",
        type: "function",
        function: {
          name: "file_write",
          arguments: JSON.stringify({
            path: names[0],
            expectedHash: "old",
            content: "changed",
          }),
        },
      },
    ],
  };
  assert.equal(
    f.runtime.deliveries.allowedDraftBatch(task, overwritten, names),
    false,
  );
});
