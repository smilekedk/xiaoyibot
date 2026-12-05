import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import { controlFixture } from "./control-fixture.mjs";
import {
  executionReceipts,
  retainedFileResults,
} from "../server/context-receipts.mjs";
import {
  reviewFieldIndex,
  revisionFields,
} from "../server/content-reviews.mjs";
import { editorialRole } from "../server/work-instructions.mjs";

test("a writer can locate several facts on the first fetch; archived offsets, no-match and task isolation survive", async (t) => {
  const f = controlFixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const root = f.root(),
    other = f.root(),
    long = "abcd ".repeat(9000),
    full = long + "First Witness\nSecond Witness";
  let requests = 0;
  const site = http.createServer((req, res) => {
    requests++;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end(full);
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => site.close(resolve)));
  const url = "http://127.0.0.1:" + site.address().port + "/original.txt";
  const result = await f.exec(root, "web_read", {
    url,
    findAll: ["First Witness", "Second Witness", "not there"],
  });
  assert.equal(requests, 1);
  assert.equal(result.status, 200);
  assert.equal(result.results[0].matches[0].offset, long.length);
  assert.equal(result.results[1].matches[0].offset, long.length + 14);
  assert.equal(result.results[2].matches.length, 0);
  assert.ok(JSON.stringify(result).length < 1800);
  const local = await f.exec(root, "history_read", {
    ref: result.fullTextRef,
    findAll: ["First Witness"],
  });
  assert.deepEqual(local.results[0], result.results[0]);
  assert.match(
    (await f.exec(other, "history_read", { ref: result.fullTextRef })).error,
    /无权/,
  );
  assert.equal(requests, 1);
});

test("old editorial turns keep exact quotes, current draft and failures while retaining the latest native reasoning", () => {
  const group = (id, name, args, data) => [
    {
      role: "assistant",
      _contextId: id * 2,
      reasoning_content: "analysis ".repeat(800),
      tool_calls: [
        {
          id: String(id),
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    {
      role: "tool",
      _toolName: name,
      _contextId: id * 2 + 1,
      tool_call_id: String(id),
      content: JSON.stringify(data),
    },
  ];
  const archived = [
    ...group(
      1,
      "history_read",
      { ref: "context:1", findAll: ["needle"] },
      {
        ref: "context:1",
        results: [
          {
            find: "needle",
            matches: [{ offset: 1000, excerpt: "precise original quotation" }],
            nextOffset: null,
          },
        ],
      },
    ),
    ...group(
      2,
      "file_read",
      { path: "article.json" },
      {
        path: "article.json",
        sha256: "A",
        content: "required final full paragraph",
        nextOffset: null,
      },
    ),
    ...group(
      3,
      "web_read",
      { url: "https://test.invalid" },
      { error: "blocked for fact checking" },
    ),
    ...group(4, "file_list", { path: "." }, { exists: true }),
  ];
  const before = JSON.stringify(archived);
  const result = executionReceipts(archived, 1, undefined, false, true),
    wire = JSON.stringify(result);
  assert.match(wire, /precise original quotation/);
  assert.match(wire, /context:3/);
  assert.match(wire, /required final full paragraph/);
  assert.match(wire, /blocked for fact checking/);
  assert.deepEqual(result.slice(-2), archived.slice(-2));
  assert.equal(JSON.stringify(archived), before);
  assert.ok(wire.length < before.length * 0.65);
  assert.equal(
    editorialRole(
      {
        source: "temporary-agent",
        parentId: "root",
        agent: { role: "软件开发" },
      },
      {},
    ),
    undefined,
  );
});

test("revision scope is derived from signed file versions, includes removed fields and falls back for legacy requests", () => {
  const old = {
    slug: "story",
    en: { body: "unchanged", title: "wrong", removed: "before" },
    "a/b~": 1,
    sources: ["A"],
  };
  const next = {
    slug: "story",
    en: { body: "unchanged", title: "changed", added: "after" },
    "a/b~": 2,
    sources: ["B"],
  };
  const path = "article.json",
    before = { path, sha256: "v1" },
    after = { path, sha256: "v2" };
  const prior = {
    files: [before],
    fieldIndexes: [{ ...before, fields: reviewFieldIndex(old) }],
  };
  const now = [{ ...after, fields: reviewFieldIndex(next) }];
  assert.deepEqual(
    new Set(revisionFields([after], now, prior)[0].pointers),
    new Set(["/en/title", "/en/removed", "/en/added", "/a~1b~0", "/sources"]),
  );
  assert.equal(
    revisionFields([after], now, { files: [before] })[0].scope,
    "read-changed-file",
  );
  assert.equal(
    revisionFields([after], [], prior)[0].scope,
    "read-changed-file",
  );
  assert.equal(revisionFields([before], [], prior)[0].scope, "identical-bytes");
  assert.equal(
    revisionFields(
      [after],
      [{ ...after, fields: reviewFieldIndex(old) }],
      prior,
    )[0].scope,
    "bytes-changed-check-file",
  );
  assert.equal(
    reviewFieldIndex(
      Object.fromEntries(
        Array.from({ length: 97 }, (_, i) => ["field" + i, i]),
      ),
    ),
    undefined,
  );
});

test("an author's bounded fallback never suggests a reference manuscript from a previous assignment", (t) => {
  const f = controlFixture(t),
    root = f.root();
  f.store.patch("tasks", root.id, {
    goal: "发布一篇新文章",
    knowledgeContext: { siteOrigin: "https://site.test" },
  });
  const writer = f.runtime.saveBot({ name: "三语作者" });
  const task = f.runtime.enqueue({
    parentId: root.id,
    botId: writer.id,
    conversationId: "bot:" + writer.id,
    source: "temporary-agent",
    goal: "用 file_write 实际落盘。工作目录：publications/new/ 下的文件由你负责创建。\n参考结构（只借结构）：publications/old/article.json。\n交付 publications/new/article.json，及 publications/new/facts.md。\n交回 article.json 路径。",
  });
  assert.deepEqual(f.runtime.deliveries.draftTargets(task), [
    "publications/new/article.json",
    "publications/new/facts.md",
  ]);
  assert.equal(
    editorialRole(
      {
        parentId: root.id,
        contentReviewRequestId: "r",
        knowledgeContext: { siteOrigin: "https://site.test" },
        goal: "独立审核网站路由代码",
      },
      {},
    ),
    undefined,
  );
});

test("batch manuscript reads accept an explicit zero and advance one field by its actual decoded offset", async (t) => {
  const f = controlFixture(t),
    task = f.root(),
    body = "a🌻甲".repeat(2700);
  const draft = await f.exec(task, "file_write", {
    path: "a.json",
    content: JSON.stringify({ en: { body }, ja: "題" }),
    expectedHash: "",
  });
  const read = (args) =>
    f.exec(task, "file_read", { path: draft.path, ...args });
  const initial = await read({
    jsonPointers: ["/en/body", "/ja"],
    offset: 0,
    limit: 2000,
  });
  const start = initial.sections[0].nextOffset;
  assert.ok(start > 0);
  const more = await read({
    jsonPointers: ["/en/body"],
    jsonPointer: "/en/body",
    offset: start,
    limit: 2000,
  });
  const field = more.sections[0];
  assert.equal(field.offset, start);
  assert.equal(field.content, body.slice(start, field.nextOffset));
  assert.equal(field.nextOffset, start + field.content.length);
  assert.equal(field.totalCharacters, body.length);
  assert.equal(
    (await read({ jsonPointers: ["/en/body"], offset: body.length }))
      .sections[0].hasMore,
    false,
  );
  assert.match(
    (await read({ jsonPointers: ["/en/body", "/ja"], offset: 50 })).error,
    /一个字段/,
  );
  assert.ok(
    (await read({ jsonPointers: ["/ja"], jsonPointer: "/en/body" })).error,
  );
});

test("same-version covered passages can share one retained view; disjoint ranges and unreturned fields survive", () => {
  function pair(id, args, parts) {
    return [
      {
        role: "assistant",
        _contextId: id,
        tool_calls: [
          {
            id: String(id),
            function: {
              name: "file_read",
              arguments: JSON.stringify({ path: "story.json", ...args }),
            },
          },
        ],
      },
      {
        role: "tool",
        _toolName: "file_read",
        _contextId: id + 1,
        tool_call_id: String(id),
        content: JSON.stringify({
          path: "story.json",
          sha256: "version",
          sections: parts.map(([pointer, offset, content]) => ({
            pointer,
            offset,
            content,
          })),
        }),
      },
    ];
  }
  const all = pair(1, { jsonPointers: ["/ja", "/en"] }, [
    ["/ja", 0, "JAPAN"],
    ["/en", 0, "ENGLISH"],
  ]);
  const subset = pair(3, { jsonPointers: ["/en"], limit: 100 }, [
    ["/en", 1, "NGL"],
  ]);
  const tail = pair(5, { jsonPointer: "/en", offset: 7 }, [
    ["/en", 7, " MORE"],
  ]);
  const another = pair(7, { jsonPointers: ["/fr"] }, [["/fr", 0, "FR"]]);
  const protocol = [...all, ...subset, ...tail, ...another];
  const kept = retainedFileResults(protocol, undefined, true);
  assert.deepEqual([...kept].map((m) => m._contextId).sort(), [2, 6, 8]);
  assert.equal(retainedFileResults(protocol).size, 4);
});

test("overlapping editorial batch reads carry each exact field once without losing unique fields, ranges, versions or the journal", () => {
  const text = "complete manuscript paragraph ".repeat(100);
  const pair = (id, fields, sha256 = "a".repeat(64), file = "article.json") => [
    {
      role: "assistant",
      _contextId: id,
      reasoning_content: "keep recent reasoning",
      tool_calls: [
        {
          id: String(id),
          function: {
            name: "file_read",
            arguments: JSON.stringify({
              path: file,
              jsonPointers: fields.map((f) => f[0]),
            }),
          },
        },
      ],
    },
    {
      role: "tool",
      _contextId: id + 1,
      _toolName: "file_read",
      tool_call_id: String(id),
      content: JSON.stringify({
        path: file,
        sha256,
        sections: fields.map(([pointer, content, offset = 0]) => ({
          pointer,
          content,
          offset,
          hasMore: false,
        })),
        selectedPointers: fields.map((f) => f[0]),
      }),
    },
  ];
  const first = pair(1, [
    ["/en/body", text],
    ["/en/era", "Tang"],
  ]);
  const second = pair(3, [
    ["/en/body", text],
    ["/ja/body", "unique translation"],
  ]);
  const source = [...first, ...second];
  const archived = JSON.stringify(source);
  const project = (p) =>
    JSON.stringify(executionReceipts(p, 2, undefined, false, true));
  const wire = project(source);
  assert.equal(wire.split(text).length - 1, 1);
  assert.match(wire, /unique translation/);
  assert.match(wire, /Tang/);
  assert.match(wire, /contentRef/);
  assert.match(wire, /context:4/);
  assert.equal(JSON.stringify(source), archived);
  assert.deepEqual(
    executionReceipts(source, 2, undefined, false, true)[0],
    first[0],
  );
  for (const next of [
    pair(3, [["/en/body", text]], "b".repeat(64)),
    pair(3, [["/en/body", text]], "a".repeat(64), "other.json"),
    pair(3, [["/en/body", text, text.length + 1]]),
  ])
    assert.equal(project([...first, ...next]).split(text).length - 1, 2);
});

test("an article review gets only a unique image produced by this task and pins its actual version", async (t) => {
  const f = controlFixture(t);
  f.runtime.saveBot({ id: f.bot.id, teamManagement: "enabled" });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "发布一篇文章",
    siteOrigin: "https://site.test",
  });
  const reviewer = await f.exec(root, "create_bot", {
    name: "内容核对",
    keywords: ["审核"],
  });
  const draft = await f.exec(root, "file_write", {
    path: "article.json",
    content: JSON.stringify({ slug: "new", en: { body: "draft" } }),
    expectedHash: "",
  });
  async function addImage(task, id) {
    const file = id + ".png",
      bytes = Buffer.from("89504e470d0a1a0a", "hex"),
      sha256 = createHash("sha256").update(bytes).digest("hex");
    await fs.writeFile(path.join(f.runtime.workspace, file), bytes);
    f.store.put("mediaJobs", {
      id: "job_" + id,
      taskId: task.id,
      kind: "image",
      status: "completed",
      artifactIds: [id],
    });
    f.store.put("artifacts", {
      id,
      path: file,
      workspace: f.runtime.workspace,
      taskId: task.id,
      botId: f.bot.id,
      sha256,
      mediaJobId: "job_" + id,
      mediaKind: "image",
    });
  }
  await addImage(f.root(), "other");
  await addImage(root, "this-cover");
  const args = {
    files: [{ path: draft.path, sha256: draft.sha256 }],
    reviewerId: reviewer.botId,
    criteria: "核对封面与替代文字",
  };
  const single = await f.exec(root, "request_content_review", args);
  assert.ok(single.taskId, JSON.stringify(single));
  const child = f.store.get("tasks", single.taskId);
  assert.deepEqual(
    child.inputArtifacts
      .filter((a) => a.mediaKind === "image")
      .map((a) => a.id),
    ["this-cover"],
  );
  assert.equal(
    f.store.get("contentReviewRequests", single.requestId).supportingImage
      .sha256,
    child.inputArtifacts.find((a) => a.mediaKind === "image").sha256,
  );
  assert.equal(
    (await f.exec(root, "request_content_review", args)).requestId,
    single.requestId,
  );
  const image = child.inputArtifacts.find((a) => a.mediaKind === "image");
  const rejected = await f.exec(child, "submit_content_review", {
    files: [...args.files, { path: image.path, sha256: image.sha256 }],
    summary: "稿件已核对，辅助图片的文件版本也已记录。",
    findings: [],
  });
  assert.match(rejected.error, /只更正提交参数/);
  assert.ok(rejected.error.includes(JSON.stringify(args.files)));
  assert.equal(
    f.store.get("contentReviewRequests", single.requestId).status,
    "pending",
  );
  assert.equal(f.store.all("contentReviews").length, 0);
  const corrected = await f.exec(child, "submit_content_review", {
    files: args.files,
    summary: "已核对稿件版本，图片作为辅助材料记录。",
    findings: [],
  });
  assert.equal(corrected.error, undefined);
  assert.equal(corrected.requestId, single.requestId);
  assert.equal(f.store.all("contentReviews").length, 1);
  assert.deepEqual(corrected.files, args.files);
  await addImage(root, "another-cover");
  const ambiguous = await f.exec(root, "request_content_review", {
    ...args,
    criteria: "再核查正文与封面",
  });
  assert.match(ambiguous.error, /多张配图/);
  assert.equal(f.store.all("contentReviewRequests").length, 1);
  const wrong = await f.exec(root, "request_content_review", {
    ...args,
    supportingImageArtifactId: "other",
  });
  assert.match(wrong.error, /不是本任务/);
  const selected = await f.exec(root, "request_content_review", {
    ...args,
    criteria: "再核查正文与封面",
    supportingImageArtifactId: "another-cover",
  });
  assert.ok(selected.taskId, JSON.stringify(selected));
  const selectedTask = f.store.get("tasks", selected.taskId);
  assert.deepEqual(
    selectedTask.inputArtifacts
      .filter((a) => a.mediaKind === "image")
      .map((a) => a.id),
    ["another-cover"],
  );
  assert.match(selectedTask.goal, /唯一配图/);
  assert.match(selectedTask.goal, /不要使用目录中其他图/);
});

test("a generated image copy keeps root-bound provenance and does not create another review version", async (t) => {
  const f = controlFixture(t),
    root = f.runtime.enqueue({
      botId: f.bot.id,
      goal: "发布一篇文章",
      siteOrigin: "https://site.test",
    });
  const reviewer = f.runtime.saveBot({ name: "审核", role: "文章审核" });
  const draft = await f.exec(root, "file_write", {
    path: "article.json",
    expectedHash: "",
    content: JSON.stringify({ slug: "new", en: { body: "draft" } }),
  });
  const bytes = Buffer.from("89504e470d0a1a0a", "hex"),
    sha256 = createHash("sha256").update(bytes).digest("hex");
  await fs.writeFile(path.join(f.runtime.workspace, "generated.png"), bytes);
  f.store.put("mediaJobs", {
    id: "job",
    taskId: root.id,
    kind: "image",
    status: "completed",
    artifactIds: ["generated"],
  });
  f.store.put("artifacts", {
    id: "generated",
    taskId: root.id,
    botId: root.botId,
    workspace: f.runtime.workspace,
    path: "generated.png",
    sha256,
    mediaKind: "image",
    mediaJobId: "job",
  });
  const copy = await f.exec(root, "file_copy", {
    source: "generated.png",
    destination: "cover.png",
    expectedHash: sha256,
  });
  assert(copy.artifactId, JSON.stringify(copy));
  assert.equal(
    f.store.get("artifacts", copy.artifactId).sourceArtifactId,
    "generated",
  );
  const args = {
    files: [{ path: draft.path, sha256: draft.sha256 }],
    reviewerId: reviewer.id,
    criteria: "核对封面和稿件",
  };
  const first = await f.exec(root, "request_content_review", {
    ...args,
    supportingImageArtifactId: copy.artifactId,
  });
  assert(first.taskId, JSON.stringify(first));
  assert.equal(
    f.store.get("contentReviewRequests", first.requestId).supportingImage.id,
    copy.artifactId,
  );
  assert.equal(
    (
      await f.exec(root, "request_content_review", {
        ...args,
        supportingImageArtifactId: "generated",
      })
    ).requestId,
    first.requestId,
  );
  assert.equal(
    (await f.exec(root, "request_content_review", args)).requestId,
    first.requestId,
  );
  const other = f.root();
  f.store.patch("tasks", root.id, {
    inputArtifacts: [{ ...f.store.get("artifacts", copy.artifactId) }],
  });
  f.store.patch("artifacts", "generated", { taskId: other.id });
  assert.match(
    (
      await f.exec(root, "request_content_review", {
        ...args,
        supportingImageArtifactId: copy.artifactId,
      })
    ).error,
    /不是本任务/,
  );
  f.store.patch("artifacts", "generated", { taskId: root.id });
  await fs.writeFile(
    path.join(f.runtime.workspace, "cover.png"),
    Buffer.from("changed"),
  );
  assert.match(
    (
      await f.exec(root, "request_content_review", {
        ...args,
        criteria: "检查修改后的图",
        supportingImageArtifactId: copy.artifactId,
      })
    ).error,
    /变化|版本/,
  );
});
