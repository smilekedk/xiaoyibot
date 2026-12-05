import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { controlFixture } from "./control-fixture.mjs";
import { Suspend } from "../server/runtime.mjs";
import { browserContextView } from "../server/browser-observation.mjs";
import { executionReceipts } from "../server/context-receipts.mjs";
import { modelProtocol } from "../server/model-protocol.mjs";
import { observeUploads, knownUpload } from "../server/upload-receipts.mjs";

test("old complete exchanges reduce wire text, preserve newest reasoning, user instructions and full archive", (t) => {
  const f = controlFixture(t),
    root = f.root();
  const messages = [{ role: "user", content: "必须保留的全部要求，不发布。" }];
  for (let i = 0; i < 16; i++)
    messages.push(
      {
        role: "assistant",
        reasoning_content: "内部思考".repeat(2000),
        content: `第 ${i} 步`,
        tool_calls: [
          {
            id: `c${i}`,
            type: "function",
            function: {
              name: "file_write",
              arguments: JSON.stringify({
                path: `draft-${i}.md`,
                content: "稿件".repeat(5000),
                expectedHash: "",
              }),
            },
          },
        ],
      },
      {
        role: "tool",
        _toolName: "file_write",
        tool_call_id: `c${i}`,
        content: JSON.stringify({
          path: `draft-${i}.md`,
          sha256: `version-${i}`,
          size: 20000,
        }),
      },
    );
  const archived = f.runtime.contexts.append(root.id, messages).protocol;
  const projected = executionReceipts(archived);
  assert.ok(
    JSON.stringify(projected).length < JSON.stringify(archived).length * 0.4,
  );
  assert.ok(projected.some((m) => m.content === messages[0].content));
  assert.equal(projected.filter((m) => m.tool_calls).length, 2);
  assert.ok(
    projected
      .filter((m) => m.tool_calls)
      .every((m) => m.reasoning_content.length === 8000),
  );
  assert.match(JSON.stringify(projected), /draft-0.md/);
  assert.match(JSON.stringify(projected), /version-0/);
  assert.equal(
    f.store.contextEntry(archived.find((m) => m.tool_calls)._contextId).message
      .tool_calls[0].function.arguments,
    messages[1].tool_calls[0].function.arguments,
  );
  const wire = modelProtocol(projected, { requireReasoning: true });
  assert.ok(
    wire
      .filter((m) => m.role === "assistant")
      .every((m) => m.reasoning_content),
  );
  const pending = {
    role: "assistant",
    _contextId: 999,
    reasoning_content: "must remain",
    tool_calls: [
      {
        id: "pending",
        function: { name: "file_write", arguments: "x".repeat(9000) },
      },
    ],
  };
  assert.ok(executionReceipts([pending, ...archived]).includes(pending));
});

test("completed worker followups are exact once, same-root, and read results are collected", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    bot = f.runtime.saveBot({ name: "审核" });
  const child = f.runtime.enqueue({
    botId: bot.id,
    parentId: root.id,
    source: "delegation",
    goal: "检查正文",
  });
  f.store.patch("tasks", child.id, {
    status: "completed",
    result: "修正一处日期",
  });
  f.runtime.agents.readResult({ taskId: child.id }, root);
  assert.equal(f.runtime.agents.pendingResults(root.id).length, 0);
  const args = {
    taskId: child.id,
    content: "日期已修正，只复查该项。",
    resume: true,
  };
  const first = await f.exec(root, "send_task_message", args, "followup-once");
  assert.ok(first.followupCreated);
  const again = await f.exec(root, "send_task_message", args, "followup-once");
  assert.equal(again.taskId, first.taskId);
  assert.equal(f.store.get("tasks", first.taskId).rootId, root.rootId);
  assert.equal(f.store.get("tasks", child.id).status, "completed");
  const outsider = await f.exec(f.root(), "send_task_message", args);
  assert.match(outsider.error, /本轮/);
  f.store.patch("tasks", child.id, { status: "cancelled" });
  assert.match(
    (await f.exec(root, "send_task_message", args)).error,
    /尚未结束/,
  );
});

test("a recycled temporary reviewer can receive a versioned followup without reviving the old actor", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const spawned = await f.exec(root, "spawn_agent", {
    name: "review",
    role: "reviewer",
    task: "Read a file",
  });
  const old = f.store.get("tasks", spawned.taskId);
  f.store.patch("tasks", old.id, {
    status: "completed",
    result: "A concrete review",
  });
  await f.runtime.agents.release(f.store.get("agents", old.botId));
  const file = await f.exec(root, "file_write", {
    path: "revision.md",
    content: "corrected",
    expectedHash: "",
  });
  const result = await f.exec(
    root,
    "send_task_message",
    {
      taskId: old.id,
      content: "Review the correction",
      artifactIds: [file.id],
    },
    "temp-review-followup",
  );
  assert.ok(result.followupCreated, JSON.stringify(result));
  const next = f.store.get("tasks", result.taskId);
  assert.notEqual(next.botId, old.botId);
  assert.equal(next.rootId, root.id);
  assert.equal(f.store.get("agents", old.botId).status, "released");
  assert.equal(f.runtime.handoffInputs(next)[0].sha256, file.sha256);
  assert.equal(
    (
      await f.exec(
        root,
        "send_task_message",
        {
          taskId: old.id,
          content: "Review the correction",
          artifactIds: [file.id],
        },
        "temp-review-followup",
      )
    ).taskId,
    next.id,
  );
});

test("atomic edits count words, reject stale hashes and ambiguity without modifying files", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const first = await f.exec(root, "file_write", {
    path: "draft.md",
    content: "BODY:\nA correct draft.\nEND",
    expectedHash: "",
    countFrom: "A correct",
    countUntil: "END",
  });
  assert.equal(first.statistics.latinWords, 3);
  const changed = await f.exec(root, "file_write", {
    path: "draft.md",
    expectedHash: first.sha256,
    edits: [{ oldText: "correct", newText: "reviewed" }],
  });
  assert.ok(changed.sha256 !== first.sha256);
  const stale = await f.exec(root, "file_write", {
    path: "draft.md",
    expectedHash: first.sha256,
    edits: [{ oldText: "reviewed", newText: "wrong" }],
  });
  assert.match(stale.error, /变化/);
  const failed = await f.exec(root, "file_write", {
    path: "draft.md",
    expectedHash: changed.sha256,
    edits: [
      { oldText: "reviewed", newText: "good" },
      { oldText: "MISSING", newText: "x" },
    ],
  });
  assert.match(failed.error, /精确匹配/);
  assert.match(
    readFileSync(path.join(f.runtime.workspace, "draft.md"), "utf8"),
    /reviewed/,
  );
});

test("explicit file updates advance a recipient's version, survive restart and can be relayed", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const v1 = await f.exec(root, "file_write", {
    path: "handoff.md",
    content: "first draft",
    expectedHash: "",
  });
  const initial = await f.runtime.handoffArtifacts(root, [v1.id]);
  const child = f.runtime.enqueue({
    botId: f.runtime.saveBot({ name: "reviewer" }).id,
    parentId: root.id,
    source: "delegation",
    goal: "Review",
    inputArtifacts: initial,
  });
  assert.equal(
    (await f.exec(child, "file_read", { path: v1.path })).content,
    "first draft",
  );
  const v2 = await f.exec(root, "file_write", {
    path: v1.path,
    content: "corrected draft",
    expectedHash: v1.sha256,
  });
  assert.match(
    (await f.exec(child, "file_read", { path: v1.path })).error,
    /已变化/,
  );
  const message = await f.exec(root, "send_task_message", {
    taskId: child.id,
    content: "Review the corrected version",
    artifactIds: [v2.id],
  });
  assert.equal(message.artifacts[0].sha256, v2.sha256);
  const received = f.runtime.team.consume(f.store.get("tasks", child.id));
  assert.equal(received.inputArtifacts[0].sha256, v1.sha256);
  assert.equal(
    (await f.exec(received, "file_read", { path: v1.path })).content,
    "corrected draft",
  );
  await f.restart();
  const after = f.store.get("tasks", child.id);
  assert.equal(f.runtime.handoffInputs(after)[0].sha256, v2.sha256);
  const forwarded = await f.runtime.handoffArtifacts(after, [v2.id]);
  assert.equal(forwarded[0].sha256, v2.sha256);
  assert.match(
    (
      await f.exec(f.root(), "send_task_message", {
        taskId: child.id,
        content: "wrong chain",
        artifactIds: [v2.id],
      })
    ).error,
    /本轮/,
  );
  assert.match(
    (
      await f.exec(root, "send_task_message", {
        taskId: child.id,
        content: "old version",
        artifactIds: [v1.id],
      })
    ).error,
    /旧版本/,
  );
  f.store.patch("tasks", child.id, {
    handoffUpdates: [...after.handoffUpdates, ...initial],
  });
  assert.equal(
    f.runtime.handoffInputs(f.store.get("tasks", child.id))[0].sha256,
    v2.sha256,
  );
  f.store.patch("tasks", child.id, { status: "completed", result: "reviewed" });
  const next = await f.exec(root, "send_task_message", {
    taskId: child.id,
    content: "Check only the title",
    artifactIds: [v2.id],
  });
  assert.ok(next.followupCreated);
  assert.equal(
    f.runtime.handoffInputs(f.store.get("tasks", next.taskId))[0].sha256,
    v2.sha256,
  );
});

test("reviewing sources does not evict the latest full draft from projected context", (t) => {
  const f = controlFixture(t),
    root = f.root(),
    messages = [];
  const body = "Full reviewed draft with evidence. ".repeat(400);
  for (let i = 0; i < 10; i++)
    messages.push(
      {
        role: "assistant",
        reasoning_content: "thinking".repeat(1000),
        tool_calls: [
          {
            id: `draft-${i}`,
            type: "function",
            function: {
              name: i < 2 ? "file_read" : "web_read",
              arguments: JSON.stringify(
                i < 2
                  ? { path: "draft.md" }
                  : { url: `https://example.com/${i}` },
              ),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: `draft-${i}`,
        content: JSON.stringify(
          i < 2
            ? {
                content: i === 1 ? body : "superseded".repeat(2000),
                sha256: `version-${i}`,
              }
            : { text: "source text".repeat(3000) },
        ),
      },
    );
  const original = f.runtime.contexts.append(root.id, messages).protocol;
  const projected = executionReceipts(original);
  assert.ok(projected.some((m) => m._internal && m.content.includes(body)));
  assert.ok(!JSON.stringify(projected).includes("superseded".repeat(2000)));
  assert.ok(
    JSON.stringify(projected).length < JSON.stringify(original).length * 0.6,
  );
  assert.equal(
    original.filter((m) => m.role === "tool")[1].content,
    JSON.stringify({ content: body, sha256: "version-1" }),
  );
});

test("JSON field reads retain distinct languages and the current full document while excluding superseded versions", (t) => {
  const f = controlFixture(t),
    root = f.root(),
    messages = [];
  let number = 0;
  const read = (pointer, content, sha256 = "v1") => {
    const key = `json-read-${number++}`;
    messages.push(
      {
        role: "assistant",
        reasoning_content: "reasoning".repeat(800),
        tool_calls: [
          {
            id: key,
            type: "function",
            function: {
              name: "file_read",
              arguments: JSON.stringify({
                path: "article.json",
                ...(pointer === undefined ? {} : { jsonPointer: pointer }),
              }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: key,
        content: JSON.stringify({
          content,
          sha256,
          offset: 0,
          nextOffset: null,
        }),
      },
    );
  };
  const en = "English body ".repeat(250) + "EN-END";
  const zh = "中文正文".repeat(500) + "ZH-END";
  const ja = "日本語本文".repeat(500) + "JA-END";
  read("/en/body", en);
  read("/zh-cn/body", zh);
  read("/ja/body", ja);
  for (let i = 0; i < 3; i++) read(`/metadata/${i}`, `field-${i}`);
  const projected = executionReceipts(
    f.runtime.contexts.append(root.id, messages).protocol,
  );
  for (const value of [en, zh, ja])
    assert.ok(
      JSON.stringify(projected).includes(value),
      "Reading another language must not replace this field",
    );
  const all = "Complete document ".repeat(700) + "FULL-END";
  read(undefined, all);
  for (let i = 0; i < 12; i++) read(`/metadata/${i}`, `next-field-${i}`);
  const current = executionReceipts(
    f.runtime.contexts.append(f.root().id, messages).protocol,
  );
  assert.ok(
    JSON.stringify(current).includes(all),
    "Narrow field checks must retain the current whole draft",
  );
  read("/en/body", "Revised body ".repeat(300), "v2");
  read("/metadata/end", "new metadata", "v2");
  read("/metadata/finish", "new metadata 2", "v2");
  const changed = executionReceipts(
    f.runtime.contexts.append(f.root().id, messages).protocol,
  );
  assert.ok(
    !JSON.stringify(changed).includes(all),
    "An older whole document must not be retained as current after a new file hash is observed",
  );
});

test("content reviews bind exact file versions, optional advice passes and old blockers must be resolved", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const file = await f.exec(root, "file_write", {
    path: "review.md",
    expectedHash: "",
    content: "a draft",
  });
  const args = {
    files: [{ path: file.path, sha256: file.sha256 }],
    summary: "核对正文",
    findings: [
      {
        id: "date",
        level: "blocking",
        observed: "日期不符",
        evidence: "来源写 1780",
        requestedChange: "修正日期",
      },
    ],
  };
  const first = await f.exec(root, "submit_content_review", args);
  assert.equal(first.verdict, "changes_requested");
  const missing = await f.exec(root, "submit_content_review", {
    ...args,
    previousReviewId: first.id,
    findings: [],
  });
  assert.match(missing.error, /如何解决/);
  const passed = await f.exec(root, "submit_content_review", {
    ...args,
    previousReviewId: first.id,
    findings: [{ ...args.findings[0], level: "optional" }],
    resolutions: [{ id: "date", evidence: "对照原文，前次误判；日期正确" }],
  });
  assert.equal(passed.verdict, "pass");
  writeFileSync(path.join(f.runtime.workspace, file.path), "changed");
  assert.match(
    (await f.exec(root, "submit_content_review", args)).error,
    /版本已变化/,
  );
});

test("upload reuse requires exact bytes and successful asset response, and stays within task and site", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    page = new EventEmitter(),
    frame = {};
  page.mainFrame = () => frame;
  page.url = () => "https://example.com/admin";
  const observer = observeUploads(page, f.store, root);
  observer.track(
    {
      file: "original.jpg",
      sha256: "hash",
      bytes: Buffer.from("exact image bytes"),
    },
    "https://example.com",
  );
  const request = (status, result, payload = "exact image bytes") => ({
    frame: () => frame,
    method: () => "POST",
    url: () => "https://example.com/upload",
    headers: () => ({ "content-type": "multipart/form-data; boundary=foo" }),
    postDataBuffer: () => Buffer.from(payload),
    response: async () => ({
      status: () => status,
      body: async () => Buffer.from(JSON.stringify(result)),
    }),
  });
  for (const req of [
    request(500, { url: "/uploads/image.jpg" }),
    request(200, { success: false, url: "/uploads/image.jpg" }),
    request(200, { url: "/uploads/image.jpg" }, "different bytes"),
  ]) {
    page.emit("request", req);
    page.emit("requestfinished", req);
    await observer.flush();
    assert.equal(
      knownUpload(f.store, root, "https://example.com", "hash"),
      null,
    );
  }
  const req = request(201, { image: { url: "/uploads/image.jpg" } });
  page.emit("request", req);
  page.emit("requestfinished", req);
  await observer.flush();
  assert.equal(
    knownUpload(f.store, root, "https://example.com", "hash").url,
    "https://example.com/uploads/image.jpg",
  );
  assert.equal(knownUpload(f.store, root, "https://other.com", "hash"), null);
  assert.equal(
    knownUpload(f.store, f.root(), "https://example.com", "hash"),
    null,
  );
});

test("task-start grants cover only this task/site and generated image bytes, and revoke on policy change", (t) => {
  const f = controlFixture(t),
    root = f.runtime.enqueue({
      botId: f.bot.id,
      goal: "发一篇文章",
      siteOrigin: "https://example.com",
    });
  const ctx = { task: root, bot: f.runtime.getBot(root.botId) };
  f.runtime.siteApprovals.start(root, {
    origin: "https://example.com",
    generatedUploads: true,
  });
  const args = { actions: [{ kind: "click" }] };
  assert.equal(
    f.runtime.siteApprovals.allows(args, ctx, "https://example.com/editor"),
    true,
  );
  assert.equal(
    f.runtime.siteApprovals.allows(args, ctx, "https://other.com/editor"),
    false,
  );
  assert.equal(
    f.runtime.siteApprovals.allows(
      args,
      { ...ctx, task: f.root() },
      "https://example.com/editor",
    ),
    false,
  );
  assert.equal(
    f.runtime.siteApprovals.allowsGeneratedUpload(
      ctx,
      "https://example.com",
      "hash",
    ),
    false,
  );
  f.store.put("mediaJobs", {
    id: "job",
    status: "completed",
    artifactIds: ["art"],
  });
  f.store.put("artifacts", {
    id: "art",
    taskId: root.id,
    mediaJobId: "job",
    sha256: "hash",
    mediaKind: "image",
  });
  assert.equal(
    f.runtime.siteApprovals.allowsGeneratedUpload(
      ctx,
      "https://example.com",
      "hash",
    ),
    true,
  );
  assert.equal(
    f.runtime.siteApprovals.allowsGeneratedUpload(
      ctx,
      "https://example.com",
      "different",
    ),
    false,
  );
  f.store.patch("settings", "global", { operationPolicy: "ask_all" });
  assert.equal(
    f.runtime.siteApprovals.allows(args, ctx, "https://example.com/editor"),
    false,
  );
  assert.equal(
    f.runtime.siteApprovals.allowsGeneratedUpload(
      ctx,
      "https://example.com",
      "hash",
    ),
    false,
  );
});

test("a multi-file review needs one complete approval in ask-all mode and binds both versions", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    files = [];
  for (const name of ["a.md", "b.md"]) {
    const item = await f.exec(root, "file_write", {
      path: name,
      expectedHash: "",
      content: name,
    });
    files.push({ path: name, sha256: item.sha256 });
  }
  f.store.patch("settings", "global", { operationPolicy: "ask_all" });
  const args = { files, summary: "已核对两个文件", findings: [] };
  await assert.rejects(
    f.exec(root, "submit_content_review", args, "two-files"),
    (e) => e instanceof Suspend && e.status === "waiting_approval",
  );
  const approval = f.store.all("approvals").find((a) => a.status === "pending");
  assert.equal(approval.resolvedPaths.length, 2);
  f.runtime.answer(approval.id, true);
  const result = await f.exec(root, "submit_content_review", args, "two-files");
  assert.equal(result.verdict, "pass");
  assert.equal(f.store.all("approvals").length, 1);
});

test("large editor projections retain selectable asset URLs and duplicate-upload receipts", () => {
  const source = {
    inputs: [
      { name: "body", selector: "#body", value: "long body".repeat(2000) },
      {
        name: "cover",
        selector: "#cover",
        value: "",
        optionCount: 2,
        options: [
          { value: "", label: "选择" },
          { value: "/uploads/verified.png", label: "new cover" },
        ],
      },
    ],
    reusedUploads: [
      {
        url: "https://example.com/uploads/verified.png",
        sha256: "exact-bytes",
      },
    ],
    uploaded: false,
  };
  const result = JSON.parse(
    browserContextView(
      {
        role: "tool",
        _toolName: "browser_action",
        _contextId: 17,
        content: JSON.stringify(source),
      },
      10000,
    ).content,
  );
  assert.equal(result.uploaded, false);
  assert.equal(result.reusedUploads[0].sha256, "exact-bytes");
  assert.ok(
    result.fields
      .find((f) => f.selector === "#cover")
      .options.some((o) => o.value === "/uploads/verified.png"),
  );
});
