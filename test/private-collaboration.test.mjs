import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";

async function privateTeam(t) {
  const f = controlFixture(t);
  f.runtime.saveBot({ id: f.bot.id, teamManagement: "enabled" });
  const root = f.root();
  const writer = await f.exec(root, "create_bot", {
    name: "直接协作作者",
    instructions: "按委派要求交付，完成后向主 Bot 汇报。",
    keywords: ["写作"],
  });
  const reviewer = await f.exec(root, "create_bot", {
    name: "独立审核员",
    keywords: ["审核"],
  });
  assert.ok(writer.botId && reviewer.botId);
  return { ...f, root, writer, reviewer };
}

test("private delegation, messaging, file handoff and independent review need no group or permanent reviewer change", async (t) => {
  const f = await privateTeam(t);
  const assigned = await f.exec(f.root, "delegate_task", {
    botId: f.writer.botId,
    task: "写一段软件说明，文件交回主 Bot。",
  });
  const child = f.store.get("tasks", assigned.taskId);
  assert.equal(child.conversationId, `bot:${f.writer.botId}`);
  assert.equal(child.rootId, f.root.id);
  assert.deepEqual(child.knowledgeContext, f.root.knowledgeContext);
  const message = await f.exec(f.root, "send_task_message", {
    taskId: child.id,
    content: "说明须包含使用步骤。",
  });
  f.runtime.team.consume(f.store.get("tasks", child.id));
  assert.ok(f.store.get("teamMessages", message.messageId).readAt);
  const draft = await f.exec(child, "file_write", {
    path: "direct/readme.txt",
    content: "打开程序，输入任务，点击保存。",
    expectedHash: "",
  });
  assert.ok(draft.sha256, JSON.stringify(draft));
  f.store.patch("tasks", child.id, {
    status: "completed",
    result: "文件已交付",
  });
  const collected = await f.exec(f.root, "wait_for_tasks", {
    taskIds: [child.id],
  });
  assert.equal(collected[0].status, "completed");
  const args = {
    reviewerId: f.reviewer.botId,
    files: [{ path: draft.path, sha256: draft.sha256 }],
    criteria: "核对说明中存在使用步骤。",
  };
  const request = await f.exec(f.root, "request_content_review", args);
  assert.ok(request.taskId, JSON.stringify(request));
  assert.equal(request.groupId, null);
  assert.equal(request.reviewerId, f.reviewer.botId);
  const reviewTask = f.store.get("tasks", request.taskId);
  assert.equal(reviewTask.conversationId, `bot:${f.reviewer.botId}`);
  assert.equal(reviewTask.inputArtifacts[0]?.sha256, draft.sha256);
  const read = await f.exec(reviewTask, "file_read", { path: draft.path });
  assert.equal(read.sha256, draft.sha256);
  const review = await f.exec(reviewTask, "submit_content_review", {
    files: args.files,
    summary: "已读取实际版本，存在明确步骤。",
    findings: [],
  });
  assert.equal(review.independent, true, JSON.stringify(review));
  assert.equal(review.verdict, "pass");
  assert.equal(review.groupId, null);
  assert.equal(
    f.runtime.reviewerFor(f.root, f.runtime.getBot(f.bot.id)) || null,
    null,
  );
  assert.equal(f.store.get("bots", f.bot.id).reviewerId || null, null);
  await f.restart();
  const repeat = await f.exec(f.root, "request_content_review", args);
  assert.equal(repeat.review.id, review.id);
  assert.equal(f.store.all("groups").length, 0);
  assert.equal(f.store.all("approvals").length, 0);
});

test("a private revision reuses the owner’s formal reviewer with fresh permission checks", async (t) => {
  const f = await privateTeam(t);
  const original = await f.exec(f.root, "file_write", {
    path: "text.md",
    expectedHash: "",
    content: "draft",
  });
  const args = {
    files: [{ path: original.path, sha256: original.sha256 }],
    criteria: "核对本文年代",
  };
  const first = await f.exec(f.root, "request_content_review", {
    ...args,
    reviewerId: f.reviewer.botId,
  });
  const decision = await f.exec(
    f.store.get("tasks", first.taskId),
    "submit_content_review",
    {
      files: args.files,
      summary: "改正年代",
      findings: [
        {
          id: "date",
          level: "blocking",
          category: "fact",
          observed: "年代遗漏",
          evidence: "题记",
          requestedChange: "补入见证年份",
        },
      ],
    },
  );
  assert.equal(decision.verdict, "changes_requested", JSON.stringify(decision));
  const edited = await f.exec(f.root, "file_write", {
    path: original.path,
    expectedHash: original.sha256,
    content: "revised draft",
  });
  const revision = {
    ...args,
    files: [{ path: edited.path, sha256: edited.sha256 }],
    previousReviewId: decision.id,
  };
  const resumed = await f.exec(f.root, "request_content_review", revision);
  assert.equal(resumed.reviewerId, f.reviewer.botId, JSON.stringify(resumed));
  assert.equal(
    (
      await f.exec(f.root, "request_content_review", {
        ...revision,
        reviewerId: f.reviewer.botId,
      })
    ).requestId,
    resumed.requestId,
  );
  const other = f.runtime.enqueue({ botId: f.bot.id, goal: "无关任务" });
  const alien = await f.exec(other, "request_content_review", revision);
  assert.match(alien.error, /不属于本任务链/);
  f.runtime.saveBot({ id: f.bot.id, reviewerId: f.writer.botId });
  assert.equal(
    (await f.exec(f.root, "request_content_review", revision)).reviewerId,
    f.writer.botId,
  );
  assert.equal(
    (
      await f.exec(f.root, "request_content_review", {
        ...revision,
        reviewerId: f.reviewer.botId,
      })
    ).error.includes("不能"),
    true,
  );
});

test("task-scoped review selection cannot pick the author, coordinator, invalid bot, or replace a configured reviewer", async (t) => {
  const f = await privateTeam(t);
  const assigned = await f.exec(f.root, "delegate_task", {
    botId: f.writer.botId,
    task: "交付待审文件",
  });
  const writer = f.store.get("tasks", assigned.taskId);
  const file = await f.exec(writer, "file_write", {
    path: "direct/content.txt",
    content: "draft",
    expectedHash: "",
  });
  assert.ok(file.sha256, JSON.stringify(file));
  f.store.patch("tasks", writer.id, {
    status: "completed",
    result: "文件已交付",
  });
  const args = {
    files: [{ path: file.path, sha256: file.sha256 }],
    criteria: "核对",
  };
  for (const [reviewerId, pattern] of [
    [f.writer.botId, /作者不能审核/],
    [f.bot.id, /作者或上级/],
    ["nonexistent", /有效的固定 Bot/],
  ]) {
    assert.match(
      (await f.exec(f.root, "request_content_review", { ...args, reviewerId }))
        .error,
      pattern,
    );
  }
  f.runtime.saveBot({ id: f.bot.id, reviewerId: f.reviewer.botId });
  assert.match(
    (
      await f.exec(f.root, "request_content_review", {
        ...args,
        reviewerId: f.writer.botId,
      })
    ).error,
    /不能.*替换/,
  );
  const valid = await f.exec(f.root, "request_content_review", {
    ...args,
    reviewerId: f.reviewer.botId,
  });
  assert.ok(valid.taskId, JSON.stringify(valid));
  assert.equal(f.store.all("groups").length, 0);
});

test("ordinary delegated bots cannot assign a new independent reviewer and group review configuration cannot be bypassed", async (t) => {
  const f = await privateTeam(t);
  const assigned = await f.exec(f.root, "delegate_task", {
    botId: f.writer.botId,
    task: "写作",
  });
  const child = f.store.get("tasks", assigned.taskId);
  const args = {
    reviewerId: f.reviewer.botId,
    files: [{ path: "missing.txt", sha256: "0".repeat(64) }],
    criteria: "核对",
  };
  assert.match(
    (await f.exec(child, "request_content_review", args)).error,
    /无权管理团队/,
  );
  const group = f.runtime.saveGroup({
    name: "用户已有群",
    members: [f.bot.id, f.reviewer.botId, f.writer.botId],
    leaderId: f.bot.id,
    reviewerId: f.reviewer.botId,
  });
  const grouped = f.runtime.enqueue({
    conversationId: `group:${group.id}`,
    goal: "在现有群里处理",
  });
  assert.match(
    (
      await f.exec(grouped, "request_content_review", {
        ...args,
        reviewerId: f.writer.botId,
      })
    ).error,
    /不能.*替换/,
  );
  f.runtime.saveGroup({ id: group.id, reviewerId: "" });
  assert.match(
    (await f.exec(grouped, "request_content_review", args)).error,
    /不能.*替换/,
  );
});

test("typed private review delegation binds one formal request and reuses it across restart", async (t) => {
  const f = await privateTeam(t);
  const assigned = await f.exec(f.root, "delegate_task", {
    botId: f.writer.botId,
    task: "写说明",
  });
  const author = f.store.get("tasks", assigned.taskId);
  const draft = await f.exec(author, "file_write", {
    path: "direct/typed.txt",
    content: "输入任务后保存，可标记完成。",
    expectedHash: "",
  });
  f.store.patch("tasks", author.id, { status: "completed", result: "交付" });
  const artifact = f.store
    .all("artifacts")
    .find((a) => a.taskId === author.id && a.sha256 === draft.sha256);
  const args = {
    botId: f.reviewer.botId,
    task: "核对保存和标记完成说明，submit_content_review 提交结论。",
    taskType: "content_review",
    artifactIds: [artifact.id],
  };
  const request = await f.exec(
    f.root,
    "delegate_task",
    args,
    "typed-review-call",
  );
  assert.ok(request.requestId, JSON.stringify(request));
  const child = f.store.get("tasks", request.taskId);
  assert.equal(child.source, "content-review");
  assert.equal(child.contentReviewRequestId, request.requestId);
  assert.equal(child.inputArtifacts[0].sha256, draft.sha256);
  await f.exec(child, "file_read", { path: draft.path });
  const result = await f.exec(child, "submit_content_review", {
    files: [{ path: draft.path, sha256: draft.sha256 }],
    summary: "符合要求",
    findings: [],
  });
  assert.equal(result.independent, true, JSON.stringify(result));
  f.store.patch("tasks", child.id, {
    status: "completed",
    result: "审核通过 content_review_…",
  });
  await f.restart();
  const delivered = await f.exec(f.root, "wait_for_tasks", {
    taskIds: [child.id],
  });
  assert.equal(delivered[0].contentReview.id, result.id);
  assert.deepEqual(delivered[0].contentReview.files, result.files);
  assert.equal(delivered[0].contentReview.independent, true);
  const withoutText = f.runtime.agents.collect(
    f.store.get("tasks", child.id),
    f.root.id,
    { previewLimit: 0 },
  );
  assert.equal(withoutText.result, "");
  assert.equal(withoutText.contentReview.id, result.id);
  const readReceipt = await f.exec(f.root, "read_agent_result", {
    taskId: child.id,
    limit: 1,
  });
  assert.equal(readReceipt.contentReview.id, result.id);
  f.store.patch("tasks", author.id, { contentReviewId: result.id });
  assert.equal(
    f.runtime.agents.collect(f.store.get("tasks", author.id), f.root.id)
      .contentReview,
    undefined,
  );
  const same = await f.exec(f.root, "delegate_task", args);
  assert.equal(same.review.id, result.id);
  const alternate = await f.exec(f.root, "request_content_review", {
    reviewerId: f.reviewer.botId,
    files: result.files,
    criteria: args.task,
  });
  assert.equal(alternate.taskId, request.taskId);
  assert.equal(f.store.all("contentReviewRequests").length, 1);
  assert.equal(f.store.all("contentReviews").length, 1);
  assert.equal(f.store.all("groups").length, 0);
  assert.equal(f.store.get("bots", f.bot.id).reviewerId || null, null);
  assert.equal(f.store.all("approvals").length, 0);
});

test("ordinary formal-review attempts stop before spawning and typed review cannot bypass independence", async (t) => {
  const f = await privateTeam(t);
  const assigned = await f.exec(f.root, "delegate_task", {
    botId: f.writer.botId,
    task: "写说明",
  });
  const author = f.store.get("tasks", assigned.taskId);
  const draft = await f.exec(author, "file_write", {
    path: "direct/no-self.txt",
    content: "版本一",
    expectedHash: "",
  });
  f.store.patch("tasks", author.id, { status: "completed", result: "交付" });
  const artifact = f.store.all("artifacts").find((a) => a.taskId === author.id);
  const before = f.store.all("tasks").length;
  const args = {
    botId: f.reviewer.botId,
    task: "读取后 submit_content_review 提交正式结论",
    artifactIds: [artifact.id],
  };
  assert.match(
    (await f.exec(f.root, "delegate_task", args)).error,
    /尚未创建子任务/,
  );
  assert.equal(f.store.all("tasks").length, before);
  const documentation = await f.exec(f.root, "delegate_task", {
    botId: f.writer.botId,
    taskType: "work",
    task: "编写 submit_content_review 的使用说明，不执行审核",
  });
  assert.ok(documentation.taskId, JSON.stringify(documentation));
  f.store.patch("tasks", documentation.taskId, { status: "completed" });
  assert.match(
    (
      await f.exec(f.root, "delegate_task", {
        ...args,
        taskType: "content_review",
        botId: f.writer.botId,
      })
    ).error,
    /作者不能审核/,
  );
  f.runtime.saveBot({ id: f.bot.id, reviewerId: f.writer.botId });
  assert.match(
    (
      await f.exec(f.root, "delegate_task", {
        ...args,
        taskType: "content_review",
      })
    ).error,
    /不能.*替换/,
  );
  assert.match(
    (
      await f.exec(f.root, "request_content_review", {
        files: [{ path: draft.path, sha256: draft.sha256 }],
        criteria: "核对",
      })
    ).error,
    /作者不能审核/,
  );
  assert.equal(f.store.all("contentReviewRequests").length, 0);
});
