import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { controlFixture as baseControlFixture } from "./control-fixture.mjs";
import { automaticEditorialTask } from "../server/editorial-handoff.mjs";
import { taskToolCatalog } from "../server/model-tool-scope.mjs";
import {
  editorialRole,
  editorialInstructions,
} from "../server/work-instructions.mjs";

const goal =
  "自主派活，选题并发布一篇新文章。独立审核最终稿，有问题交回原作者修正。公开页面核验通过后直接交付链接。";

// Exercise the already-persisted v1 handoff/revision protocol across upgrades.
// New observed-site contracts and native translation dispatch are exercised in
// workflow-foundation.test.mjs. Do not silently migrate an in-flight task.
function controlFixture(t, options = {}) {
  const f = baseControlFixture(t, options);
  const enqueue = f.runtime.enqueue.bind(f.runtime);
  f.runtime.enqueue = (args) => {
    const task = enqueue(args);
    if (!args.parentId && task.executionVersion === 2)
      return f.store.patch("tasks", task.id, {
        executionVersion: 1,
        workProtocol: undefined,
      });
    return task;
  };
  return f;
}

test("mentioning an author in a picture helper role does not create a second manuscript author", () => {
  const role = (text) =>
    editorialRole(
      { parentId: "root", source: "temporary-agent", agent: { role: text } },
      {},
    );
  for (const text of [
    "按作者给定的画面描述调用媒体 API 生成一篇新文章的中国古典风格配图",
    "Image assistant for the writer",
    "image prompt writer",
    "图片生成与原始文件交付",
  ])
    assert.equal(role(text), undefined, text);
  for (const text of [
    "oldchinalove.com 三语稿件作者：查重选题、资料核对、写作并落盘 JSON",
    "写作与配图",
    "作者兼插画",
    "Article writer and illustrator",
  ])
    assert.equal(role(text), "writer", text);
});
async function fixture(t, options = {}) {
  const f = controlFixture(t, options);
  f.runtime.saveBot({ id: f.bot.id, teamManagement: "enabled" });
  f.rootTask = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal,
  });
  const reviewer = await f.exec(f.rootTask, "create_bot", {
    name: "独立审核",
    role: "文章审核",
    keywords: ["审核"],
  });
  assert(reviewer.botId, JSON.stringify(reviewer));
  f.runtime.saveBot({ id: f.bot.id, reviewerId: reviewer.botId });
  f.reviewerId = reviewer.botId;
  const created = await f.exec(f.rootTask, "spawn_agent", {
    name: "作者",
    role: "文章写作",
    task: "写入 article.json 并交付",
  });
  f.author = f.store.get("tasks", created.taskId);
  f.draft = await f.exec(f.author, "file_write", {
    path: "article.json",
    expectedHash: "",
    content: JSON.stringify({
      slug: "sample",
      en: { title: "Sample", body: "Old fact." },
    }),
  });
  assert(f.draft.sha256, JSON.stringify(f.draft));
  f.finish = (task, result = "已交付") =>
    f.store.patch("tasks", task.id, {
      status: "completed",
      result,
      completedAt: new Date().toISOString(),
    });
  f.finish(f.author);
  await f.exec(f.rootTask, "wait_for_tasks", { taskIds: [f.author.id] });
  f.fresh = () => f.store.get("tasks", f.rootTask.id);
  f.run = () => f.runtime.run(f.rootTask.id, new AbortController().signal);
  f.requests = () => f.store.all("contentReviewRequests");
  f.verdict = async (request, changes) => {
    const child = f.store.get("tasks", request.childId);
    await f.exec(child, "file_read", {
      path: "article.json",
      jsonPointers: ["/en/body"],
    });
    const reviewed = await f.exec(child, "submit_content_review", {
      files: request.files,
      summary: changes ? "须改事实" : "修改已核对",
      findings: changes
        ? [
            {
              id: "F1",
              category: "fact",
              level: "blocking",
              observed: "Old fact 不正确",
              evidence: "/en/body",
              requestedChange: "将 Old fact. 改为 Verified fact.",
            },
          ]
        : [],
      ...(request.previousReviewId
        ? {
            previousReviewId: request.previousReviewId,
            resolutions: [
              { id: "F1", evidence: "/en/body 现在为 Verified fact." },
            ],
          }
        : {}),
    });
    assert(reviewed.id, JSON.stringify(reviewed));
    f.finish(child, reviewed.summary);
    return reviewed;
  };
  return f;
}

test("author handoff immediately reviews, returns changes to the original author's continuation, and rereviews across restart without coordinator model turns", async (t) => {
  let models = 0;
  const f = await fixture(t, {
    complete: async (_bot, messages, tools) => {
      models++;
      assert(tools.some((s) => s.function.name === "browser_fill_from_file"));
      assert(!JSON.stringify(messages).includes('"_editorial"'));
      return {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "end-fixture",
            type: "function",
            function: {
              name: "ask_user",
              arguments: JSON.stringify({
                question: "测试止于真实工具交接，不访问网站",
              }),
            },
          },
        ],
      };
    },
  });
  await f.run();
  assert.equal(models, 0);
  assert.equal(f.fresh().status, "waiting_children");
  assert.equal(f.requests().length, 1);
  const initial = f.requests()[0];
  assert.equal(initial.files[0].sha256, f.draft.sha256);
  assert.equal(initial.criteria, goal);
  await f.run(); // A waiting parent cannot create a second request.
  assert.equal(f.requests().length, 1);
  const failed = await f.verdict(initial, true);
  await f.restart();
  await f.run();
  assert.equal(models, 0);
  assert.equal(f.fresh().status, "waiting_children");
  const revision = f.store
    .all("tasks")
    .find((r) => r.followsTaskId === f.author.id);
  assert(revision);
  assert.equal(revision.parentId, f.rootTask.id);
  assert.match(revision.goal, /Old fact 不正确/);
  assert.equal(
    revision.inputArtifacts.find((a) => a.path === "article.json").sha256,
    f.draft.sha256,
  );
  const edited = await f.exec(revision, "file_write", {
    path: "article.json",
    expectedHash: f.draft.sha256,
    jsonEdits: [{ pointer: "/en/body", value: "Verified fact." }],
  });
  assert(
    edited.sha256 && edited.sha256 !== f.draft.sha256,
    JSON.stringify(edited),
  );
  f.finish(revision);
  await f.run();
  assert.equal(models, 0);
  const second = f.requests().at(-1);
  assert.equal(f.requests().length, 2);
  assert.equal(second.previousReviewId, failed.id);
  assert.equal(second.reviewerId, initial.reviewerId);
  assert.equal(second.files[0].sha256, edited.sha256);
  await f.verdict(second, false);
  await f.run();
  assert.equal(
    models,
    1,
    "only the publication decision needs a main Bot call",
  );
  assert.equal(f.fresh().status, "waiting_user");
  assert.equal(f.requests().length, 2);
});

test("catalog and execution prevent bypassing pending review with enabled tools, reads or main-Bot edits", async (t) => {
  const f = await fixture(t);
  await f.exec(f.rootTask, "create_bot", {
    name: "第二审核员",
    role: "文章审核",
  });
  f.store.patch("bots", f.bot.id, { reviewerId: null });
  f.store.patch("tasks", f.rootTask.id, {
    enabledToolNames: ["browser_open", "file_read", "file_write"],
  });
  const task = f.fresh();
  assert.equal(
    f.runtime.editorial.next(task),
    undefined,
    "ambiguous reviewer selection remains a model decision",
  );
  const tools = [...f.runtime.tools.values()];
  const catalog = taskToolCatalog(
    tools,
    f.runtime.getBot(f.bot.id),
    task,
    () => [],
    f.runtime.editorial.state(task).phase,
  );
  assert.equal(catalog.phase, "review");
  for (const name of [
    "browser_open",
    "file_read",
    "file_write",
    "enable_task_tools",
  ]) {
    assert(!catalog.active.some((t) => t.name === name), name);
  }
  const blocked = await f.exec(task, "file_write", {
    path: "article.json",
    expectedHash: f.draft.sha256,
    content: "overwritten",
  });
  assert.equal(blocked.notExecuted, true);
  assert.match(blocked.error, /先 request_content_review/);
  const explicit = await f.exec(task, "request_content_review", {
    reviewerId: f.reviewerId,
    files: [{ path: "article.json", sha256: f.draft.sha256 }],
    criteria: goal,
  });
  assert(explicit.requestId, JSON.stringify(explicit));
});

test("a unique independent workspace reviewer is selected without a model round or changing Bot settings", async (t) => {
  const f = await fixture(t);
  f.store.patch("bots", f.bot.id, { reviewerId: null });
  const next = f.runtime.editorial.next(f.fresh());
  assert.equal(next.tool_calls[0].function.name, "request_content_review");
  assert.equal(
    JSON.parse(next.tool_calls[0].function.arguments).reviewerId,
    f.reviewerId,
  );
  await f.run();
  assert.equal(f.requests().length, 1);
  assert.equal(f.requests()[0].reviewerId, f.reviewerId);
  assert.equal(f.store.get("bots", f.bot.id).reviewerId, null);
  assert.equal(f.fresh().status, "waiting_children");
});

test("partial multilingual author delivery leaves translation available, then submits only the completed version", async (t) => {
  const f = await fixture(t);
  f.store.patch("tasks", f.rootTask.id, { goal: goal + "按七语种完成。" });
  const partial = await f.exec(f.author, "file_write", {
    path: "article.json",
    expectedHash: f.draft.sha256,
    content: JSON.stringify({
      slug: "sample",
      en: { body: "Full source text" },
      "zh-cn": { body: "" },
      ja: { body: "" },
    }),
  });
  assert(partial.sha256, JSON.stringify(partial));
  const state = f.runtime.editorial.state(f.fresh());
  assert.equal(state.phase, "assemble");
  assert.equal(f.runtime.editorial.next(f.fresh()), undefined);
  const savedPartial = f.store.get("artifacts", partial.id);
  assert(savedPartial);
  f.store.patch("artifacts", savedPartial.id, { manuscriptBodies: [] });
  assert.equal(
    f.runtime.editorial.state(f.fresh()).phase,
    "assemble",
    "legacy metadata cannot establish seven completed languages",
  );
  f.store.patch("artifacts", savedPartial.id, {
    manuscriptBodies: savedPartial.manuscriptBodies,
  });
  const catalog = taskToolCatalog(
    [...f.runtime.tools.values()],
    f.runtime.getBot(f.bot.id),
    f.fresh(),
    () => [],
    state.phase,
  );
  assert(catalog.active.some((t) => t.name === "delegate_task"));
  assert.equal(
    f.runtime.editorial.guard(f.fresh(), "delegate_task", {
      botId: f.reviewerId,
      task: "译写剩余语种",
    }),
    undefined,
  );
  const complete = await f.exec(f.author, "file_write", {
    path: "article.json",
    expectedHash: partial.sha256,
    content: JSON.stringify({
      slug: "sample",
      ...Object.fromEntries(
        ["en", "zh-cn", "zh-tw", "ja", "fr", "de", "es"].map((l) => [
          l,
          { body: "Completed edition " + l },
        ]),
      ),
    }),
  });
  assert(complete.sha256, JSON.stringify(complete));
  assert.equal(f.runtime.editorial.state(f.fresh()).phase, "review");
  await f.run();
  assert.equal(f.requests().length, 1);
  assert.equal(f.requests()[0].files[0].sha256, complete.sha256);
});

test("changed files fail normal version checks once instead of triggering automatic repeated review", async (t) => {
  const f = await fixture(t);
  writeFileSync(
    path.join(f.runtime.workspace, "article.json"),
    "different bytes",
  );
  const next = f.runtime.editorial.next(f.fresh());
  const call = next.tool_calls[0];
  const result = await f.exec(
    f.fresh(),
    call.function.name,
    JSON.parse(call.function.arguments),
    call.id,
  );
  assert(result.error, JSON.stringify(result));
  assert.equal(f.requests().length, 0);
  assert.equal(f.runtime.editorial.next(f.fresh()), undefined);
  assert.equal(f.runtime.editorial.state(f.fresh()).phase, "review_recovery");
  assert.equal(
    f.runtime.editorial.guard(f.fresh(), "file_read", {}),
    undefined,
  );
  assert.match(
    f.runtime.editorial.guard(f.fresh(), "browser_open", {}),
    /审核/,
  );
});

test("a coordinator correction after review is reviewed at its new hash, never sent back to the obsolete author version", async (t) => {
  const f = await fixture(t);
  await f.run();
  const first = f.requests()[0];
  await f.verdict(first, false);
  await f.exec(f.fresh(), "wait_for_tasks", { taskIds: [first.childId] });
  assert.equal(f.runtime.editorial.state(f.fresh()).phase, "publish");
  const edited = await f.exec(f.fresh(), "file_write", {
    path: "./article.json",
    expectedHash: f.draft.sha256,
    jsonEdits: [{ pointer: "/en/title", value: "Short title" }],
  });
  assert(edited.sha256, JSON.stringify(edited));
  const state = f.runtime.editorial.state(f.fresh());
  assert.equal(state.phase, "review");
  assert.equal(state.artifact.sha256, edited.sha256);
  await f.run();
  const second = f.requests().at(-1);
  assert.equal(f.requests().length, 2);
  assert.equal(second.files[0].sha256, edited.sha256);
  assert.equal(second.reviewerId, first.reviewerId);
  await f.verdict(second, false);
  await f.exec(f.fresh(), "wait_for_tasks", { taskIds: [second.childId] });
  await f.restart();
  assert.equal(f.runtime.editorial.state(f.fresh()).phase, "publish");
  assert.equal(f.runtime.editorial.next(f.fresh()), undefined);
  assert.equal(
    f.runtime.editorial.guard(f.fresh(), "browser_fill_from_file", {}),
    undefined,
  );
  assert.equal(f.requests().length, 2);
});

test("foreign, external and differently named artifacts cannot replace a manuscript's current version", async (t) => {
  const f = await fixture(t);
  const initial = f.runtime.editorial.state(f.fresh()).artifact;
  for (const [index, changes] of [
    { taskId: "other-root" },
    { workspace: path.join(f.runtime.workspace, "other") },
    { external: true },
    { path: "other.json" },
  ].entries()) {
    f.store.put("artifacts", {
      ...initial,
      id: "foreign-" + index,
      taskId: f.rootTask.id,
      sha256: "e".repeat(64),
      ...changes,
    });
    assert.equal(
      f.runtime.editorial.state(f.fresh()).artifact.sha256,
      initial.sha256,
    );
  }
});

test("unavailable tools, an already issued native call, and a paused reviewer cannot cause automatic retry loops", async (t) => {
  const f = await fixture(t);
  const tool = f.runtime.tools.get("request_content_review");
  const available = tool.available;
  tool.available = () => false;
  assert.equal(f.runtime.editorial.next(f.fresh()), undefined);
  tool.available = available;
  const pending = f.runtime.editorial.next(f.fresh());
  assert(pending);
  assert.equal(
    f.runtime.editorial.next({ ...f.fresh(), protocol: [pending] }),
    undefined,
  );
  const smallCatalog = taskToolCatalog(
    [f.runtime.tools.get("file_write"), f.runtime.tools.get("ask_user")],
    f.bot,
    f.fresh(),
    () => [],
    "review",
  );
  assert.deepEqual(
    smallCatalog.active.map((t) => t.name),
    ["ask_user"],
  );
  await f.run();
  const request = f.requests()[0];
  f.store.patch("tasks", request.childId, { status: "paused" });
  assert.equal(f.runtime.editorial.next(f.fresh()), undefined);
  assert.equal(f.store.get("tasks", request.childId).status, "paused");
});

test("user corrections, manual review, group work, foreign workspaces and ambiguous authors do not take the automatic route", async (t) => {
  const f = await fixture(t),
    original = f.fresh();
  for (const changes of [
    { steering: [{ content: "先别审核" }] },
    { teamInbox: ["unread"] },
    { goal: goal + "先让我确认。" },
    { conversationId: "group:other" },
    { knowledgeContext: { ...original.knowledgeContext, groupId: "other" } },
    { goal: goal + "先上传到后台，然后送审。" },
    { goal: goal + "不用独立审核。" },
    { goal: goal + "然后再发一篇。" },
    { protocol: [{ role: "user", content: "用户补充/纠正：不要发布" }] },
    { goal: "审核一份程序，不发布文章" },
  ]) {
    assert.equal(automaticEditorialTask({ ...original, ...changes }), false);
    assert.equal(
      f.runtime.editorial.next({ ...original, ...changes }),
      undefined,
    );
  }
  f.store.patch("tasks", f.author.id, { botWorkspaceId: "other-workspace" });
  assert.equal(f.runtime.editorial.state(original), undefined);
  f.store.patch("tasks", f.author.id, {
    botWorkspaceId: original.botWorkspaceId,
  });
  const extra = await f.exec(original, "spawn_agent", {
    name: "第二作者",
    role: "写作",
    task: "第二份稿件",
  });
  // This direct call is deliberately blocked at a known handoff; no new branch.
  assert.equal(extra.notExecuted, true);
  f.store.put("tasks", {
    ...f.author,
    id: "second-writer",
    status: "completed",
    agentResultCollected: true,
  });
  assert.equal(f.runtime.editorial.state(original), undefined);
});

test("a collected picture helper cannot disable immediate review of the actual author's draft", async (t) => {
  const f = await fixture(t);
  const helper = f.runtime.agents.spawn(
    {
      name: "配图",
      role: "按作者给定的画面描述生成文章配图",
      task: "生成已定题配图",
    },
    {
      task: f.fresh(),
      bot: f.runtime.getBot(f.rootTask.botId),
      signal: new AbortController().signal,
      callId: "image-helper",
    },
  );
  f.finish(f.store.get("tasks", helper.taskId));
  await f.exec(f.fresh(), "wait_for_tasks", { taskIds: [helper.taskId] });
  const state = f.runtime.editorial.state(f.fresh());
  assert.equal(state.phase, "review");
  assert.equal(state.author.id, f.author.id);
  assert.equal(
    f.runtime.editorial.next(f.fresh()).tool_calls[0].function.name,
    "request_content_review",
  );
});

test("a speculative backup image branch is rejected without billing, while an explicitly requested backup is allowed", async (t) => {
  const f = await fixture(t);
  const args = {
    name: "备用配图",
    role: "按作者给定画面生成配图",
    task: "作者还在选题；未收到描述时先生成一张备用图。",
  };
  const before = f.store.all("agents").length;
  const refused = await f.exec(f.fresh(), "spawn_agent", args);
  assert.match(refused.error, /未创建提前生成备用图/);
  assert.equal(f.store.all("agents").length, before);
  assert.equal(f.store.all("approvals").length, 0);
  const requested = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal: goal + "另外准备一张备用图。",
  });
  const allowed = await f.exec(requested, "spawn_agent", args);
  assert.ok(allowed.taskId, JSON.stringify(allowed));
});

test("a non-vision article reviewer cannot open a picture viewer and mistake it for model image input", async (t) => {
  const f = await fixture(t);
  const req = await f.exec(f.fresh(), "request_content_review", {
    files: [{ path: f.draft.path, sha256: f.draft.sha256 }],
    criteria: "审核稿件",
  });
  const child = f.store.get("tasks", req.taskId);
  assert.equal(child.articleReview, true);
  const result = await f.exec(child, "terminal_run", {
    command: 'Start-Process "cover.jpg"',
    purpose: "打开图片以目视核对其内容",
  });
  assert.equal(result.notExecuted, true);
  assert.match(result.error, /没有视觉输入/);
  assert.equal(f.store.all("approvals").length, 0);
  assert.match(
    editorialInstructions("reviewer", { vision: false }),
    /不能声称已看图/,
  );
  assert.match(
    editorialInstructions("reviewer", { vision: true }),
    /使用 image_read/,
  );
});

test("a routine single-article dispatch assigns cover responsibility and parks the coordinator without another model turn", async (t) => {
  let models = 0;
  const f = controlFixture(t, {
    complete: async () => {
      models++;
      throw Error("unexpected coordinator model turn");
    },
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal: goal + "附本篇新生成配图。",
  });
  const args = {
    name: "作者",
    role: "文章作者",
    task: "写作 article.json；不要生成图片，只提供 image-brief 给另外的助手。",
    waitForResult: false,
  };
  const c = {
    id: "assign-writer",
    type: "function",
    function: { name: "spawn_agent", arguments: JSON.stringify(args) },
  };
  f.runtime.contexts.append(root.id, [
    { role: "assistant", content: null, tool_calls: [c] },
  ]);
  const writer = await f.exec(root, "spawn_agent", args, c.id);
  assert.ok(writer.taskId, JSON.stringify(writer));
  assert.match(
    f.store.get("tasks", writer.taskId).goal,
    /稿件与新配图由当前作者一起交付/,
  );
  const extra = await f.exec(root, "spawn_agent", {
    name: "配图",
    role: "图片生成助手",
    task: "等待作者 image-brief.md 再生成图片",
  });
  assert.match(extra.error, /未创建普通配图助手/);
  assert.equal(f.store.all("agents").length, 1);
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(models, 0);
  assert.equal(f.store.get("tasks", root.id).status, "waiting_children");
  assert.deepEqual(f.store.get("tasks", root.id).waitingChildren, [
    writer.taskId,
  ]);
  assert.equal(f.store.all("approvals").length, 0);
  await f.restart();
  assert.equal(f.store.get("tasks", root.id).status, "waiting_children");
  assert.equal(f.store.all("agents").length, 1);
});

test("a replacement author takes cover responsibility from a failed or cancelled author, while translators keep the new owner", async (t) => {
  for (const status of ["failed", "cancelled"]) {
    const f = controlFixture(t);
    const root = f.runtime.enqueue({
      botId: f.bot.id,
      siteOrigin: "https://example.test",
      goal: goal + "附本篇新生成配图。",
    });
    const first = await f.exec(root, "spawn_agent", {
      name: "初始作者",
      role: "文章作者",
      task: "写入 old/article.json 并生成本篇配图。",
      waitForResult: false,
    });
    assert(first.taskId, JSON.stringify(first));
    f.store.patch("tasks", first.taskId, { status });
    const replacement = await f.exec(root, "spawn_agent", {
      name: "替补作者",
      role: "文章作者",
      task: "重新选题，写入 new/article.json 并交付。",
      waitForResult: false,
    });
    assert(replacement.taskId, JSON.stringify(replacement));
    const assignment = f.store.get("tasks", replacement.taskId).goal;
    assert.match(assignment, /稿件与新配图由当前作者一起交付/);
    assert(!assignment.includes(`首位作者任务 ${first.taskId}`), status);
    for (const nextStatus of ["running", "completed"]) {
      f.store.patch("tasks", replacement.taskId, { status: nextStatus });
      const translation = f.runtime.editorial.assignment(
        root,
        "文章作者兼多语翻译",
        "把已交稿的正文翻译为日语。",
      );
      assert(
        translation.includes(`首位作者任务 ${replacement.taskId}`),
        nextStatus,
      );
      assert(!translation.includes(`首位作者任务 ${first.taskId}`));
      assert.doesNotMatch(translation, /稿件与新配图由当前作者一起交付/);
    }
    assert.equal(f.store.all("approvals").length, 0);
  }
});

test("parallel translators park the coordinator after the original author has finished", async (t) => {
  let models = 0;
  const f = controlFixture(t, {
    complete: async () => {
      models++;
      throw Error("unexpected coordinator turn");
    },
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal: goal + "按七语种完成。",
  });
  const original = await f.exec(root, "spawn_agent", {
    name: "作者",
    role: "文章作者",
    task: "写作英文主稿",
  });
  f.store.patch("tasks", original.taskId, {
    status: "completed",
    agentResultCollected: true,
    result: "英文主稿已交付",
  });
  const calls = ["中文", "日法德西"].map((language, i) => ({
    id: `translator-${i}`,
    type: "function",
    function: {
      name: "spawn_agent",
      arguments: JSON.stringify({
        name: language,
        role: "文章翻译",
        task: `翻译${language}稿件`,
        waitForResult: false,
      }),
    },
  }));
  f.runtime.contexts.append(root.id, [
    { role: "assistant", content: null, tool_calls: calls },
  ]);
  const children = [];
  for (const c of calls) {
    const child = await f.exec(
      root,
      "spawn_agent",
      JSON.parse(c.function.arguments),
      c.id,
    );
    assert(child.taskId, JSON.stringify(child));
    children.push(child.taskId);
  }
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(models, 0);
  assert.equal(f.store.get("tasks", root.id).status, "waiting_children");
  assert.deepEqual(
    f.store.get("tasks", root.id).waitingChildren.toSorted(),
    children.toSorted(),
  );
  assert.equal(
    f.store.calls(root.id).filter((c) => c.name === "wait_for_tasks").length,
    1,
  );
  await f.restart();
  assert.equal(f.store.get("tasks", root.id).status, "waiting_children");
  assert.equal(
    f.store.calls(root.id).filter((c) => c.name === "wait_for_tasks").length,
    1,
  );
});

test("completed language files enter one exact-version review without coordinator rereads", async (t) => {
  const f = await fixture(t, {
    complete: async () => {
      throw Error("unexpected coordinator model call");
    },
  });
  f.store.patch("tasks", f.rootTask.id, { goal: goal + "按三语完成。" });
  const translator = await f.exec(f.fresh(), "spawn_agent", {
    name: "译者",
    role: "文章翻译",
    task: "交付 zh.json 和 ja.json",
  });
  const translation = f.store.get("tasks", translator.taskId);
  const zh = await f.exec(translation, "file_write", {
    path: "zh.json",
    expectedHash: "",
    content: '{"zh":{"body":"中文译文"}}',
  });
  assert.equal(
    f.runtime.editorial.state(f.fresh()).phase,
    "assemble",
    "running or incomplete editions are not sent to review",
  );
  const ja = await f.exec(translation, "file_write", {
    path: "ja.json",
    expectedHash: "",
    content: '{"ja":{"body":"日本語訳"}}',
  });
  f.finish(translation);
  await f.exec(f.fresh(), "wait_for_tasks", { taskIds: [translation.id] });
  const state = f.runtime.editorial.state(f.fresh());
  assert.equal(state.phase, "review");
  assert.deepEqual(
    state.artifacts.map((a) => a.sha256).sort(),
    [f.draft.sha256, zh.sha256, ja.sha256].sort(),
  );
  await f.run();
  assert.equal(f.fresh().status, "waiting_children");
  assert.equal(f.requests().length, 1);
  const request = f.requests()[0];
  assert.equal(request.files.length, 3);
  await f.restart();
  assert.equal(f.requests().length, 1);
  assert.equal(f.runtime.editorial.state(f.fresh()).phase, "review_wait");
  const reviewTask = f.store.get("tasks", request.childId);
  for (const file of request.files)
    await f.exec(reviewTask, "file_read", { path: file.path });
  const verdict = await f.exec(reviewTask, "submit_content_review", {
    files: request.files,
    summary: "三份文件已核对，正文与来源一致",
    findings: [],
  });
  assert.equal(verdict.verdict, "pass", JSON.stringify(verdict));
  f.finish(reviewTask);
  await f.exec(f.fresh(), "wait_for_tasks", { taskIds: [reviewTask.id] });
  assert.equal(f.runtime.editorial.state(f.fresh()).phase, "publish");
  assert.equal(
    f.runtime.editorial.next(f.fresh()),
    undefined,
    "same versions are not sent again",
  );
  assert.equal(
    f.store.calls(f.rootTask.id).filter((c) => c.name === "file_read").length,
    0,
  );
});

test("a multilingual review returns affected files to their own translator and rechecks current versions", async (t) => {
  const f = await fixture(t);
  f.store.patch("tasks", f.rootTask.id, { goal: goal + "按三语完成。" });
  const bot = await f.exec(f.fresh(), "create_bot", {
    name: "译者",
    role: "文章翻译",
    keywords: ["翻译"],
  });
  const created = await f.exec(f.fresh(), "delegate_task", {
    botId: bot.botId,
    task: "交付 zh.json 和 ja.json",
  });
  const translator = f.store.get("tasks", created.taskId);
  const zh = await f.exec(translator, "file_write", {
    path: "zh.json",
    expectedHash: "",
    content: '{"zh":{"body":"中文"}}',
  });
  const ja = await f.exec(translator, "file_write", {
    path: "ja.json",
    expectedHash: "",
    content: '{"ja":{"body":"Wrong translation"}}',
  });
  f.finish(translator);
  await f.exec(f.fresh(), "wait_for_tasks", { taskIds: [translator.id] });
  await f.run();
  const request = f.requests()[0],
    reviewer = f.store.get("tasks", request.childId);
  for (const file of request.files)
    await f.exec(reviewer, "file_read", { path: file.path });
  const verdict = await f.exec(reviewer, "submit_content_review", {
    files: request.files,
    summary: "日语有误",
    findings: [
      {
        id: "JA1",
        level: "blocking",
        category: "translation",
        observed: "日语正文为英文",
        evidence: "ja.json /ja/body = Wrong translation",
        requestedChange: "改成对应日语",
      },
    ],
  });
  assert.equal(verdict.verdict, "changes_requested");
  f.finish(reviewer);
  await f.exec(f.fresh(), "wait_for_tasks", { taskIds: [reviewer.id] });
  assert.equal(f.runtime.editorial.state(f.fresh()).phase, "multi_revise");
  assert.equal(
    f.runtime.editorial.next(f.fresh()),
    undefined,
    "never revise translations through the first author automatically",
  );
  const revision = await f.exec(f.fresh(), "send_task_message", {
    taskId: translator.id,
    content: "修改 JA1，只改 ja.json 的英文为日语。",
    artifactIds: [ja.id],
  });
  const child = f.store.get("tasks", revision.taskId);
  assert(child);
  assert.equal(child.followsTaskId, translator.id);
  assert.equal(child.botId, translator.botId);
  assert.equal(
    f.runtime.editorial.state(f.fresh()).phase,
    "assemble",
    "unfinished revisions cannot be reviewed",
  );
  const changed = await f.exec(child, "file_write", {
    path: "ja.json",
    expectedHash: ja.sha256,
    jsonEdits: [{ pointer: "/ja/body", value: "正しい日本語訳" }],
  });
  assert(changed.sha256, JSON.stringify(changed));
  f.finish(child);
  await f.exec(f.fresh(), "wait_for_tasks", { taskIds: [child.id] });
  const next = f.runtime.editorial.next(f.fresh());
  const args = JSON.parse(next.tool_calls[0].function.arguments);
  assert.equal(args.previousReviewId, verdict.id);
  assert.deepEqual(
    args.files.map((file) => file.sha256).sort(),
    [f.draft.sha256, zh.sha256, changed.sha256].sort(),
  );
  await f.run();
  assert.equal(f.requests().length, 2);
});

test("explicit parallel preparation or a separate picture Bot keeps the user's division of work", async (t) => {
  const f = controlFixture(t);
  for (const extra of ["同时检查后台。", "图片交给专门的配图 Bot。"]) {
    const root = f.runtime.enqueue({
      botId: f.bot.id,
      siteOrigin: "https://example.test",
      goal: goal + "附本篇配图。" + extra,
    });
    const args = {
      name: "作者",
      role: "文章作者",
      task: "写稿 article.json",
      waitForResult: false,
    };
    const c = {
      id: "assigned",
      function: { name: "spawn_agent", arguments: JSON.stringify(args) },
    };
    f.runtime.contexts.append(root.id, [
      { role: "assistant", content: null, tool_calls: [c] },
    ]);
    const writer = await f.exec(root, "spawn_agent", args, c.id);
    assert.ok(writer.taskId);
    assert.equal(
      f.runtime.editorial.waitForAuthor(f.store.get("tasks", root.id)),
      undefined,
    );
    if (extra.includes("图片交给")) {
      assert.equal(f.store.get("tasks", writer.taskId).goal, args.task);
      const picture = await f.exec(root, "spawn_agent", {
        name: "图片",
        role: "配图助手",
        task: "按已明确的画面生成本篇图片",
      });
      assert.ok(picture.taskId, JSON.stringify(picture));
    }
  }
});

test("final submit_work receipts and late collected revisions automatically enter one current multilingual review", async (t) => {
  let models = 0;
  const f = await fixture(t, {
    complete: async () => {
      models++;
      throw Error("coordinator should use native final handoffs");
    },
  });
  f.store.patch("tasks", f.rootTask.id, { goal: goal + "按三语完成。" });
  const finalAuthor = await f.exec(f.author, "submit_work", {
    content: "英文正文和已核对的来源均已写入实际文件，可交给译者与独立审核。",
    finishTask: true,
  });
  assert(finalAuthor.saved, JSON.stringify(finalAuthor));
  const created = await f.exec(f.fresh(), "spawn_agent", {
    name: "翻译",
    role: "文章翻译",
    task: "交付 zh.json 和 ja.json",
  });
  const translator = f.store.get("tasks", created.taskId);
  for (const lang of ["zh", "ja"]) {
    await f.exec(translator, "file_write", {
      path: lang + ".json",
      expectedHash: "",
      content: JSON.stringify({
        [lang]: { body: lang + " complete manuscript" },
      }),
    });
  }
  const saved = await f.exec(translator, "submit_work", {
    content:
      "两种翻译正文和来源均已写入实际文件，全部要求已完成，请进行独立审核。",
    finishTask: true,
  });
  assert(saved.saved, JSON.stringify(saved));
  f.finish(translator);
  // The caller's latest message no longer names this completed writer.
  f.runtime.contexts.append(f.rootTask.id, [
    { role: "assistant", content: "收到成果，继续交接" },
  ]);
  await f.run();
  assert.equal(models, 0);
  assert.equal(f.store.get("tasks", translator.id).agentResultCollected, true);
  assert.equal(f.store.get("tasks", translator.id).acceptedDelivery, undefined);
  assert.equal(f.requests().length, 1);
  assert.equal(f.requests()[0].files.length, 3);
  await f.restart();
  await f.run();
  assert.equal(models, 0);
  assert.equal(f.requests().length, 1);
});

test("incomplete collected multilingual outputs stay in assembly instead of falling back to premature review", async (t) => {
  const f = await fixture(t);
  f.store.patch("tasks", f.rootTask.id, { goal: goal + "按七语种完成。" });
  const created = await f.exec(f.fresh(), "spawn_agent", {
    name: "译者",
    role: "文章翻译",
    task: "交付中文",
  });
  const translator = f.store.get("tasks", created.taskId);
  await f.exec(translator, "file_write", {
    path: "zh.json",
    expectedHash: "",
    content: '{"zh":{"body":"中文稿"}}',
  });
  f.finish(translator);
  await f.exec(f.fresh(), "wait_for_tasks", { taskIds: [translator.id] });
  const phase = f.runtime.editorial.state(f.fresh()).phase;
  assert.equal(phase, "assemble");
  const catalog = taskToolCatalog(
    [...f.runtime.tools.values()],
    f.bot,
    f.fresh(),
    () => [],
    phase,
  );
  assert.equal(catalog.phase, "assemble");
  assert(catalog.active.some((t) => t.name === "delegate_task"));
  assert.equal(f.runtime.editorial.next(f.fresh()), undefined);
});

test("resuming a writer's observed stage rearms the native wait without replaying the old stage or coordinator polling", async (t) => {
  let models = 0;
  const f = controlFixture(t, {
    complete: async () => {
      models++;
      throw Error("unexpected coordinator polling");
    },
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal,
  });
  const created = await f.exec(root, "spawn_agent", {
    name: "作者",
    role: "文章写作",
    task: "写作英文稿",
  });
  let child = f.store.get("tasks", created.taskId);
  const stage = await f.exec(child, "submit_work", {
    content:
      "已取得部分资料，缺少原典的具体段落，需要主 Bot 提供实际来源再继续写作。",
  });
  assert(stage.saved, JSON.stringify(stage));
  f.store.patch("tasks", child.id, {
    status: "paused",
    pauseReason: "handoff",
  });
  await f.exec(root, "wait_for_tasks", { taskIds: [child.id] });
  const message = await f.exec(root, "send_task_message", {
    taskId: child.id,
    resume: true,
    content: "已提供实际原典，按来源继续写作。",
  });
  assert(message.delivered, JSON.stringify(message));
  child = f.store.get("tasks", child.id);
  assert.equal(child.status, "queued");
  assert(child.stageDelivery);
  // Simulate the child consuming the message and continuing ordinary work.
  f.runtime.team.consume(child);
  f.runtime.contexts.append(root.id, [
    { role: "assistant", content: "资料已经发回作者" },
  ]);
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(models, 0);
  assert.equal(f.store.get("tasks", root.id).status, "waiting_children");
  assert.deepEqual(f.store.get("tasks", root.id).waitingChildren, [child.id]);
  const firstWaits = f.store
    .calls(root.id)
    .filter((c) => c.name === "wait_for_tasks").length;
  // The same material can be returned with another concrete blocker. A second
  // explicit resume must not replay an already used native wait call.
  f.store.patch("tasks", child.id, {
    status: "paused",
    pauseReason: "handoff",
  });
  f.store.patch("tasks", root.id, { status: "queued" });
  await f.exec(root, "wait_for_tasks", { taskIds: [child.id] });
  const second = await f.exec(root, "send_task_message", {
    taskId: child.id,
    resume: true,
    content: "第二个具体缺口也已解决，请继续完成写作。",
  });
  assert(second.delivered, JSON.stringify(second));
  f.runtime.team.consume(f.store.get("tasks", child.id));
  f.runtime.contexts.append(root.id, [
    { role: "assistant", content: "第二个缺口已经交回作者" },
  ]);
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(models, 0);
  assert.equal(f.store.get("tasks", root.id).status, "waiting_children");
  assert.equal(
    f.store.calls(root.id).filter((c) => c.name === "wait_for_tasks").length,
    firstWaits + 2,
  );
  await f.restart();
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(models, 0);
  assert.equal(f.store.get("tasks", root.id).status, "waiting_children");
});

test("independent review in a following clause does not invent a separate picture assignment", async (t) => {
  const f = controlFixture(t);
  for (const separator of ["。", "；", "，", "\n"]) {
    const root = f.runtime.enqueue({
      botId: f.bot.id,
      siteOrigin: "https://example.test",
      goal: `自主派活，选题并发布一篇新文章，附本篇新生成的配图${separator}由独立审核员审核配图与最后实际写入网站的稿件。公开页面核验通过后直接交付链接。`,
    });
    assert.equal(f.runtime.editorial.authorOwnsImage(root), true, separator);
    const result = await f.exec(root, "spawn_agent", {
      name: "插画",
      role: "用生图工具为本篇新稿生成一张古风插画并交付原图",
      task: "题材暂定，先生成一张插画。",
    });
    assert.match(result.error, /未创建普通配图助手/);
    assert.equal(f.store.all("agents").length, 0);
  }
});

test("default autonomous single-article dispatch starts an author, while explicit separate research remains available", async (t) => {
  const f = controlFixture(t);
  const task = {
    name: "查重研究",
    role: "读取公开索引，建立已发表题材清单并给出查重结论",
    task: "列出索引并给出五个候选，等待主 Bot 再派作者。",
  };
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal,
  });
  const result = await f.exec(root, "spawn_agent", task);
  assert.match(result.error, /先派作者/);
  assert.equal(f.store.all("agents").length, 0);
  const author = await f.exec(root, "spawn_agent", {
    name: "作者",
    role: "三语文章作者",
    task: "查重、自主选题并写一篇 article.json",
  });
  assert(author.taskId, JSON.stringify(author));
  // Recovery after actual writing remains a decision for the coordinator.
  assert((await f.exec(root, "spawn_agent", task)).taskId);
  const explicit = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal: goal + "先让选题 Bot 单独交付候选报告，再派作者。",
  });
  assert((await f.exec(explicit, "spawn_agent", task)).taskId);
});

test("a routine author has one draft output contract without silently dropping user-requested extra files", async (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal: goal + "附本篇新配图。",
  });
  const assignment =
    "实际落盘 publications/new/article.json、notes.md 和 image-prompt.txt。\n交付标准：article.json 为合法 JSON。";
  const single = f.runtime.editorial.assignment(root, "文章作者", assignment);
  assert.match(single, /只交付文件 publications\/new\/article.json/);
  assert.match(single, /同时交接本篇实际生成图片/);
  const created = await f.exec(root, "spawn_agent", {
    name: "作者",
    role: "文章作者",
    task: assignment,
  });
  const author = f.store.get("tasks", created.taskId);
  assert.deepEqual(f.runtime.deliveries.missingAssignedFiles(author), [
    "publications/new/article.json",
  ]);
  await f.exec(author, "file_write", {
    path: "publications/new/article.json",
    expectedHash: "",
    content: '{"en":{"body":"draft"}}',
  });
  assert.deepEqual(
    f.runtime.deliveries.missingAssignedFiles(f.store.get("tasks", author.id)),
    [],
    "completed draft does not wait for invented auxiliary files",
  );
  for (const extra of [
    "另附 notes.md。",
    "单独提供证据包。",
    "另附报告。",
    "另交 audit.txt 文档。",
    "Also provide a separate report.",
  ]) {
    const explicit = f.runtime.editorial.assignment(
      { ...root, goal: root.goal + extra },
      "文章作者",
      assignment,
    );
    assert.doesNotMatch(explicit, /只交付文件/, extra);
  }
  for (const ambiguous of [
    "参考 old.json，再写 new.json。",
    "实际落盘 ../outside.json。",
    "参考模板 old.json。",
    "读取 https://example.test/input.json。",
  ])
    assert.doesNotMatch(
      f.runtime.editorial.assignment(root, "文章作者", ambiguous),
      /只交付文件/,
      ambiguous,
    );
});
