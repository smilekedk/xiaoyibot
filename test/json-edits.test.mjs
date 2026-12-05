import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { editJson } from "../server/text-edits.mjs";
import { controlFixture } from "./control-fixture.mjs";
import { coordinatorUpdate } from "../server/work-instructions.mjs";

test("JSON field edits handle decoded quotes/newlines and repeated cross-language text atomically", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const draft = {
    en: { body: '## Intro\n\nHe said "stay".\n\nShared.' },
    "zh-cn": { body: "Shared." },
    ja: { body: "Shared." },
    category: "old",
    sources: ["title | https://example.com"],
  };
  const written = await f.exec(root, "file_write", {
    path: "article.json",
    content: JSON.stringify(draft, null, 2),
    expectedHash: "",
  });
  const modified = await f.exec(root, "file_write", {
    path: "article.json",
    expectedHash: written.sha256,
    jsonEdits: [
      {
        pointer: "/en/body",
        edits: [
          {
            oldText: 'He said "stay".\n\nShared.',
            newText: 'He said "go".\n\nOnly here.',
          },
        ],
      },
      { pointer: "/category", value: "poetry" },
      { pointer: "/sources/0", value: "source | https://example.com/revised" },
    ],
  });
  assert.ok(modified.sha256 && modified.sha256 !== written.sha256);
  assert.deepEqual(modified.changedPointers, [
    "/en/body",
    "/category",
    "/sources/0",
  ]);
  assert.equal(modified.json.valid, true);
  const file = path.join(f.runtime.workspace, "article.json"),
    bytes = await fs.readFile(file, "utf8"),
    value = JSON.parse(bytes);
  assert.equal(value.en.body, '## Intro\n\nHe said "go".\n\nOnly here.');
  assert.deepEqual(value["zh-cn"], draft["zh-cn"]);
  assert.deepEqual(value.ja, draft.ja);
  const fail = await f.exec(root, "file_write", {
    path: "article.json",
    expectedHash: modified.sha256,
    jsonEdits: [
      { pointer: "/category", value: "changed" },
      { pointer: "/zh/title", value: "invalid" },
    ],
  });
  assert.match(fail.error, /没有字段/);
  assert.equal(await fs.readFile(file, "utf8"), bytes);
  const stale = await f.exec(root, "file_write", {
    path: "article.json",
    expectedHash: written.sha256,
    jsonEdits: [{ pointer: "/category", value: "stale" }],
  });
  assert.match(stale.error, /文件已变化/);
  assert.equal(await fs.readFile(file, "utf8"), bytes);
  const ambiguous = await f.exec(root, "file_write", {
    path: "article.json",
    expectedHash: modified.sha256,
    content: "{}",
    jsonEdits: [{ pointer: "/category", value: "x" }],
  });
  assert.match(ambiguous.error, /只能提供一个/);
  f.runtime.saveBot({ id: f.bot.id, accessMode: "read_only" });
  const denied = await f.exec(root, "file_write", {
    path: "article.json",
    expectedHash: modified.sha256,
    jsonEdits: [{ pointer: "/category", value: "x" }],
  });
  assert.match(denied.error, /只读/);
  assert.equal(await fs.readFile(file, "utf8"), bytes);
});

test("JSON pointers preserve non-target values and never traverse inherited prototypes or append arrays", () => {
  const original =
    '\uFEFF{\r\n  "a/b": {"~key":"same"},\r\n  "list": ["same"],\r\n  "__proto__": {"safe":true}\r\n}\r\n';
  const out = editJson(original, [
    { pointer: "/a~1b/~0key", value: 'quote "\ntext' },
    { pointer: "/__proto__/safe", value: false },
  ]);
  assert.ok(out.startsWith("\uFEFF") && out.endsWith("\r\n"));
  assert.deepEqual(JSON.parse(out.slice(1)).list, ["same"]);
  assert.equal(Object.prototype.safe, undefined);
  for (const pointer of [
    "/constructor/prototype/polluted",
    "/list/1",
    "/bad~2escape",
    "en/body",
    "",
  ])
    assert.throws(() => editJson(original, [{ pointer, value: "x" }]));
  assert.throws(
    () =>
      editJson(original, [
        { pointer: "/list", edits: [{ oldText: "same", newText: "x" }] },
      ]),
    /不是文字/,
  );
  assert.throws(
    () => editJson(original, [{ pointer: "/list", value: [], edits: [] }]),
    /只能提供一个/,
  );
  for (const number of ["9007199254740993", "1e400"])
    assert.throws(
      () =>
        editJson(`{"untouched":${number},"title":"old"}`, [
          { pointer: "/title", value: "new" },
        ]),
      /无法精确保留/,
    );
});

test("missing manuscript metadata is added in one versioned atomic batch without rereading or changing bodies", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const draft = {
    en: { body: 'Body "with quotes"\nunchanged' },
    "zh-cn": { body: "正文" },
    ja: { body: "本文" },
    list: [],
  };
  const created = await f.exec(root, "file_write", {
    path: "metadata.json",
    expectedHash: "",
    content: JSON.stringify(draft, null, 2),
  });
  const edits = [
    { pointer: "/kind", create: true, value: "history" },
    { pointer: "/en/excerpt", create: true, value: "Summary" },
    { pointer: "/zh-cn/excerpt", create: true, value: "摘要" },
    { pointer: "/ja/excerpt", create: true, value: "概要" },
  ];
  const result = await f.exec(root, "file_write", {
    path: "metadata.json",
    expectedHash: created.sha256,
    jsonEdits: edits,
  });
  assert.ok(result.sha256 && result.sha256 !== created.sha256);
  assert.deepEqual(
    result.changedPointers,
    edits.map((e) => e.pointer),
  );
  const file = path.join(f.runtime.workspace, "metadata.json");
  const bytes = await fs.readFile(file, "utf8"),
    saved = JSON.parse(bytes);
  assert.equal(saved.en.body, draft.en.body);
  assert.equal(saved["zh-cn"].body, draft["zh-cn"].body);
  assert.equal(saved.ja.body, draft.ja.body);
  assert.equal(saved["zh-cn"].excerpt, "摘要");
  assert.equal(saved.kind, "history");
  for (const changes of [
    [
      { pointer: "/extra", create: true, value: "new" },
      { pointer: "/en/excerpt", create: true, value: "overwrite" },
    ],
    [{ pointer: "/missing/excerpt", create: true, value: "wrong parent" }],
    [{ pointer: "/list/0", create: true, value: "array append" }],
    [
      {
        pointer: "/ja/excerpt",
        create: true,
        edits: [{ oldText: "概要", newText: "new" }],
      },
    ],
    [{ pointer: "/kind/subfield", create: true, value: "scalar parent" }],
  ]) {
    const rejected = await f.exec(root, "file_write", {
      path: "metadata.json",
      expectedHash: result.sha256,
      jsonEdits: changes,
    });
    assert.ok(rejected.error);
    assert.equal(await fs.readFile(file, "utf8"), bytes);
  }
  const stale = await f.exec(root, "file_write", {
    path: "metadata.json",
    expectedHash: created.sha256,
    jsonEdits: [{ pointer: "/late", create: true, value: "stale" }],
  });
  assert.match(stale.error, /文件已变化/);
  f.runtime.saveBot({ id: f.bot.id, accessMode: "read_only" });
  const denied = await f.exec(root, "file_write", {
    path: "metadata.json",
    expectedHash: result.sha256,
    jsonEdits: [{ pointer: "/late", create: true, value: "denied" }],
  });
  assert.match(denied.error, /只读/);
  assert.equal(await fs.readFile(file, "utf8"), bytes);
  const special = JSON.parse(
    editJson("{}", [
      { pointer: "/__proto__", create: true, value: { safe: true } },
      { pointer: "/a~1b", create: true, value: 1 },
    ]),
  );
  assert.ok(Object.hasOwn(special, "__proto__"));
  assert.equal(Object.prototype.safe, undefined);
  assert.equal(special["a/b"], 1);
  assert.throws(
    () =>
      editJson("{}", [
        {
          pointer: "/constructor/prototype/polluted",
          create: true,
          value: true,
        },
      ]),
    /没有字段/,
  );
});

test("a direct coordinator correction survives context compaction without granting authority to peers or other tasks", async (t) => {
  const f = controlFixture(t),
    parent = f.root();
  const receiver = f.runtime.saveBot({
    name: "作者",
    role: "作者",
    instructions: "写作",
  });
  const delegated = await f.exec(parent, "delegate_task", {
    botId: receiver.id,
    task: "原先要求：不要使用 ##。",
  });
  const child = f.store.get("tasks", delegated.taskId);
  const sent = await f.exec(parent, "send_task_message", {
    taskId: child.id,
    content: "我先前的格式要求有误；网站正文需要 ## 分节，请按此更正。",
  });
  const updated = f.runtime.team.consume(f.store.get("tasks", child.id));
  assert.equal(updated.parentUpdateId, sent.messageId);
  assert.match(coordinatorUpdate(f.runtime, updated), /网站正文需要 ##/);
  assert.match(coordinatorUpdate(f.runtime, updated), /不得扩大用户授权/);
  // Protocol removal emulates a later compaction: the durable correction is
  // still available, while a forged cross-task pointer cannot inject it.
  f.store.patch("tasks", child.id, { protocol: [] });
  assert.match(
    coordinatorUpdate(f.runtime, f.store.get("tasks", child.id)),
    /格式要求有误/,
  );
  assert.doesNotMatch(
    coordinatorUpdate(f.runtime, { ...updated, rootId: "unrelated" }),
    /格式要求有误/,
  );
  assert.doesNotMatch(
    coordinatorUpdate(f.runtime, { ...updated, parentId: "peer" }),
    /格式要求有误/,
  );
});
