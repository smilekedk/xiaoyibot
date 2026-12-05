import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { webServiceKey } from "../server/web-services.mjs";
import { writeFileSync } from "node:fs";

async function team(t, options = {}) {
  const f = controlFixture(t, options);
  f.runtime.saveBot({
    id: f.bot.id,
    teamManagement: "enabled",
    webProvider: "deepseek",
    webApiKey: "fixture-search-secret",
  });
  const root = f.root();
  const writer = await f.exec(root, "create_bot", {
    name: "writer",
    keywords: ["write"],
  });
  const reviewer = await f.exec(root, "create_bot", {
    name: "reviewer",
    keywords: ["review"],
  });
  const group = await f.exec(root, "create_group", {
    name: "review team",
    botIds: [writer.botId, reviewer.botId],
    reviewerId: reviewer.botId,
  });
  assert.ok(group.groupId, JSON.stringify(group));
  const draft = await f.exec(root, "file_write", {
    path: "new/article.json",
    content: JSON.stringify({ title: "Fresh article" }),
    expectedHash: "",
  });
  assert.ok(draft.sha256, JSON.stringify(draft));
  const files = [{ path: draft.path, sha256: draft.sha256 }];
  return { ...f, root, writer, reviewer, group, files, draft };
}

test("private coordinator selects its new review group; retries and sibling requests reuse the precise request", async (t) => {
  const f = await team(t);
  assert.equal(f.runtime.getBot(f.writer.botId).webProvider, "deepseek");
  assert.equal(
    webServiceKey(f.runtime.getBot(f.writer.botId), f.vault),
    "fixture-search-secret",
  );
  assert.ok(!JSON.stringify(f.writer).includes("fixture-search-secret"));
  assert.ok(
    !JSON.stringify(f.runtime.getBot(f.writer.botId)).includes(
      "fixture-search-secret",
    ),
  );
  const args = {
    files: f.files.map((file) => ({
      ...file,
      path: "./" + file.path.replaceAll("\\", "/"),
    })),
    criteria: "Check facts and requirements",
  };
  const request = await f.exec(f.root, "request_content_review", args);
  assert.equal(request.groupId, f.group.groupId, JSON.stringify(request));
  const child = f.store.get("tasks", request.taskId);
  assert.equal(child.conversationId, `group:${f.group.groupId}`);
  assert.equal(child.botId, f.reviewer.botId);
  assert.equal(child.inputArtifacts[0]?.id, f.draft.id);
  assert.match(
    f.runtime.prompt(f.runtime.getBot(child.botId), child),
    /群组 review team/,
  );
  assert.equal(f.runtime.knowledge.context(child).groupId, ""); // origin memory remains isolated
  const peer = f.runtime.enqueue({
    botId: f.writer.botId,
    parentId: f.root.id,
    conversationId: child.conversationId,
    source: "delegation",
    goal: "Send same article",
  });
  const reused = await f.exec(peer, "request_content_review", {
    ...args,
    groupId: f.group.groupId,
  });
  assert.equal(reused.taskId, child.id);
  assert.equal(reused.waitable, false);
  const result = await f.exec(child, "submit_content_review", {
    files: f.files,
    summary: "Verified",
    findings: [],
  });
  assert.equal(result.independent, true, JSON.stringify(result));
  const again = await f.exec(f.root, "request_content_review", args);
  assert.equal(again.review.id, result.id);
  assert.equal(f.store.all("contentReviews").length, 1);
  const stranger = f.runtime.saveBot({ name: "stranger" });
  const unrelated = f.runtime.enqueue({
    botId: stranger.id,
    goal: "Unrelated",
  });
  assert.match(
    (
      await f.exec(unrelated, "request_content_review", {
        ...args,
        groupId: f.group.groupId,
      })
    ).error,
    /无权/,
  );
  await f.restart();
  const replay = await f.exec(f.root, "request_content_review", args);
  assert.equal(replay.review.id, result.id);
});

test("directly delegated group reviewer is independent, while the coordinator cannot self-approve", async (t) => {
  const f = await team(t);
  const delegated = await f.exec(f.root, "delegate_task", {
    botId: f.reviewer.botId,
    groupId: f.group.groupId,
    task: "Review exact article",
    artifactIds: [f.draft.id],
  });
  assert.ok(delegated.taskId, JSON.stringify(delegated));
  const checked = await f.exec(
    f.store.get("tasks", delegated.taskId),
    "submit_content_review",
    { files: f.files, summary: "Verified", findings: [] },
  );
  assert.equal(checked.independent, true, JSON.stringify(checked));
  const self = await f.exec(f.root, "submit_content_review", {
    files: f.files,
    summary: "Self check",
    findings: [],
  });
  assert.notEqual(self.independent, true);
});

test("changing a group reviewer invalidates an old approval assignment and foreign site groups stay isolated", async (t) => {
  const f = await team(t);
  const request = await f.exec(f.root, "request_content_review", {
    files: f.files,
    criteria: "Verify",
  });
  f.runtime.saveGroup({ id: f.group.groupId, reviewerId: f.writer.botId });
  const stale = await f.exec(
    f.store.get("tasks", request.taskId),
    "submit_content_review",
    { files: f.files, summary: "Old assignment", findings: [] },
  );
  assert.match(stale.error, /归属|审核人已变化/);
  f.runtime.saveGroup({
    id: f.group.groupId,
    siteOrigin: "https://other.example",
  });
  const cross = await f.exec(f.root, "request_content_review", {
    files: f.files,
    criteria: "Verify",
    groupId: f.group.groupId,
  });
  assert.match(cross.error, /跨网站/);
});

test("a reviewer at the read limit can submit its formal verdict and finish without coordinator recovery", async (t) => {
  let f,
    request,
    counter = 0;
  f = await team(t, {
    complete: async (_bot, _messages, tools) => {
      if (counter++ === 0) {
        assert.ok(
          tools.some((tool) => tool.function.name === "submit_content_review"),
        );
        assert.ok(!tools.some((tool) => tool.function.name === "web_search"));
        assert.notEqual(_bot._requestToolChoice, "none");
        return {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "review",
              type: "function",
              function: {
                name: "submit_content_review",
                arguments: JSON.stringify({
                  files: f.files,
                  summary: "Actual evidence checked",
                  findings: [],
                }),
              },
            },
          ],
        };
      }
      return {
        role: "assistant",
        content: "Review complete; the exact version passed.",
      };
    },
  });
  request = await f.exec(f.root, "request_content_review", {
    files: f.files,
    criteria: "Check facts",
  });
  f.store.patch("tasks", request.taskId, { deliveryFlow: { queries: 24 } });
  await f.runtime.run(request.taskId, new AbortController().signal);
  assert.equal(f.store.get("tasks", request.taskId).status, "completed");
  assert.equal(
    f.store.all("contentReviews").filter((r) => r.independent).length,
    1,
  );
});

test("follow-up messages expose sent and consumed receipts, without duplicate execution or cross-root access", async (t) => {
  const f = await team(t);
  const child = f.runtime.enqueue({
    botId: f.writer.botId,
    parentId: f.root.id,
    goal: "Write",
    source: "delegation",
  });
  f.store.patch("tasks", child.id, {
    status: "completed",
    result: "Original artifact ready",
  });
  const args = {
    taskId: child.id,
    content: "Only correct the one reported date.",
  };
  const sent = await f.exec(f.root, "send_task_message", args, "same-message");
  assert.ok(sent.followupCreated);
  const again = await f.exec(f.root, "send_task_message", args, "same-message");
  assert.equal(again.taskId, sent.taskId);
  assert.equal(f.store.get("teamMessages", sent.messageId).readAt, undefined);
  f.runtime.team.consume(f.store.get("tasks", sent.taskId));
  const readAt = f.store.get("teamMessages", sent.messageId).readAt;
  assert.ok(readAt);
  f.runtime.team.consume(f.store.get("tasks", sent.taskId));
  assert.equal(f.store.get("teamMessages", sent.messageId).readAt, readAt);
  const notices = f.store
    .messages(f.root.conversationId)
    .filter((m) => m.messageId === sent.messageId);
  assert.deepEqual(
    notices.map((m) => m.handoff.stage),
    ["message", "message_read"],
  );
  const unrelated = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "Another isolated task",
  });
  assert.match(
    (await f.exec(unrelated, "send_task_message", args)).error,
    /本轮协作/,
  );
});

test("large file replies preserve decoded text offsets and archive all original bytes", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const content = '引号"与换行\n'.repeat(4500);
  const raw = JSON.stringify({
    path: "article.md",
    sha256: "1".repeat(64),
    content,
    offset: 0,
    totalCharacters: content.length,
    hasMore: false,
    nextOffset: null,
  });
  const view = f.runtime.contexts.archive(root.id, {
    role: "tool",
    tool_call_id: "read",
    _toolName: "file_read",
    content: raw,
  });
  const wire = JSON.parse(view.content);
  assert.ok(view.content.length <= 16000);
  assert.equal(wire.content, content.slice(0, wire.nextOffset));
  assert.equal(wire.hasMore, true);
  assert.equal(wire.viewTruncated, true);
  assert.equal(f.store.contextEntry(view._contextId).message.content, raw);
  const missing = await f.exec(root, "file_list", { path: "not-created-yet" });
  assert.equal(missing.exists, false, JSON.stringify(missing));
  const file = await f.exec(root, "file_write", {
    path: "not-created-yet/doc.json",
    content: JSON.stringify({
      body: "A short paragraph",
      other: "large ".repeat(1000),
    }),
    expectedHash: "",
  });
  assert.ok(file.sha256);
  const field = await f.exec(root, "file_read", {
    path: "not-created-yet/doc.json",
    jsonPointer: "/body",
  });
  assert.deepEqual(field.json, { valid: true });
  assert.equal(field.content, "A short paragraph");
});

test("repeated successful revisions yield a versioned handoff that the coordinator can accept once and pass onward", async (t) => {
  let f;
  f = await team(t, {
    complete: async () => ({
      role: "assistant",
      content:
        "稿件已形成，实际内容已写入 draft.txt。请主 Bot 接收后交独立审核；还没有发布。",
    }),
  });
  const child = f.runtime.enqueue({
    botId: f.writer.botId,
    parentId: f.root.id,
    source: "delegation",
    goal: "Write a draft",
  });
  let artifact;
  for (let n = 0; n < 7; n++) {
    artifact = await f.exec(child, "file_write", {
      path: "draft.txt",
      content: `Draft version ${n}`,
      expectedHash: artifact?.sha256 || "",
    });
    assert.ok(artifact.sha256, JSON.stringify(artifact));
  }
  assert.equal(
    f.runtime.deliveries.review(f.store.get("tasks", child.id)),
    true,
  );
  await f.runtime.run(child.id, new AbortController().signal);
  const paused = f.store.get("tasks", child.id);
  assert.equal(paused.status, "paused");
  assert.equal(paused.pauseReason, "handoff");
  const delivered = await f.exec(f.root, "wait_for_tasks", {
    taskIds: [child.id],
  });
  assert.equal(delivered[0].artifacts[0].id, artifact.id);
  const args = {
    taskId: child.id,
    stageRef: paused.stageDelivery.ref,
    artifactIds: [artifact.id],
    summary: "接受当前可用稿件，后续独立审核尚未完成",
  };
  const accepted = await f.exec(
    f.root,
    "accept_task_delivery",
    args,
    "accept-once",
  );
  assert.equal(accepted.accepted, true, JSON.stringify(accepted));
  assert.equal(
    (await f.exec(f.root, "accept_task_delivery", args, "accept-once"))
      .accepted,
    true,
  );
  assert.equal(f.store.get("tasks", child.id).status, "completed");
  assert.equal(f.store.all("contentReviews").length, 0);
  const next = await f.exec(f.root, "delegate_task", {
    botId: f.reviewer.botId,
    task: "Check this draft",
    artifactIds: [artifact.id],
  });
  assert.equal(
    f.store.get("tasks", next.taskId).inputArtifacts[0].sha256,
    artifact.sha256,
  );
  const results = f.runtime.agents.collect(
    f.store.get("tasks", child.id),
    f.root.id,
  );
  assert.equal(results.artifactCount, 1);
  assert.equal(results.artifacts[0].id, artifact.id);
  assert.equal(
    f.store.all("artifacts").filter((a) => a.taskId === child.id).length,
    7,
  );
  await f.restart();
  assert.equal(
    (await f.exec(f.root, "accept_task_delivery", args, "accept-once"))
      .accepted,
    true,
  );
});

test("stage acceptance cannot bypass user pause, approvals, file changes, foreign parents or formal review", async (t) => {
  const f = await team(t);
  const child = f.runtime.enqueue({
    botId: f.writer.botId,
    parentId: f.root.id,
    source: "delegation",
    goal: "Prepare draft",
  });
  const artifact = await f.exec(child, "file_write", {
    path: "part.txt",
    content: "part",
    expectedHash: "",
  });
  const stage = f.runtime.deliveries.save(
    f.store.get("tasks", child.id),
    "已写一部分；还有缺口",
  );
  const args = {
    taskId: child.id,
    stageRef: stage.ref,
    artifactIds: [artifact.id],
    summary: "接受部分",
  };
  for (const state of [
    { status: "paused", pauseReason: "user" },
    { status: "waiting_approval", pauseReason: null },
    { status: "cancelled", pauseReason: null },
  ]) {
    f.store.patch("tasks", child.id, state);
    assert.match(
      (await f.exec(f.root, "accept_task_delivery", args)).error,
      /只能接收当前阶段/,
    );
  }
  f.store.patch("tasks", child.id, {
    status: "paused",
    pauseReason: "handoff",
  });
  assert.match(
    (
      await f.exec(
        f.runtime.enqueue({ botId: f.bot.id, goal: "Other root" }),
        "accept_task_delivery",
        args,
      )
    ).error,
    /直属子任务/,
  );
  f.store.patch("tasks", child.id, { contentReviewRequestId: "formal-review" });
  assert.match(
    (await f.exec(f.root, "accept_task_delivery", args)).error,
    /正式审核/,
  );
  f.store.patch("tasks", child.id, { contentReviewRequestId: null });
  writeFileSync(`${f.runtime.workspace}/part.txt`, "new version");
  assert.match(
    (await f.exec(f.root, "accept_task_delivery", args)).error,
    /文件已变化/,
  );
  assert.equal(f.store.get("tasks", child.id).status, "paused");
});
