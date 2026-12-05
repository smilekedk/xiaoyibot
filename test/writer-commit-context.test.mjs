import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { executionReceipts } from "../server/context-receipts.mjs";

test("writer commit returns the actual revised fields and preserves them across older-turn projection and restart", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const created = await f.exec(root, "spawn_agent", {
    name: "Writer",
    role: "文章写作",
    task: "写入 article.json",
  });
  const task = f.store.get("tasks", created.taskId);
  const body = "Original verified draft. ".repeat(70);
  const append = async (id, args) => {
    const result = await f.exec(task, "file_write", args);
    f.runtime.contexts.append(task.id, [
      {
        role: "assistant",
        tool_calls: [
          {
            id,
            function: { name: "file_write", arguments: JSON.stringify(args) },
          },
        ],
        reasoning_content: "large prior reasoning ".repeat(400),
      },
      {
        role: "tool",
        tool_call_id: id,
        _toolName: "file_write",
        content: JSON.stringify(result),
      },
    ]);
    return result;
  };
  const first = await append("original", {
    path: "article.json",
    expectedHash: "",
    content: JSON.stringify({
      en: { body },
      ja: { body: "訳文" },
      evidence: ["source"],
    }),
  });
  assert.equal(
    first.writtenFields.sections.find((s) => s.pointer === "/en/body").content,
    body,
  );
  const revised = "Corrected paragraph. ".repeat(60);
  const second = await append("revised", {
    path: "article.json",
    expectedHash: first.sha256,
    jsonEdits: [{ pointer: "/en/body", value: revised }],
  });
  assert.equal(
    second.writtenFields.sections.find((s) => s.pointer === "/en/body").content,
    revised,
  );
  await f.restart();
  const protocol = f.store.get("tasks", task.id).protocol;
  const wire = JSON.stringify(
    executionReceipts(protocol, 0, f.runtime.workspace, false, true),
  );
  assert(wire.includes(revised));
  assert(!wire.includes(body));
  assert(wire.includes(second.sha256));
  assert(
    JSON.stringify(protocol).includes(body),
    "durable original is retained",
  );
  const failed = await f.exec(task, "file_write", {
    path: "article.json",
    expectedHash: first.sha256,
    jsonEdits: [{ pointer: "/en/body", value: "must not commit" }],
  });
  assert(failed.error);
  assert(!failed.writtenFields);
});

test("large committed fields are bounded and carry exact continuation offsets; ordinary JSON writes do not expand", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const ordinary = await f.exec(root, "file_write", {
    path: "ordinary.json",
    expectedHash: "",
    content: '{"en":{"body":"plain"}}',
  });
  assert(!ordinary.writtenFields);
  const created = await f.exec(root, "spawn_agent", {
    name: "Author",
    role: "文章作者",
    task: "写入 article.json",
  });
  const task = f.store.get("tasks", created.taskId),
    body = "长文😀".repeat(20000);
  const written = await f.exec(task, "file_write", {
    path: "article.json",
    expectedHash: "",
    content: JSON.stringify({ en: { body }, ja: { body: "短文" } }),
  });
  assert(JSON.stringify(written).length < 16000);
  const field = written.writtenFields.sections.find(
    (s) => s.pointer === "/en/body",
  );
  assert(field.hasMore);
  assert.equal(field.nextOffset, field.content.length);
  assert.equal(field.totalCharacters, body.length);
  assert.equal(field.content, body.slice(0, field.nextOffset));
});
