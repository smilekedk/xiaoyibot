import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import {
  executionReceipts,
  retainedMeasuredDrafts,
} from "../server/context-receipts.mjs";
import { requestCharacters } from "../server/context.mjs";

function append(f, task, id, name, args, result) {
  return f.runtime.contexts.append(task.id, [
    {
      role: "assistant",
      reasoning_content: "older analysis ".repeat(400),
      tool_calls: [
        {
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: id,
      _toolName: name,
      content: JSON.stringify(result),
    },
  ]);
}

test("a text reference reads actual measured prose, supports receipt mode and survives restart without leaking across roots", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    other = f.root();
  const text = 'Draft "quoted" \\ 𠀀\n'.repeat(100) + "MEASURED_END_62";
  const stats = await f.exec(root, "text_stats", { text });
  assert.ok(stats.textRef);
  const read = await f.exec(root, "history_read", {
    ref: stats.textRef,
    limit: 600,
  });
  assert.equal(read.content, text.slice(0, 600));
  assert.equal(read.totalChars, text.length);
  assert.equal(read.nextOffset, 600);
  const tail = await f.exec(root, "history_read", {
    ref: stats.textRef,
    offset: 600,
  });
  assert.equal(read.content + tail.content, text);
  const receipt = await f.exec(root, "history_read", {
    ref: stats.textRef,
    view: "receipt",
  });
  assert.deepEqual(JSON.parse(receipt.content), stats);
  const matches = await f.exec(root, "history_read", {
    ref: stats.textRef,
    findAll: ["MEASURED_END_62"],
  });
  assert.equal(
    matches.results[0].matches[0].offset,
    text.indexOf("MEASURED_END_62"),
  );
  assert.match(
    (await f.exec(other, "history_read", { ref: stats.textRef })).error,
    /无权/,
  );
  await f.restart();
  assert.equal(
    (await f.exec(root, "history_read", { ref: stats.textRef })).content,
    text,
  );
  const saved = f.store.call(stats.textRef.slice(5));
  f.store.saveCall({ ...saved, args: { text: "changed input" } });
  assert.match(
    (await f.exec(root, "history_read", { ref: stats.textRef })).error,
    /校验失败/,
  );
});

test("three measured language drafts remain exact through projection and budget compaction until committed", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const texts = [
    "EN_START_62 " + "English prose ".repeat(200) + " EN_END_62",
    "ZH_START_62 " + "中文原稿段落".repeat(300) + " ZH_END_62",
    "JA_START_62 " + "日本語の本文".repeat(300) + " JA_END_62",
  ];
  const refs = [];
  for (const [i, text] of texts.entries()) {
    const args = { text };
    const stats = await f.exec(root, "text_stats", args);
    refs.push(stats.textRef);
    append(f, root, `stats-${i}`, "text_stats", args, stats);
  }
  append(f, root, "tail", "file_list", {}, { exists: true });
  let task = f.store.get("tasks", root.id);
  const original = JSON.stringify(task.protocol);
  assert.equal(retainedMeasuredDrafts(task.protocol).size, 3);
  for (const mode of ["coordinator", "editor", "generic"]) {
    const wire = executionReceipts(
      task.protocol,
      1,
      undefined,
      mode === "coordinator",
      mode === "editor",
    )
      .map((m) => m.content || "")
      .join("\n");
    for (const text of texts) assert.ok(wire.includes(text));
  }
  assert.equal(JSON.stringify(task.protocol), original);
  for (let i = 0; i < 14; i++)
    f.runtime.contexts.append(root.id, [
      { role: "assistant", content: "discardable " + i + "x".repeat(6000) },
    ]);
  const prepared = f.runtime.contexts.prepare(
    f.store.get("tasks", root.id),
    { ...f.bot, contextBudget: 30000, contextMode: "custom" },
    "Use the measured drafts",
    [],
  );
  for (const text of texts) assert.ok(JSON.stringify(prepared).includes(text));
  assert.ok(requestCharacters(prepared, []) <= 30000);
  assert.ok(f.store.get("tasks", root.id).contextState.compactions > 0);
  const args = {
    path: "three.json",
    expectedHash: "",
    content: '{"en":"","zh":"","ja":""}',
    draftFields: refs.map((textRef, i) => ({
      textRef,
      pointer: ["/en", "/zh", "/ja"][i],
    })),
  };
  append(f, root, "failed-write", "file_write", args, {
    error: "write rejected",
  });
  assert.equal(
    retainedMeasuredDrafts(f.store.get("tasks", root.id).protocol).size,
    3,
  );
  const written = await f.exec(root, "file_write", args);
  assert.ok(written.sha256, JSON.stringify(written));
  append(f, root, "committed-write", "file_write", args, written);
  assert.equal(
    retainedMeasuredDrafts(f.store.get("tasks", root.id).protocol).size,
    0,
  );
  const file = await f.exec(root, "file_read", { path: "three.json" });
  assert.deepEqual(Object.values(JSON.parse(file.content)), texts);
});

test("retained measured drafts are bounded, deduplicated and hash-checked", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  for (let i = 0; i < 5; i++) {
    const text = `DRAFT_${i} ` + "body ".repeat(120),
      args = { text };
    const result = await f.exec(root, "text_stats", args);
    append(f, root, `measure-${i}`, "text_stats", args, result);
  }
  let kept = [
    ...retainedMeasuredDrafts(f.store.get("tasks", root.id).protocol).values(),
  ];
  assert.deepEqual(
    kept.map((text) => text.slice(0, 7)),
    ["DRAFT_2", "DRAFT_3", "DRAFT_4"],
  );
  const text = kept[2],
    result = await f.exec(root, "text_stats", { text });
  append(f, root, "same-draft", "text_stats", { text }, result);
  kept = [
    ...retainedMeasuredDrafts(f.store.get("tasks", root.id).protocol).values(),
  ];
  assert.equal(kept.length, 3);
  assert.equal(kept.filter((value) => value === text).length, 1);
  append(
    f,
    root,
    "bad-hash",
    "text_stats",
    { text: "unverified ".repeat(100) },
    { ...result, textRef: "call:bad", sha256: "0".repeat(64) },
  );
  assert.deepEqual(
    [
      ...retainedMeasuredDrafts(
        f.store.get("tasks", root.id).protocol,
      ).values(),
    ],
    kept,
  );
});
