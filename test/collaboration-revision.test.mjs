import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import { browserContextView } from "../server/browser-observation.mjs";
import { terminalExecutionReceipts } from "../server/context-receipts.mjs";

test("actual terminal receipts survive compaction and restart, remain task-scoped, and never turn a rejected command into a pass", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    other = f.root();
  const secret = "fixture-terminal-secret-never-send";
  f.vault.set("terminal-fixture", secret);
  const done = (task, key, result, status = "done") =>
    f.store.saveCall({
      id: `${task.id}:${key}`,
      taskId: task.id,
      name: "terminal_run",
      status,
      args: { command: "node --test local.test.cjs" },
      result: JSON.stringify(result),
      finishedAt: new Date(1700000000000 + Number(key)).toISOString(),
    });
  done(root, "1", { exitCode: 1, stdout: "old failure" });
  const success = done(root, "2", {
    exitCode: 0,
    stdout:
      secret + "\n" + "output\n".repeat(300) + "tests 21\npass 21\nfail 0\n",
  });
  done(root, "3", { error: "用户拒绝了此次操作" });
  done(root, "4", { exitCode: 0, stdout: "pending-not-executed" }, "pending");
  done(other, "5", { exitCode: 0, stdout: "FOREIGN_PRIVATE_RESULT" });
  f.runtime.contexts.append(root.id, [
    {
      role: "assistant",
      content: "Tests passed",
      tool_calls: [
        {
          id: "test",
          type: "function",
          function: { name: "terminal_run", arguments: "{}" },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "test",
      _toolName: "terminal_run",
      content: success.result,
    },
    ...Array.from({ length: 8 }, (_, i) => ({
      role: "assistant",
      content: "later observation " + i + "x".repeat(18000),
    })),
  ]);
  for (let i = 0; i < 12; i++)
    f.store.saveCall({
      id: `${root.id}:read-${i}`,
      taskId: root.id,
      name: "file_read",
      status: "done",
      result: "{}",
    });
  const prepared = () => {
    const task = f.store.get("tasks", root.id);
    return f.runtime.contexts.prepare(
      task,
      { ...f.bot, contextMode: "custom", contextBudget: 30000 },
      "Verify existing evidence",
      [],
      [],
      f.runtime.executionContext(f.bot, task),
    );
  };
  const wire = JSON.stringify(prepared());
  assert.ok(f.store.get("tasks", root.id).contextState.compactions > 0);
  assert.ok(
    !f.store
      .get("tasks", root.id)
      .protocol.some((m) => m.tool_call_id === "test"),
  );
  assert.match(wire, /terminalExecutionReceipts/);
  assert.match(wire, /pass 21/);
  assert.ok(wire.includes(`call:${success.id}`));
  assert.ok(!wire.includes(secret));
  assert.ok(!wire.includes("FOREIGN_PRIVATE_RESULT"));
  assert.ok(!wire.includes("pending-not-executed"));
  const receipts = terminalExecutionReceipts(f.store.calls(root.id));
  assert.deepEqual(
    receipts.map((r) => r.exitCode),
    [1, 0, null],
  );
  assert.equal(receipts[1].truncated, true);
  assert.match(receipts[2].error, /拒绝/);
  await f.restart();
  assert.match(JSON.stringify(prepared()), /pass 21/);
  assert.equal(
    f.store.calls(root.id).filter((c) => c.name === "terminal_run").length,
    4,
  );
});

test("a team correction wakes an approval wait without executing the obsolete command or approving its replacement", async (t) => {
  let requests = 0,
    executions = 0,
    revisedInput;
  const command = (id, text) => ({
    role: "assistant",
    content: "",
    tool_calls: [
      {
        id,
        type: "function",
        function: {
          name: "terminal_run",
          arguments: JSON.stringify({
            command: text,
            purpose: "Run local tests",
          }),
        },
      },
    ],
  });
  const f = controlFixture(t, {
    complete: async (_bot, messages) => {
      requests++;
      if (requests === 1) return command("obsolete", "node old-test.cjs");
      if (requests === 2) {
        revisedInput = messages;
        return command("replacement", "node updated-test.cjs");
      }
      return { role: "assistant", content: "Updated tests completed" };
    },
  });
  const root = f.root();
  const worker = f.runtime.saveBot({ name: "UI author" });
  const child = f.runtime.enqueue({
    botId: worker.id,
    parentId: root.id,
    source: "delegation",
    goal: "Write UI",
  });
  f.store.patch("tasks", root.id, { status: "waiting_user" });
  f.runtime.tools.get("terminal_run").run = async () => {
    executions++;
    return { exitCode: 0, stdout: "pass" };
  };
  await f.runtime.run(child.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", child.id).status, "waiting_approval");
  const original = f.store.all("approvals").find((a) => a.taskId === child.id);
  await f.runtime.team.send(
    {
      taskId: child.id,
      content:
        "Add the missing import UI before testing; this is not command authorization.",
    },
    {
      task: root,
      bot: f.bot,
      callId: "late-ui-correction",
    },
  );
  await f.runtime.tick();
  await Promise.all([...f.runtime.active.values()].map((a) => a.promise));
  assert.equal(executions, 0);
  assert.equal(f.store.get("approvals", original.id).status, "superseded");
  assert.ok(
    revisedInput.some((m) =>
      String(m.content).includes("Add the missing import UI"),
    ),
  );
  assert.equal(f.store.get("tasks", child.id).status, "waiting_approval");
  const replacement = f.store
    .all("approvals")
    .find((a) => a.taskId === child.id && a.status === "pending");
  assert.ok(replacement && replacement.id !== original.id);
  f.runtime.answer(replacement.id, true);
  await f.runtime.run(child.id, new AbortController().signal);
  assert.equal(executions, 1);
  assert.equal(f.store.get("tasks", child.id).status, "completed");
  for (const status of ["paused", "waiting_user", "needs_attention"]) {
    const held = f.runtime.enqueue({
      botId: worker.id,
      parentId: root.id,
      source: "delegation",
      goal: "Hold work",
    });
    f.store.patch("tasks", held.id, {
      status,
      pauseReason: status === "paused" ? "user" : null,
    });
    await f.runtime.team.send(
      { taskId: held.id, content: "New collaboration material" },
      { task: root, bot: f.bot, callId: "hold-" + status },
    );
    await f.runtime.tick();
    assert.equal(f.store.get("tasks", held.id).status, status);
  }
});

test("a child finishing after its stage receipt can be collected once without stale parent file reads or replacing its final answer", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const original = await f.exec(root, "file_write", {
    path: "handoff.txt",
    content: "before",
    expectedHash: "",
  });
  const writer = f.runtime.saveBot({ name: "Author" });
  const child = f.runtime.enqueue({
    botId: writer.id,
    parentId: root.id,
    source: "delegation",
    goal: "Revise",
    inputArtifacts: await f.runtime.handoffArtifacts(root, [original.id]),
  });
  const revised = await f.exec(child, "file_write", {
    path: "handoff.txt",
    content: "after",
    expectedHash: original.sha256,
  });
  const stage = f.runtime.deliveries.save(
    f.store.get("tasks", child.id),
    "Revised draft delivered",
  );
  const [pending] = await f.exec(root, "wait_for_tasks", {
    taskIds: [child.id],
  });
  assert.equal(pending.artifactStatus, "provisional");
  assert.match(pending.nextActions.join(" "), /wait_for_tasks/);
  assert.equal(f.store.get("tasks", child.id).agentResultCollected, undefined);
  const completedAt = new Date().toISOString();
  f.store.patch("tasks", child.id, {
    status: "completed",
    result: "Final evidence and remaining caveats",
    completedAt,
  });
  const args = {
    taskId: child.id,
    stageRef: stage.ref,
    artifactIds: [revised.id],
    summary: "Receive exact revised draft",
  };
  const accepted = await f.exec(root, "accept_task_delivery", args);
  assert.equal(accepted.alreadyCompleted, true, JSON.stringify(accepted));
  const collected = f.store.get("tasks", child.id);
  assert.equal(collected.result, "Final evidence and remaining caveats");
  assert.equal(collected.completedAt, completedAt);
  assert.equal(collected.agentResultCollected, true);
  const received = await f.exec(root, "file_read", { path: "handoff.txt" });
  assert.equal(received.sha256, revised.sha256, JSON.stringify(received));
  assert.equal(received.content, "after");
  assert.equal(
    (await f.exec(root, "accept_task_delivery", args)).alreadyCompleted,
    true,
  );
  assert.ok(
    (
      await f.exec(root, "accept_task_delivery", {
        ...args,
        stageRef: "context:stale",
      })
    ).error,
  );
  await f.exec(root, "file_write", {
    path: "handoff.txt",
    content: "newer",
    expectedHash: revised.sha256,
  });
  assert.match(
    (await f.exec(root, "accept_task_delivery", args)).error,
    /文件已变化/,
  );
  assert.equal(f.store.all("contentReviews").length, 0);
});

test("reading an already received exact stage acknowledges a completed author without accepting unseen or unfinished revisions", async (t) => {
  for (const scenario of [
    "completed",
    "running",
    "unseen",
    "changed-after-stage",
  ]) {
    const f = controlFixture(t),
      root = f.root();
    const author = f.runtime.saveBot({ name: "Author" });
    const first = f.runtime.enqueue({
      botId: author.id,
      parentId: root.id,
      source: "delegation",
      goal: "Write",
    });
    const original = await f.exec(first, "file_write", {
      path: "draft.txt",
      content: "original",
      expectedHash: "",
    });
    f.store.patch("tasks", first.id, {
      status: "completed",
      result: "Initial draft",
    });
    await f.exec(root, "wait_for_tasks", { taskIds: [first.id] });
    const child = f.runtime.enqueue({
      botId: author.id,
      parentId: root.id,
      source: "delegation",
      goal: "Revise",
      inputArtifacts: await f.runtime.handoffArtifacts(root, [original.id]),
    });
    const revised = await f.exec(child, "file_write", {
      path: "draft.txt",
      content: "revision",
      expectedHash: original.sha256,
    });
    f.runtime.deliveries.save(
      f.store.get("tasks", child.id),
      "Revised file ready",
    );
    if (scenario !== "unseen")
      await f.exec(root, "wait_for_tasks", { taskIds: [child.id] });
    if (scenario === "changed-after-stage")
      await f.exec(child, "file_write", {
        path: "draft.txt",
        content: "unseen final edit",
        expectedHash: revised.sha256,
      });
    if (scenario !== "running")
      f.store.patch("tasks", child.id, {
        status: "completed",
        result: "Final answer",
      });
    if (scenario === "completed") await f.restart();
    const read = await f.exec(root, "file_read", { path: "draft.txt" });
    if (scenario === "completed") {
      assert.equal(read.content, "revision", JSON.stringify(read));
      assert.equal(read.sha256, revised.sha256);
      assert.equal(f.store.get("tasks", child.id).agentResultCollected, true);
      assert.equal(f.store.get("tasks", child.id).result, "Final answer");
      assert.equal(f.store.all("contentReviews").length, 0);
      assert.equal(
        f.store.get("tasks", child.id).inputArtifacts[0].sha256,
        original.sha256,
      );
    } else {
      assert.match(read.error, /交付成果文件已变化/, scenario);
      assert.ok(!f.store.get("tasks", child.id).agentResultCollected, scenario);
    }
  }
});

test("completed independent review delivery can be collected without rewriting its verdict or accepting an unfinished review", async (t) => {
  for (const blocked of [false, true]) {
    const f = controlFixture(t);
    f.runtime.saveBot({ id: f.bot.id, teamManagement: "enabled" });
    const root = f.root();
    const reviewer = await f.exec(root, "create_bot", { name: "reviewer" });
    const group = await f.exec(root, "create_group", {
      name: "review team",
      botIds: [reviewer.botId],
      reviewerId: reviewer.botId,
    });
    const draft = await f.exec(root, "file_write", {
      path: "draft.txt",
      content: "current draft",
      expectedHash: "",
    });
    const request = await f.exec(root, "request_content_review", {
      groupId: group.groupId,
      criteria: "Check the actual draft",
      files: [{ path: draft.path, sha256: draft.sha256 }],
    });
    assert.ok(request.taskId, JSON.stringify({ group, draft, request }));
    const child = f.store.get("tasks", request.taskId);
    const report = await f.exec(child, "file_write", {
      path: "report.txt",
      content: "review evidence",
      expectedHash: "",
    });
    const stage = f.runtime.deliveries.save(
      f.store.get("tasks", child.id),
      "Review evidence collected",
    );
    const args = {
      taskId: child.id,
      stageRef: stage.ref,
      artifactIds: [report.id],
      summary: "Collect existing review evidence",
    };
    f.store.patch("tasks", child.id, {
      status: "paused",
      pauseReason: "handoff",
    });
    assert.match(
      (await f.exec(root, "accept_task_delivery", args)).error,
      /正式审核/,
    );
    f.store.patch("tasks", child.id, { status: "completed" });
    assert.match(
      (await f.exec(root, "accept_task_delivery", args)).error,
      /正式审核/,
    );
    const review = await f.exec(child, "submit_content_review", {
      files: [{ path: draft.path, sha256: draft.sha256 }],
      summary: blocked ? "A functional defect remains" : "Draft verified",
      findings: blocked
        ? [
            {
              id: "F1",
              category: "function",
              level: "blocking",
              observed: "Missing behavior",
              evidence: "draft.txt",
              requestedChange: "Implement the required behavior",
            },
          ]
        : [],
    });
    assert.ok(review.independent, JSON.stringify(review));
    const completedAt = new Date().toISOString();
    f.store.patch("tasks", child.id, {
      status: "completed",
      result: "Formal review submitted",
      completedAt,
    });
    f.store.patch("contentReviews", review.id, { rootId: "foreign-root" });
    assert.match(
      (await f.exec(root, "accept_task_delivery", args)).error,
      /正式审核/,
    );
    f.store.patch("contentReviews", review.id, { rootId: root.rootId });
    const receipt = await f.exec(root, "accept_task_delivery", args);
    assert.equal(receipt.alreadyCompleted, true, JSON.stringify(receipt));
    assert.equal(receipt.contentReview.id, review.id);
    assert.equal(
      receipt.contentReview.verdict,
      blocked ? "changes_requested" : "pass",
    );
    assert.equal(f.store.get("tasks", child.id).completedAt, completedAt);
    assert.equal(
      f.store.get("tasks", child.id).result,
      "Formal review submitted",
    );
    assert.equal(f.store.get("tasks", child.id).agentResultCollected, true);
    assert.equal(f.store.all("contentReviews").length, 1);
    assert.equal(
      (await f.exec(root, "file_read", { path: report.path })).sha256,
      report.sha256,
    );
    assert.equal(
      (await f.exec(root, "accept_task_delivery", args)).contentReview.id,
      review.id,
    );
    f.store.patch("tasks", child.id, {
      status: "paused",
      pauseReason: "handoff",
    });
    assert.match(
      (await f.exec(root, "accept_task_delivery", args)).error,
      /正式审核/,
    );
  }
});

test("large image metadata cannot evict all editor fields or exceed the context view budget", () => {
  const data = {
    pageId: "page",
    url: "https://example.com/edit",
    images: Array.from({ length: 12 }, (_, i) => ({
      selector: `#image${i}`,
      src: "https://example.com/" + "x".repeat(2048),
      alt: "a".repeat(400),
    })),
    inputs: [
      {
        name: "title",
        selector: "#title",
        visible: true,
        value: "Expected title",
      },
    ],
    text: "Preview",
  };
  const view = browserContextView(
    {
      _toolName: "browser_read",
      _contextId: 21,
      content: JSON.stringify(data),
    },
    2000,
  );
  assert.ok(view.content.length <= 2000);
  const parsed = JSON.parse(view.content);
  assert.equal(parsed.fields[0].selector, "#title");
  assert.ok(parsed.omittedImages > 0);
  assert.equal(parsed.historyRef, "context:21");
});

test("batch JSON reads preserve one exact version, per-field statistics and decoded continuation", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const draft = {
    en: { body: "## Heading\n\n" + 'Text with "quote".\n'.repeat(1800) },
    zh: { body: "中文内容。" },
    source: ["one", "two"],
  };
  const written = await f.exec(root, "file_write", {
    path: "draft.json",
    content: JSON.stringify(draft),
    expectedHash: "",
  });
  const args = {
    path: "draft.json",
    jsonPointers: ["/en/body", "/zh/body", "/source"],
  };
  const batch = await f.exec(root, "file_read", args);
  assert.equal(batch.sha256, written.sha256);
  assert.equal(batch.sections[1].content, draft.zh.body);
  assert.ok(batch.sections[0].statistics.latinWords > 1000);
  assert.equal(
    batch.sections[0].statistics.latinWords,
    (
      await f.exec(root, "file_read", {
        path: "draft.json",
        jsonPointer: "/en/body",
      })
    ).statistics.latinWords,
  );
  assert.ok(JSON.stringify(batch).length < 16000);
  const part = batch.sections[0];
  assert.ok(part.hasMore);
  const next = await f.exec(root, "file_read", {
    path: "draft.json",
    jsonPointer: part.pointer,
    offset: part.nextOffset,
    limit: 20000,
  });
  assert.equal(
    part.content + next.content,
    draft.en.body.slice(0, part.content.length + next.content.length),
  );
  assert.ok(
    (await f.exec(root, "file_read", { ...args, jsonPointer: "/en/body" }))
      .error,
  );
  const latest = await f.exec(root, "file_write", {
    path: "draft.json",
    content: JSON.stringify({ ...draft, zh: { body: "新版本" } }),
    expectedHash: written.sha256,
  });
  const changed = await f.exec(root, "file_read", args);
  assert.equal(changed.sha256, latest.sha256);
  assert.equal(changed.sections[1].content, "新版本");
});

test("review correction is handed back to the author, and adopted findings must close on the revised exact version", async (t) => {
  const f = controlFixture(t);
  f.runtime.saveBot({ id: f.bot.id, teamManagement: "enabled" });
  const root = f.root();
  const writer = await f.exec(root, "create_bot", { name: "writer" }),
    reviewer = await f.exec(root, "create_bot", { name: "reviewer" });
  const group = await f.exec(root, "create_group", {
    name: "team",
    botIds: [writer.botId, reviewer.botId],
    reviewerId: reviewer.botId,
  });
  const assigned = await f.exec(root, "delegate_task", {
    botId: writer.botId,
    groupId: group.groupId,
    task: "write a draft",
  });
  assert.ok(assigned.taskId, JSON.stringify(assigned));
  const task = f.store.get("tasks", assigned.taskId);
  const first = await f.exec(task, "file_write", {
    path: "draft.json",
    content: '{"title":"unclear"}',
    expectedHash: "",
  });
  f.store.patch("tasks", task.id, {
    status: "completed",
    result: "Draft complete",
  });
  const request = await f.exec(root, "request_content_review", {
    groupId: group.groupId,
    criteria: "Check wording",
    files: [{ path: first.path, sha256: first.sha256 }],
  });
  const review = await f.exec(
    f.store.get("tasks", request.taskId),
    "submit_content_review",
    {
      files: [{ path: first.path, sha256: first.sha256 }],
      summary: "One suggestion",
      findings: [
        {
          id: "clarity",
          category: "style",
          level: "optional",
          observed: "unclear title",
          evidence: "/title",
          requestedChange: "make precise",
        },
      ],
    },
  );
  assert.equal(review.verdict, "pass");
  const follow = await f.exec(root, "send_task_message", {
    taskId: task.id,
    artifactIds: [first.id],
    content:
      "User adopted clarity: change only the title, return new artifact.",
  });
  assert.ok(follow.followupCreated, JSON.stringify(follow));
  assert.notEqual(follow.taskId, task.id);
  const revisedTask = f.store.get("tasks", follow.taskId);
  const revised = await f.exec(revisedTask, "file_write", {
    path: "draft.json",
    content: '{"title":"precise title"}',
    expectedHash: first.sha256,
  });
  assert.ok(revised.sha256, JSON.stringify(revised));
  f.store.patch("tasks", revisedTask.id, {
    status: "completed",
    result: "Revised clarity",
  });
  await f.exec(root, "wait_for_tasks", { taskIds: [revisedTask.id] });
  const args = {
    groupId: group.groupId,
    criteria: "Verify only adopted clarity and changes",
    previousReviewId: review.id,
    requiredFindingIds: ["clarity"],
    files: [{ path: revised.path, sha256: revised.sha256 }],
  };
  const next = await f.exec(root, "request_content_review", args);
  assert.ok(next.taskId, JSON.stringify(next));
  assert.equal(
    (await f.exec(root, "request_content_review", args)).taskId,
    next.taskId,
  );
  const reviewTask = f.store.get("tasks", next.taskId);
  assert.match(
    (
      await f.exec(reviewTask, "submit_content_review", {
        files: args.files,
        summary: "pass without evidence",
        findings: [],
      })
    ).error,
    /clarity/,
  );
  const closed = await f.exec(reviewTask, "submit_content_review", {
    files: args.files,
    summary: "Correction verified",
    findings: [],
    resolutions: [
      {
        id: "clarity",
        evidence:
          "Current title is precise title; original unclear text removed",
      },
    ],
  });
  assert.equal(closed.verdict, "pass");
  assert.equal(closed.previousReviewId, review.id);
  assert.deepEqual(closed.requiredFindingIds, ["clarity"]);
  assert.ok((await f.exec(f.root(), "request_content_review", args)).error);
  assert.ok(
    (
      await f.exec(root, "request_content_review", {
        ...args,
        requiredFindingIds: ["invented"],
      })
    ).error,
  );
});

test("translation meaning findings cannot pass as optional style", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const a = await f.exec(root, "file_write", {
    path: "draft.txt",
    content: "told / paid",
    expectedHash: "",
  });
  const r = await f.exec(root, "submit_content_review", {
    files: [{ path: a.path, sha256: a.sha256 }],
    summary: "Meaning differs",
    findings: [
      {
        id: "meaning",
        category: "translation",
        level: "optional",
        observed: "different action",
        evidence: "told versus paid",
        requestedChange: "translate told",
      },
    ],
  });
  assert.equal(r.verdict, "changes_requested");
  assert.equal(r.findings[0].level, "blocking");
  assert.equal(r.levelAdjustments[0].id, "meaning");
  assert.equal(r.levelAdjustments[0].submittedLevel, "optional");
  assert.equal(r.levelAdjustments[0].effectiveLevel, "blocking");
  assert.match(r.levelAdjustments[0].reason, /含义/);
  assert.deepEqual(
    f.store.get("contentReviews", r.id).levelAdjustments,
    r.levelAdjustments,
  );
});

test("a satisfied requirement reminder stays optional while a current requirement violation blocks", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const a = await f.exec(root, "file_write", {
    path: "checked.txt",
    content: "word ".repeat(796),
    expectedHash: "",
  });
  const args = {
    files: [{ path: a.path, sha256: a.sha256 }],
    summary: "The current word count is within 600–800",
    findings: [
      {
        id: "limit",
        category: "requirement",
        level: "optional",
        observed: "796 words, already within the requested range",
        evidence: "file_read statistics: 796",
        requestedChange:
          "Keep the revised text within 800 words; no change needed now",
      },
    ],
  };
  const reminder = await f.exec(root, "submit_content_review", args);
  assert.equal(reminder.verdict, "pass", JSON.stringify(reminder));
  assert.equal(reminder.findings[0].level, "optional");
  const violation = await f.exec(root, "submit_content_review", {
    ...args,
    summary: "A required topic is absent",
    findings: [
      {
        ...args.findings[0],
        level: "blocking",
        observed: "Required section absent",
        evidence: "The checked file has no required conclusion",
        requestedChange: "Add the required conclusion",
      },
    ],
  });
  assert.equal(violation.verdict, "changes_requested");
  assert.equal(violation.findings[0].level, "blocking");
});

test("offscreen smooth-scroll buttons are pinned and clicked once; a covered button cannot submit", async (t) => {
  const posts = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === "POST") {
      posts.push(req.url);
      return res.end("saved");
    }
    res.setHeader("Content-Type", "text/html");
    res.end(
      `<!doctype html><style>html{scroll-behavior:smooth}body{min-height:2600px}#save{position:absolute;top:2400px}#blocked{position:absolute;top:30px}#cover{position:absolute;top:0;left:0;width:300px;height:100px;z-index:5}</style><button id="save" onclick="fetch('/saved',{method:'POST'}).then(()=>document.querySelector('#status').textContent='saved')">Save</button><button id="blocked" onclick="fetch('/forbidden',{method:'POST'})">Blocked</button><div id="cover"></div><p role="status" id="status"></p><figure><img src="/cover.jpg" alt="Current cover"></figure><aside><img src="/old.jpg?x=${"x".repeat(5000)}" alt="${"Old card ".repeat(100)}"></aside>`,
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", {
    allowLocalNetwork: true,
    operationPolicy: "balanced",
  });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const root = f.root();
  const opened = await f.exec(root, "browser_open", {
    url: `http://127.0.0.1:${server.address().port}`,
  });
  assert.ok(opened.pageId, JSON.stringify(opened));
  const r = await f.exec(root, "browser_action", {
    pageId: opened.pageId,
    actions: [{ kind: "click", target: "role=button:Save", value: "" }],
  });
  assert.equal(r.completedActions, 1, JSON.stringify(r));
  assert.deepEqual(posts, ["/saved"]);
  const snapshot = await f.exec(root, "browser_read", {
    pageId: opened.pageId,
  });
  assert.equal(snapshot.images.length, 2);
  assert.equal(snapshot.images[1].src.length, 2048);
  assert.equal(snapshot.images[1].srcTruncated, true);
  assert.equal(snapshot.images[1].alt.length, 400);
  assert.notEqual(snapshot.images[0].selector, snapshot.images[1].selector);
  const blocked = await f.exec(root, "browser_action", {
    pageId: opened.pageId,
    actions: [{ kind: "click", target: "#blocked", value: "" }],
  });
  assert.equal(blocked.completedActions, 0);
  assert.ok(blocked.error);
  assert.deepEqual(posts, ["/saved"]);
});
