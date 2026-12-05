import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { executionReceipts } from "../server/context-receipts.mjs";
import {
  deliverOnVerification,
  sitePreparationTask,
} from "../server/work-instructions.mjs";
import { hash } from "../server/runtime.mjs";

test("user's final public check closes one signed article without a model paraphrase, including after recovery", async (t) => {
  let turns = 0;
  const f = controlFixture(t, {
    complete: async () => {
      turns++;
      throw Error("unnecessary closing turn");
    },
  });
  const origin = "https://example.test";
  const goal =
    "自主派活发布一篇英、中、日三语稿。三种语言的公开页面全部核验通过后直接交付链接。";
  const task = f.runtime.enqueue({ botId: f.bot.id, siteOrigin: origin, goal });
  const editions = ["en", "zh-cn", "ja"],
    digest = "a".repeat(64),
    path = "draft.json";
  const pages = editions.map((edition) => ({
    edition,
    manuscriptEditions: editions,
    publicLanguage: edition === "zh-cn" ? "zh-hans" : edition,
    titleMatches: true,
    sourceSha256: digest,
    passed: true,
    cover: { matches: true },
    url: origin + "/" + edition + "/story/",
  }));
  const args = {
    pages: pages.map(() => ({ path, sha256: digest })),
    finishTask: false,
  };
  const callId = task.id + ":verified",
    verification = { callId, passed: true, pages };
  const review = {
    id: "signed",
    rootId: task.id,
    botId: "independent",
    verdict: "pass",
    independent: true,
    files: [{ path, sha256: digest }],
  };
  const receipt = {
    origin,
    reviewId: review.id,
    state: "responded",
    reviewedPath: path,
    reviewedSha256: digest,
    verificationCallId: callId,
    verifiedPublicUrls: pages.map((p) => p.url),
  };
  const assistant = {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "verified",
        type: "function",
        function: {
          name: "web_verify_publication",
          arguments: JSON.stringify(args),
        },
      },
    ],
  };
  f.store.put("contentReviews", review);
  f.store.saveCall({
    id: callId,
    name: "web_verify_publication",
    taskId: task.id,
    status: "done",
    args,
    result: JSON.stringify(verification),
  });
  const saved = f.runtime.contexts.append(
    task.id,
    [
      assistant,
      {
        role: "tool",
        tool_call_id: "verified",
        _toolName: "web_verify_publication",
        content: JSON.stringify(verification),
      },
    ],
    {
      publicationVerification: verification,
      publicationSubmissions: { story: receipt },
    },
  );
  const final = (value) =>
    f.runtime.deliveries.finalToolReply(value, assistant);
  assert.match(final(saved), /https:\/\/example.test\/ja\/story/);
  for (const state of ["network_error", "http_error", "unconfirmed"])
    assert.ok(
      final({
        ...saved,
        publicationSubmissions: { story: { ...receipt, state } },
      }),
      state,
    );
  for (const state of ["pending", "dispatching", "rejected", "unknown"])
    assert.equal(
      final({
        ...saved,
        publicationSubmissions: { story: { ...receipt, state } },
      }),
      null,
      state,
    );
  assert.equal(
    final({
      ...saved,
      publicationSubmissions: {
        story: {
          ...receipt,
          state: "network_error",
          verificationCallId: "old-check",
        },
      },
    }),
    null,
  );
  for (const language of ["zh-CN", "zh-Hans", "zh-Hans-CN", "zh"]) {
    assert.ok(
      final({
        ...saved,
        publicationVerification: {
          ...verification,
          pages: pages.map((p) =>
            p.edition === "zh-cn" ? { ...p, publicLanguage: language } : p,
          ),
        },
      }),
      language,
    );
  }
  for (const language of [
    "zh-Hant",
    "zh-TW",
    "zh-Hant-CN",
    "zh-SG",
    "ja",
    "",
    undefined,
    "invalid_tag",
  ]) {
    assert.equal(
      final({
        ...saved,
        publicationVerification: {
          ...verification,
          pages: pages.map((p) =>
            p.edition === "zh-cn" ? { ...p, publicLanguage: language } : p,
          ),
        },
      }),
      null,
      String(language),
    );
  }
  for (const change of [
    { publicationVerification: { ...verification, pages: pages.slice(0, 1) } },
    {
      publicationVerification: {
        ...verification,
        pages: pages.map((p) => ({ ...p, edition: "en" })),
      },
    },
    {
      publicationVerification: {
        ...verification,
        pages: pages.map((p) => ({ ...p, publicLanguage: "de" })),
      },
    },
    {
      publicationVerification: {
        ...verification,
        pages: pages.map((p) => ({ ...p, sourceSha256: "b".repeat(64) })),
      },
    },
    {
      publicationSubmissions: {
        story: { ...receipt, reviewedPath: "other.json" },
      },
    },
    {
      publicationSubmissions: {
        story: receipt,
        other: { state: "unconfirmed" },
      },
    },
    { steering: [{ content: "还要交付报告" }] },
    {
      protocol: [
        { role: "user", content: "用户补充/纠正：稍后再结束。" },
        ...saved.protocol,
      ],
    },
    { goal: goal + "然后发送报告。" },
    { goal: "每个站各一篇，" + goal },
    { conversationId: "group:elsewhere" },
  ])
    assert.equal(final({ ...saved, ...change }), null, JSON.stringify(change));
  f.store.put("contentReviews", { ...review, rootId: "unrelated" });
  assert.equal(final(saved), null);
  f.store.put("contentReviews", review);
  const originalCall = f.store.call(callId);
  f.store.saveCall({ ...originalCall, args: { ...args, finishTask: true } });
  const amended = {
    ...saved,
    protocol: [
      { role: "user", content: "用户补充/纠正：请继续处理。" },
      ...saved.protocol,
    ],
  };
  assert.ok(final(amended));
  assert.equal(
    final({ ...amended, steering: [{ content: "先别结束" }] }),
    null,
  );
  assert.equal(final({ ...amended, teamInbox: ["new-message"] }), null);
  assert.equal(
    final({
      ...amended,
      publicationSubmissions: {
        story: { ...receipt, reviewedPath: "other.json" },
      },
    }),
    null,
    "Explicit finishTask after a correction still requires the final signed files",
  );
  f.store.saveCall(originalCall);
  assert.equal(
    deliverOnVerification({
      ...saved,
      goal: "发布一篇；不要在公开页面核验通过后直接交付。",
    }),
    false,
  );
  const inspector = f.runtime.saveBot({
    name: "表单助手",
    role: "编辑后台表单只读核查",
  });
  const preparation = () => {
    const child = f.runtime.enqueue({
      botId: inspector.id,
      parentId: task.id,
      source: "delegation",
      goal: "只读检查当前表单字段",
    });
    return f.store.patch("tasks", child.id, {
      rootId: task.id,
      botWorkspaceId: saved.botWorkspaceId,
      knowledgeContext: saved.knowledgeContext,
      status: "paused",
      pauseReason: "handoff",
      stageDelivery: {
        ref: "context:12345",
        content: "当前表单字段已交回，未测试其它功能。",
        artifacts: [],
      },
    });
  };
  for (const change of [
    { status: "running" },
    { pauseReason: "user" },
    { attentionCall: "uncertain" },
    { contentReviewRequestId: "formal-review" },
    { pausedByParent: task.id },
    { stageDelivery: { ref: "context:12345", artifacts: [{ id: "file" }] } },
  ]) {
    const child = preparation();
    f.store.patch("tasks", child.id, change);
    f.runtime.deliveries.retireVerifiedPreparation(saved, assistant);
    assert.notEqual(
      f.store.get("tasks", child.id).status,
      "cancelled",
      JSON.stringify(change),
    );
    f.store.patch("tasks", child.id, { agentResultCollected: true });
  }
  const modified = preparation();
  f.store.saveCall({
    id: "modified-file",
    taskId: modified.id,
    status: "done",
    name: "file_write",
    args: { path: "a.md" },
  });
  f.runtime.deliveries.retireVerifiedPreparation(saved, assistant);
  assert.equal(f.store.get("tasks", modified.id).status, "paused");
  f.store.patch("tasks", modified.id, { agentResultCollected: true });
  const prepared = preparation();
  f.store.saveCall({
    id: "checked-form",
    taskId: prepared.id,
    status: "done",
    name: "browser_read",
    args: { pageId: "page" },
  });
  f.runtime.deliveries.retireVerifiedPreparation(
    { ...saved, publicationVerification: { ...verification, passed: false } },
    assistant,
  );
  assert.equal(f.store.get("tasks", prepared.id).status, "paused");
  await f.restart();
  await f.runtime.run(task.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  assert.equal(turns, 0);
  assert.match(f.store.get("tasks", task.id).result, /\/zh-cn\/story/);
  assert.equal(f.store.get("tasks", prepared.id).status, "cancelled");
  assert.equal(f.store.get("tasks", prepared.id).agentResultCollected, true);
  assert.equal(
    f.store.get("tasks", prepared.id).stageDelivery.content,
    prepared.stageDelivery.content,
  );
});

test("auxiliary editor inspection has a short research phase without limiting requested audits or manuscript research", (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://site.example",
    goal: "自主写作并发布一篇文章",
  });
  const worker = f.runtime.saveBot({
    name: "准备",
    role: "编辑后台表单只读核查",
  });
  const work = f.runtime.enqueue({
    botId: worker.id,
    parentId: root.id,
    source: "delegation",
    goal: "检查字段",
  });
  const child = f.store.patch("tasks", work.id, {
    rootId: root.id,
    botWorkspaceId: root.botWorkspaceId,
    knowledgeContext: root.knowledgeContext,
    deliveryFlow: { queries: 8 },
  });
  assert.equal(sitePreparationTask(child, f.store), true);
  assert.equal(f.runtime.deliveries.review(child), true);
  assert.equal(
    f.runtime.deliveries.review({ ...child, deliveryFlow: { queries: 7 } }),
    false,
  );
  f.store.patch("tasks", root.id, { goal: root.goal + "，同时完成网站审计" });
  assert.equal(f.runtime.deliveries.review(child), false);
  f.store.patch("tasks", root.id, { goal: root.goal });
  assert.equal(
    f.runtime.deliveries.review({ ...child, contentReviewRequestId: "review" }),
    false,
  );
  f.runtime.saveBot({ id: worker.id, role: "三语写作作者" });
  assert.equal(f.runtime.deliveries.review(child), false);
});

test("a blocked or already collected child does not repeatedly wake a mixed wait for another worker", (t) => {
  const { runtime } = controlFixture(t);
  const d = runtime.deliveries,
    parent = { id: "parent", waitNotices: {} };
  const blocked = {
    id: "blocked",
    parentId: parent.id,
    status: "paused",
    pauseReason: "handoff",
  };
  const ended = {
    id: "ended",
    parentId: parent.id,
    status: "cancelled",
    agentResultCollected: true,
  };
  const running = { id: "live", parentId: parent.id, status: "running" };
  assert.ok(d.ready(parent, [blocked, ended, running]));
  parent.waitNotices = Object.fromEntries(
    [blocked, ended].map((t) => [t.id, d.notice(t)]),
  );
  assert.equal(d.ready(parent, [blocked, ended, running]), false);
  const finished = {
    ...ended,
    status: "completed",
    stageDelivery: { id: "v1", ref: "context:15" },
  };
  assert.equal(d.ready(parent, [finished, running]), false);
  const legacy = {
    waitNotices: { ended: hash({ delivery: "v1", status: null }) },
  };
  assert.ok(d.receivedStage(legacy, finished));
  assert.equal(
    d.receivedStage(legacy, {
      ...finished,
      stageDelivery: { id: "v2", ref: "context:19" },
    }),
    false,
  );
  assert.ok(d.ready(parent, [blocked, ended]));
  assert.ok(
    d.ready(parent, [blocked, ended, { ...running, status: "completed" }]),
  );
  assert.ok(
    d.ready({ ...parent, teamInbox: ["message"] }, [blocked, ended, running]),
  );
});

test("old automatic waits and sent messages retain who, what, and which result, without replaying the full exchange", () => {
  const protocol = [];
  const add = (name, args, result, internal = false) => {
    const id = String(protocol.length + 1);
    protocol.push(
      {
        role: "assistant",
        _contextId: +id,
        _internal: internal,
        reasoning_content: "old thought ".repeat(400),
        tool_calls: [
          { id, function: { name, arguments: JSON.stringify(args) } },
        ],
      },
      {
        role: "tool",
        _contextId: +id + 1,
        tool_call_id: id,
        _toolName: name,
        content: JSON.stringify(result),
      },
    );
  };
  add(
    "send_task_message",
    {
      taskId: "child-A",
      message: "fix the date" + " old rationale".repeat(1000),
    },
    { messageId: "sent-1", taskId: "child-A" },
  );
  add(
    "wait_for_tasks",
    {},
    [
      {
        id: "child-A",
        status: "completed",
        result: "delivered " + "large prior report".repeat(1000),
        artifacts: [
          { id: "final-A", path: "article.json", sha256: "a".repeat(64) },
        ],
      },
    ],
    true,
  );
  add("file_list", {}, { entries: ["last"] });
  const original = JSON.stringify(protocol);
  const wire = JSON.stringify(executionReceipts(protocol, 1, undefined, true));
  for (const value of [
    "child-A",
    "sent-1",
    "fix the date",
    "final-A",
    "context:4",
    "last",
  ])
    assert.ok(wire.includes(value), value);
  assert.ok(!wire.includes("large prior report".repeat(100)));
  assert.ok(!wire.includes("old rationale".repeat(100)));
  assert.equal(JSON.stringify(protocol), original);
  assert.ok(
    JSON.stringify(executionReceipts(protocol, 1, undefined, false)).includes(
      "large prior report".repeat(100),
    ),
  );
});
