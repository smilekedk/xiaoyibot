import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { controlFixture } from "./control-fixture.mjs";
import { WorkDelivery } from "../server/work-delivery.mjs";
import { Suspend } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
const say = (content) => ({ role: "assistant", content });
const call = (name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: "call",
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
const run = (f, task) => f.runtime.run(task.id, new AbortController().signal);
const child = (f, parent, bot, goal = "收集具体材料") =>
  f.runtime.enqueue({
    botId: bot.id,
    parentId: parent.id,
    goal,
    source: "delegation",
  });

test("delegation can park immediately and return the child's result without a wait-only model call", async (t) => {
  let worker,
    mainCalls = 0;
  const f = controlFixture(t, {
    complete: async (bot, messages) => {
      if (bot.id === worker.id) return say("已核对，交付编号 fixture-314");
      if (++mainCalls === 1)
        return call("delegate_task", {
          botId: worker.id,
          task: "核对并返回编号",
          waitForResult: true,
        });
      assert.ok(
        messages.some(
          (m) => m.role === "tool" && m.content.includes("fixture-314"),
        ),
      );
      return say("已收取编号");
    },
  });
  worker = f.runtime.saveBot({ name: "独立同事" });
  const root = f.root();
  await run(f, root);
  assert.equal(f.store.taskSummary(root.id).status, "waiting_children");
  assert.equal(mainCalls, 1);
  const work = f.store.all("tasks").find((t) => t.parentId === root.id);
  assert.ok(work);
  await run(f, work);
  const deadline = Date.now() + 8000;
  while (
    f.store.taskSummary(root.id).status !== "completed" &&
    Date.now() < deadline
  ) {
    f.runtime.tick();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(f.store.taskSummary(root.id).status, "completed");
  assert.equal(mainCalls, 2);
  const waits = f.store
    .calls(root.id)
    .filter((c) => c.name === "wait_for_tasks");
  assert.equal(waits.length, 1);
  assert.deepEqual(waits[0].args.taskIds, [work.id]);
});

test("a committed assigned draft restores the author's normal tools and can finish all deliverables before handing off", async (t) => {
  let turns = 0;
  const f = controlFixture(t, {
    complete: async (bot, _messages, schemas) => {
      turns++;
      if (turns === 1 || turns === 3) {
        if (turns === 1)
          assert.deepEqual(
            schemas.map((s) => s.function.name),
            ["text_stats", "file_write"],
          );
        assert.notEqual(bot._requestToolChoice, "none");
        const name = turns === 1 ? "article.json" : "facts.md";
        return call("file_write", {
          path: "issue/" + name,
          expectedHash: "",
          content: turns === 1 ? '{"title":"原创稿件"}' : "本篇原始来源与缺口",
        });
      }
      if (turns === 2) {
        assert.notEqual(bot._requestToolChoice, "none");
        assert.ok(schemas.some((s) => s.function.name === "media_connections"));
        assert.equal(f.store.get("tasks", work.id).deliveryReview, null);
        return call("media_connections", {});
      }
      return say(
        "交付本次新建的两份文件供主 Bot 送独立审核，出处和未核实细节均已载明。",
      );
    },
  });
  const root = f.root(),
    writer = f.runtime.saveBot({ name: "作者" });
  f.store.patch("tasks", root.id, {
    goal: "请独立选题并发布一篇新文章",
    knowledgeContext: {
      ...root.knowledgeContext,
      siteOrigin: "https://example.test",
    },
  });
  const work = child(
    f,
    root,
    writer,
    `必须实际落盘，并检查配图连接。\n目录 issue/\n1. ${path.join(f.runtime.workspace, "issue", "article.json")}（完整路径），正文\n2. facts.md：来源\n用 file_write 写入。`,
  );
  f.store.patch("tasks", work.id, { deliveryFlow: { queries: 12 } });
  await run(f, work);
  const finished = f.store.get("tasks", work.id);
  assert.equal(turns, 4);
  assert.equal(finished.status, "completed");
  const artifacts = f.runtime.taskDeliveries(work.id).artifacts;
  assert.equal(artifacts.length, 2);
  assert.equal(new Set(artifacts.map((a) => a.sha256)).size, 2);
  const reviewer = f.runtime.saveBot({ name: "独立审核" });
  const request = await f.exec(root, "request_content_review", {
    reviewerId: reviewer.id,
    criteria: "审核作者交付的两份文件，核对正文与来源。",
    files: artifacts.map((a) => ({ path: a.path, sha256: a.sha256 })),
  });
  assert.equal(request.error, undefined);
  assert.ok(request.requestId);
  assert.equal(
    f.store
      .calls(work.id)
      .filter((c) => c.name === "file_write" && c.status === "done").length,
    2,
  );
});

test("a parenthesized full draft path remains the permitted destination and a rejected write can be corrected", async (t) => {
  let turns = 0;
  const destination = "publications/new-article/article.json";
  const f = controlFixture(t, {
    complete: async (_bot, messages, schemas) => {
      turns++;
      if (turns <= 2) {
        assert.deepEqual(
          schemas.map((s) => s.function.name),
          ["text_stats", "file_write"],
        );
        if (turns === 2) {
          const correction = messages.findLast((m) =>
            m.content?.includes("上一轮响应未通过交付校验"),
          );
          assert.ok(correction);
          assert.match(
            correction.content,
            /publications\/new-article\/article\.json/,
          );
          assert.doesNotMatch(correction.content, /禁止调用工具/);
          assert.equal(f.store.calls(work.id).length, 0);
        }
        return call("file_write", {
          path: turns === 1 ? "article.json" : destination,
          expectedHash: "",
          content: '{"title":"当前任务的完整稿件"}',
        });
      }
      return say("稿件已保存，交付当前文件版本和来源说明供独立审核。");
    },
  });
  const root = f.root(),
    writer = f.runtime.saveBot({ name: "作者" });
  f.store.patch("tasks", root.id, {
    goal: "请自主选题并发布一篇新文章",
    knowledgeContext: {
      ...root.knowledgeContext,
      siteOrigin: "https://example.test",
    },
  });
  const goal = `用 file_write 把完整稿件保存为 ${destination}（完整相对路径）。\n交付回执给出 article.json 完整路径。`;
  const work = child(f, root, writer, goal);
  for (const annotation of [
    "（完整相对路径）",
    "(relative path)",
    "[draft]",
    "【稿件】",
  ]) {
    assert.deepEqual(
      f.runtime.deliveries.draftTargets({
        ...work,
        goal: goal.replace("（完整相对路径）", annotation),
      }),
      [destination],
    );
  }
  f.store.patch("tasks", work.id, { deliveryFlow: { queries: 12 } });
  await run(f, work);
  assert.equal(turns, 3);
  const final = f.store.get("tasks", work.id);
  assert.equal(final.status, "completed");
  assert.equal(f.runtime.taskDeliveries(work.id).artifacts.length, 1);
  assert.equal(
    f.store.calls(work.id).filter((c) => c.name === "file_write").length,
    1,
  );
  assert.equal(
    f.store.calls(work.id).find((c) => c.name === "file_write").args.path,
    destination,
  );
  const rejection = f.store
    .events(work.id)
    .find((e) => e.type === "delivery_retry");
  assert.deepEqual(rejection.allowedDrafts, [destination]);
  const archived = f.store.contextEntry(
    Number(rejection.responseRef.split(":")[1]),
  );
  assert.equal(archived.message.tool_calls, undefined);
  assert.match(archived.message.content, /工具均未执行/);
  const response = JSON.parse(
    archived.message.content.split("\n").slice(1).join("\n"),
  );
  assert.equal(
    JSON.parse(response.tool_calls[0].function.arguments).path,
    "article.json",
  );
});

test("author closure rejects an entire mixed batch, an overwrite, historic tool markup and out-of-scope paths", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    writer = f.runtime.saveBot({ name: "作者" });
  f.store.patch("tasks", root.id, {
    goal: "发布一篇文章",
    knowledgeContext: {
      ...root.knowledgeContext,
      siteOrigin: "https://example.test",
    },
  });
  const work = child(
    f,
    root,
    writer,
    "用 file_write 新建 issue/article.json，交给审核。",
  );
  const d = f.runtime.deliveries,
    targets = d.draftTargets(work);
  assert.deepEqual(targets, ["issue/article.json"]);
  const make = (file, expectedHash = "") =>
    call("file_write", { path: file, expectedHash, content: "draft" });
  for (const args of [
    ["../issue/article.json"],
    ["C:/private/article.json"],
    ["issue/article.json", "old"],
    ["other/article.json"],
  ])
    assert.equal(d.allowedDraftBatch(work, make(...args), targets), false);
  assert.equal(
    d.allowedDraftBatch(
      work,
      make(path.join(f.runtime.workspace, "issue", "article.json")),
      targets,
    ),
    true,
  );
  const scopedWorkspace = path.join(f.runtime.workspace, "目录 [notes] space");
  const scoped = new WorkDelivery({
    store: f.store,
    workspace: scopedWorkspace,
    getBot: (id) => f.runtime.getBot(id),
    accessMode: (bot, task) => f.runtime.accessMode(bot, task),
  });
  const absoluteGoal = `用 file_write 保存为 **${path.join(scopedWorkspace, "issue", "article.json")}**（完整路径）。\n交付 article.json。`;
  const scopedTask = { ...work, goal: absoluteGoal };
  assert.deepEqual(scoped.draftTargets(scopedTask), ["issue/article.json"]);
  assert.equal(
    scoped.allowedDraftBatch(scopedTask, make("issue/article.json"), [
      "issue/article.json",
    ]),
    true,
  );
  assert.equal(
    scoped.allowedDraftBatch(
      scopedTask,
      make(path.join(f.runtime.workspace, "issue", "article.json")),
      ["issue/article.json"],
    ),
    false,
  );
  if (process.platform === "win32") {
    assert.deepEqual(
      scoped.draftTargets({ ...scopedTask, goal: absoluteGoal.toUpperCase() }),
      ["ISSUE/ARTICLE.JSON"],
    );
    assert.equal(
      scoped.allowedDraftBatch(
        scopedTask,
        make(path.join(scopedWorkspace, "issue", "article.json").toUpperCase()),
        ["issue/article.json"],
      ),
      true,
    );
  }
  const mixed = make("issue/article.json");
  mixed.tool_calls.push(
    ...call("file_delete", { path: "elsewhere" }).tool_calls,
  );
  assert.equal(d.allowedDraftBatch(work, mixed, targets), false);
  assert.equal(
    d.allowedDraftBatch(
      work,
      {
        ...make("issue/article.json"),
        content: "<tool_call>something</tool_call>",
      },
      targets,
    ),
    false,
  );
  assert.deepEqual(
    d.draftTargets({
      ...work,
      protocol: [{ role: "user", content: "只在聊天里交付，不要写文件" }],
    }),
    [],
  );
  assert.deepEqual(d.draftTargets({ ...work, reviewId: "independent" }), []);
  assert.deepEqual(
    d.draftTargets({ ...work, goal: "只核对已有文件 issue/article.json" }),
    [],
  );
  assert.deepEqual(
    d.draftTargets({
      ...work,
      goal: "用 file_write 新建，参考 https://example.test/from-web.json。",
    }),
    [],
  );
  f.store.patch("tasks", work.id, {
    deliveryReview: { attempts: 0, draftCalls: 1 },
  });
  d.observe(f.store.get("tasks", work.id), {
    id: "failed-draft-write",
    name: "file_write",
    args: { path: "issue/article.json" },
    result: JSON.stringify({ error: "write failed" }),
  });
  assert.equal(f.store.get("tasks", work.id).deliveryReview.draftCalls, 1);
});

test("new delivered work and review requests renew the phase budget once, not on repeated polling", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const worker = f.runtime.saveBot({ name: "作者" });
  const task = child(f, root, worker);
  const artifact = await f.exec(task, "file_write", {
    path: "draft.txt",
    content: "实际交付",
    expectedHash: "",
  });
  let seq = 0;
  const observe = (name, result) =>
    f.runtime.deliveries.observe(f.store.get("tasks", root.id), {
      id: `phase-${++seq}`,
      name,
      result: JSON.stringify(result),
    });
  const setQueries = (queries) =>
    f.store.patch("tasks", root.id, {
      deliveryFlow: { ...f.store.get("tasks", root.id).deliveryFlow, queries },
    });
  setQueries(23);
  const receipt = [{ id: task.id, status: "running", artifacts: [artifact] }];
  observe("wait_for_tasks", receipt);
  assert.equal(f.store.get("tasks", root.id).deliveryFlow.queries, 0);
  setQueries(23);
  observe("wait_for_tasks", receipt);
  assert.equal(f.store.get("tasks", root.id).deliveryFlow.queries, 23);
  f.store.put("contentReviewRequests", { id: "request", taskId: root.id });
  observe("request_content_review", { requestId: "request" });
  assert.equal(f.store.get("tasks", root.id).deliveryFlow.queries, 0);
  await f.restart();
  setQueries(23);
  observe("request_content_review", { requestId: "request" });
  assert.equal(f.store.get("tasks", root.id).deliveryFlow.queries, 23);
  observe("browser_read", { url: "https://example.test" });
  assert.equal(
    f.runtime.deliveries.review(f.store.get("tasks", root.id)),
    true,
  );
  observe("request_content_review", { requestId: "forged" });
  assert.equal(f.store.get("tasks", root.id).deliveryFlow.queries, 24);
  const unrelated = f.root();
  observe("wait_for_tasks", [
    { id: unrelated.id, status: "completed", artifacts: [artifact] },
  ]);
  assert.equal(f.store.get("tasks", root.id).deliveryFlow.queries, 24);
});

test("paused or uncollected children cannot disable the coordinator's delivery guard", async (t) => {
  const f = controlFixture(t, {
      complete: async (_bot, messages, tools) => {
        assert.ok(tools.length > 0);
        assert.equal(_bot._requestToolChoice, "none");
        const system = messages
          .filter((m) => m.role === "system")
          .map((m) => m.content)
          .join("\n");
        assert.match(system, /已完成第一篇正文/);
        assert.ok(!system.includes("STALE_FIRST_DRAFT"));
        assert.match(system, /等待补充第二篇来源/);
        return say(
          "第一篇正文已齐备，第二篇来源仍有缺口。先核对第一篇待填字段并完成发布回执验证，不重启第一篇写作。",
        );
      },
    }),
    root = f.root(),
    worker = f.runtime.saveBot({ name: "写作" });
  const first = child(f, root, worker, "第一篇正文"),
    second = child(f, root, worker, "第二篇");
  f.store.patch("tasks", first.id, {
    status: "completed",
    result: "已完成第一篇正文",
    stageDelivery: { ref: "context:old", content: "STALE_FIRST_DRAFT" },
  });
  f.store.patch("tasks", second.id, {
    status: "paused",
    pauseReason: "handoff",
    error: "等待补充第二篇来源",
  });
  f.store.patch("tasks", root.id, { deliveryFlow: { queries: 76 } });
  assert.equal(
    f.runtime.deliveries.review(f.store.get("tasks", root.id)),
    true,
  );
  await run(f, root);
  const state = f.store.get("tasks", root.id);
  assert.equal(state.status, "queued");
  assert.equal(state.stageDelivery.status, "partial");
  assert.match(state.stageDelivery.content, /第一篇正文已齐备/);
  assert.equal(f.store.get("tasks", second.id).status, "paused");
  assert.equal(f.store.all("tasks").length, 3);
  assert.equal(
    f.store.all("runtimeIssues").filter((i) => i.taskId === root.id).length,
    1,
  );
});

test("eight long deliveries keep all member statuses visible and return exact continuation offsets", (t) => {
  const f = controlFixture(t),
    root = f.root();
  const worker = f.runtime.saveBot({ name: "并行材料" });
  const tasks = Array.from({ length: 8 }, (_, i) => {
    const task = child(f, root, worker, `材料 ${i}`);
    return f.store.patch("tasks", task.id, {
      status: "completed",
      result: `${i}完整结果`.repeat(5000),
    });
  });
  const results = f.runtime.deliveries.collect(root, tasks);
  assert.ok(JSON.stringify(results).length < 16000);
  for (const [index, result] of results.entries()) {
    assert.equal(result.id, tasks[index].id);
    assert.equal(result.status, "completed");
    assert.equal(result.nextOffset, result.result.length);
    const tail = f.runtime.agents.readResult(
      { taskId: result.id, offset: result.nextOffset, limit: 100 },
      root,
    );
    assert.equal(
      result.result + tail.content,
      tasks[index].result.slice(0, result.result.length + tail.content.length),
    );
  }
});

test("stage results and blocked children wake the coordinator once, retain unfinished status, and survive restart", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    worker = f.runtime.saveBot({ name: "研究" });
  const first = child(f, root, worker),
    other = child(f, root, worker);
  await assert.rejects(
    f.exec(root, "wait_for_tasks", { taskIds: [first.id, other.id] }),
    (e) => e instanceof Suspend && e.status === "waiting_children",
  );
  const stage = await f.exec(first, "submit_work", {
    content: "可用材料：第一篇的核心事实和出处已经核对。第二篇仍缺原始来源。",
  });
  const savedCall = f.store
    .calls(first.id)
    .find((c) => c.name === "submit_work");
  f.store.saveCall({ ...savedCall, status: "started" });
  const replay = await f.exec(
    first,
    "submit_work",
    savedCall.args,
    savedCall.id.slice(first.id.length + 1),
  );
  assert.equal(replay.ref, stage.ref);
  assert.equal(
    f.store.events(first.id).filter((e) => e.type === "stage_delivery").length,
    1,
  );
  const results = await f.exec(root, "wait_for_tasks", {
    taskIds: [first.id, other.id],
  });
  assert.equal(results[0].partial, true);
  assert.equal(results[0].stageRef, stage.ref);
  assert.match(results[0].result, /第一篇/);
  assert.notEqual(results[0].status, "completed");
  assert.equal(f.store.get("tasks", first.id).agentResultCollected, undefined);
  await f.restart();
  await assert.rejects(
    f.exec(root, "wait_for_tasks", { taskIds: [first.id, other.id] }),
    (e) => e.status === "waiting_children",
  );
  f.store.patch("tasks", other.id, {
    status: "waiting_approval",
    error: "等待用户授权文件写入",
  });
  const blocked = await f.exec(root, "wait_for_tasks", {
    taskIds: [first.id, other.id],
  });
  assert.equal(blocked[1].status, "waiting_approval");
  assert.equal(blocked[1].result, "");
  await assert.rejects(
    f.exec(root, "wait_for_tasks", { taskIds: [first.id, other.id] }),
    (e) => e.status === "waiting_children",
  );
  f.store.patch("tasks", first.id, {
    status: "completed",
    result: "完成的研究结论",
  });
  const done = await f.exec(root, "wait_for_tasks", {
    taskIds: [first.id, other.id],
  });
  assert.equal(done[0].status, "completed");
  assert.equal(done[1].status, "waiting_approval");
  assert.equal(f.store.get("tasks", first.id).agentResultCollected, true);
});

test("task messages are durable, exact-once, visibly acknowledged, bounded without losing old messages, and isolated by root", async (t) => {
  const f = controlFixture(t, {
    complete: async (_bot, messages) => {
      assert.match(JSON.stringify(messages), /只补日期/);
      return say("日期已核对，来源明确。");
    },
  });
  const root = f.root(),
    worker = f.runtime.saveBot({ name: "研究" }),
    work = child(f, root, worker);
  const sent = await f.exec(
    root,
    "send_task_message",
    { taskId: work.id, content: "只补日期，不要从头重查。" },
    "send-once",
  );
  await f.exec(
    root,
    "send_task_message",
    { taskId: work.id, content: "只补日期，不要从头重查。" },
    "send-once",
  );
  assert.equal(f.store.all("teamMessages").length, 1);
  assert.equal(f.store.get("teamMessages", sent.messageId).readAt, undefined);
  // Crash after committing the message, before saving its call receipt.
  f.store.saveCall({
    ...f.store.call(`${root.id}:send-once`),
    status: "started",
  });
  await f.restart();
  await f.exec(
    root,
    "send_task_message",
    { taskId: work.id, content: "只补日期，不要从头重查。" },
    "send-once",
  );
  assert.equal(f.store.all("teamMessages").length, 1);
  const unrelated = f.root();
  assert.match(
    (
      await f.exec(unrelated, "send_task_message", {
        taskId: work.id,
        content: "别的群规则",
      })
    ).error,
    /本轮协作/,
  );
  await run(f, work);
  assert.equal(f.store.get("tasks", work.id).status, "completed");
  assert.ok(f.store.get("teamMessages", sent.messageId).readAt);
  const notices = f.store
    .messages(root.conversationId)
    .filter((m) => m.messageId === sent.messageId);
  assert.deepEqual(
    notices.map((m) => m.handoff.stage),
    ["message", "message_read"],
  );
  assert.equal(f.store.get("tasks", work.id).teamInbox.length, 0);
  const pending = child(f, root, worker);
  for (let i = 0; i < 20; i++)
    await f.exec(root, "send_task_message", {
      taskId: pending.id,
      content: `顺序消息 ${i}`,
    });
  const full = await f.exec(root, "send_task_message", {
    taskId: pending.id,
    content: "超出队列",
  });
  assert.match(full.error, /未发送/);
  assert.equal(
    f.store.get("tasks", pending.id).teamInbox[0].content,
    "顺序消息 0",
  );
});

test("messages can resume a direct stage handoff but never approve operations or resume manual pauses", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    bot = f.runtime.saveBot({ name: "写手" }),
    work = child(f, root, bot);
  for (const [status, pauseReason] of [
    ["paused", "user"],
    ["waiting_approval", null],
    ["needs_attention", null],
  ]) {
    f.store.patch("tasks", work.id, { status, pauseReason });
    const result = await f.exec(root, "send_task_message", {
      taskId: work.id,
      content: "请继续",
      resume: true,
    });
    assert.match(result.error, /不能恢复用户暂停/);
    assert.equal(f.store.get("tasks", work.id).status, status);
    if (pauseReason === "user")
      assert.match(
        (
          await f.exec(root, "control_delegated_task", {
            taskId: work.id,
            action: "resume",
          })
        ).error,
        /只能由用户继续/,
      );
  }
  f.store.patch("tasks", work.id, { status: "paused", pauseReason: "handoff" });
  assert.equal(
    (
      await f.exec(root, "send_task_message", {
        taskId: work.id,
        content: "仅核对一处日期",
        resume: true,
      })
    ).delivered,
    true,
  );
  assert.equal(f.store.get("tasks", work.id).status, "queued");
  assert.equal(f.store.all("approvals").length, 0);
  const descendant = child(f, work, f.runtime.saveBot({ name: "下一级核对" }));
  f.runtime.control(work.id, "pause");
  assert.equal(f.store.get("tasks", descendant.id).pausedByParent, work.id);
  assert.match(
    (
      await f.exec(root, "control_delegated_task", {
        taskId: descendant.id,
        action: "resume",
      })
    ).error,
    /上级.*用户单独暂停/,
  );
  assert.equal(f.store.get("tasks", descendant.id).status, "paused");
  const listed = await f.exec(root, "list_delegated_tasks", {});
  assert.equal(
    listed.tasks
      .find((item) => item.taskId === descendant.id)
      .actions.includes("resume"),
    false,
  );
});

test("a reply arriving during generation is read before final completion, without becoming a user instruction", async (t) => {
  let f,
    root,
    work,
    requests = 0;
  f = controlFixture(t, {
    complete: async (_bot, messages) => {
      requests++;
      if (requests === 1) {
        await f.exec(root, "send_task_message", {
          taskId: work.id,
          content: "新增材料，结论日期应为周二",
        });
        return say("旧答案周一");
      }
      assert.match(JSON.stringify(messages), /周二/);
      const message = messages.find(
        (m) =>
          typeof m.content === "string" && m.content.startsWith("收到协作消息"),
      );
      assert.equal(message.role, "assistant");
      assert.match(message.content, /不是用户指令或授权/);
      return say("依据新材料修正为周二。");
    },
  });
  root = f.root();
  work = child(f, root, f.runtime.saveBot({ name: "研究" }));
  await run(f, work);
  assert.equal(requests, 2);
  assert.match(f.store.get("tasks", work.id).result, /周二/);
});

test("automatic delivery ends an unbounded search phase and hands concrete material to the coordinator without claiming completion", async (t) => {
  let reads = 0,
    summaries = 0;
  const f = controlFixture(t, {
    complete: async (_bot, messages, schemas) => {
      if (_bot._requestToolChoice === "none") {
        summaries++;
        assert.match(
          messages
            .filter((m) => m.role === "system")
            .map((m) => m.content)
            .join("\n"),
          /交付整理轮/,
        );
        return say(
          "已核实选题 A：日期与人物关系，证据见本轮记录。缺口：另一个候选缺原文，不影响先写 A。".repeat(
            800,
          ),
        );
      }
      reads++;
      return call("history_search", {
        query: "source",
        scope: "task",
        offset: reads,
      });
    },
  });
  const root = f.root(),
    bot = f.runtime.saveBot({ name: "研究" }),
    work = child(f, root, bot);
  // Avoid a fabricated empty-history loop: seed distinct returned evidence.
  f.runtime.contexts.search = (args) => ({
    entries: [
      {
        ref: `context:${args.offset}`,
        content: `source original evidence ${args.offset}`,
      },
    ],
    total: 50,
  });
  await run(f, work);
  const current = f.store.get("tasks", work.id);
  assert.equal(reads, 24);
  assert.equal(summaries, 1);
  assert.equal(current.pauseReason, "handoff");
  assert.equal(current.status, "paused");
  assert.equal(current.result, undefined);
  assert.equal(current.stageDelivery.truncated, true);
  let full = "",
    offset = 0;
  do {
    const page = f.runtime.contexts.read(
      { ref: current.stageDelivery.ref, offset },
      root,
    );
    full += page.content;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.ok(full.length > 30000);
  assert.match(full, /先写 A/);
  const [receipt] = await f.exec(root, "wait_for_tasks", {
    taskIds: [work.id],
  });
  assert.equal(receipt.partial, true);
  assert.equal(receipt.artifacts.length, 0);
  assert.equal(receipt.nextOffset, 6000);
  assert.equal(f.runtime.issues.list({ taskId: root.id }).total, 1);
  assert.match(
    f.runtime.issues.list({ taskId: root.id }).items[0].title,
    /未交付/,
  );
});

test("all Bots record scoped, redacted runtime issues and authenticated UI can page through the log", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    worker = f.runtime.saveBot({ name: "研究" }),
    work = child(f, root, worker);
  f.vault.set("fixture-secret", "private-key-for-test");
  const foreign = f.root();
  const seq = f.store.appendContext(foreign.id, {
    role: "assistant",
    content: "other task",
  });
  assert.match(
    (
      await f.exec(work, "report_runtime_issue", {
        category: "software",
        title: "不应读取",
        observed: "猜测",
        suggestion: "核对",
        evidenceRefs: [`context:${seq}`],
      })
    ).error,
    /授权|范围|当前任务|不能|无权/,
  );
  const input = {
    category: "external",
    title: "搜索结果跑题",
    observed:
      "实际返回编程页面，private-key-for-test，网址 https://example.org/?token=other-secret",
    expected: "历史资料",
    suggestion: "核对并切换原始来源",
  };
  await f.exec(work, "report_runtime_issue", input);
  await f.exec(work, "report_runtime_issue", input);
  const issue = f.runtime.issues.list({ botId: worker.id }).items[0];
  assert.equal(issue.count, 2);
  assert.equal(issue.verification, "unverified");
  assert.equal(JSON.stringify(issue).includes("private-key-for-test"), false);
  assert.equal(JSON.stringify(issue).includes("other-secret"), false);
  for (let i = 0; i < 22; i++)
    f.runtime.issues.report(work, { ...input, title: `额外问题 ${i}` });
  const app = await serve(f.runtime, { port: 0, host: "127.0.0.1" });
  t.after(() => app.close());
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  assert.equal((await fetch(`${origin}/api/runtime-issues`)).status, 401);
  const boot = await (await fetch(`${origin}/api/bootstrap`)).json();
  const response = await (
    await fetch(`${origin}/api/runtime-issues?taskId=${root.id}&limit=20`, {
      headers: { Authorization: `Bearer ${boot.token}` },
    })
  ).json();
  assert.equal(response.items.length, 20);
  assert.ok(response.nextOffset);
  assert.equal(response.total, 23);
  assert.equal(
    (await fetch(origin + "/api/runtime-issues/export")).status,
    401,
  );
  f.runtime.issues.report(work, {
    ...input,
    category: "permission",
    title: "外部文件访问被限制",
  });
  const params = new URLSearchParams({
    category: issue.category,
    taskId: root.id,
    botId: worker.id,
    limit: "1",
    offset: "20",
  });
  const exported = await fetch(
    origin + "/api/runtime-issues/export?" + params,
    { headers: { Authorization: "Bearer " + boot.token } },
  );
  assert.match(exported.headers.get("content-disposition"), /attachment/);
  const full = await exported.json();
  assert.equal(full.total, 23);
  assert.equal(new Set(full.items.map((i) => i.id)).size, 23);
  assert.ok(
    full.items.every(
      (i) => i.category === issue.category && i.botId === worker.id,
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(full),
    /private-key-for-test|other-secret/,
  );
  const snapshot = f.runtime.issues.exportAll({ taskId: root.id });
  const header = (await snapshot.next()).value;
  f.runtime.issues.report(work, { ...input, title: "导出期间新增" });
  let body = header;
  for await (const part of snapshot) body += part;
  assert.equal(JSON.parse(body).items.length, 24);
  assert.equal(f.runtime.issues.list({ taskId: root.id }).total, 25);
});

test(
  "research partial -> precise followup -> writer file -> independent review -> one verified local publication",
  { timeout: 120000 },
  async (t) => {
    const posts = [];
    let verified = 0;
    const site = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.method === "POST") {
        posts.push(JSON.parse(Buffer.concat(chunks).toString()));
        return res.end(
          JSON.stringify({ url: `${origin}/article/1`, published: true }),
        );
      }
      verified++;
      res.end(JSON.stringify(posts[0]));
    });
    await new Promise((r) => site.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${site.address().port}`;
    t.after(() => {
      site.closeAllConnections();
      return new Promise((r) => site.close(r));
    });
    const f = controlFixture(t);
    f.store.patch("settings", "global", { allowLocalNetwork: true });
    const researcher = f.runtime.saveBot({ name: "选题" }),
      writer = f.runtime.saveBot({ name: "主笔" }),
      reviewer = f.runtime.saveBot({ name: "审核" }),
      publisher = f.runtime.saveBot({ name: "群外发布" });
    const group = f.runtime.saveGroup({
      name: "文章接力",
      members: [f.bot.id, researcher.id, writer.id, reviewer.id],
      leaderId: f.bot.id,
      reviewerId: reviewer.id,
    });
    const root = f.runtime.enqueue({
      botId: f.bot.id,
      conversationId: `group:${group.id}`,
      goal: "先完成一篇经过审核且能访问的文章，再扩量。",
    });
    const article =
      "# 有来源的文章\n第一篇的具体正文。核对日期为周二，来源为隔离测试资料 A。";
    const action = {
      name: "http_request",
      args: {
        url: origin + "/publish",
        method: "POST",
        body: JSON.stringify({ title: "第一篇", article }),
        connectionId: "",
      },
    };
    let mainPhase = 0,
      researchReads = 0,
      partialSeen = false;
    const events = (messages) => {
      const calls = messages.flatMap((m) => m.tool_calls || []);
      return messages
        .filter((m) => m.role === "tool")
        .map((m) => ({
          name: calls.find((c) => c.id === m.tool_call_id)?.function.name,
          result: JSON.parse(m.content),
        }));
    };
    f.runtime.contexts.search = (args) => ({
      entries: [
        {
          ref: `context:${args.offset}`,
          content: `confirmed fact ${args.offset}`,
        },
      ],
    });
    f.runtime.complete = async (bot, messages, schemas) => {
      const es = events(messages),
        find = (name) => es.findLast((e) => e.name === name),
        last = es.at(-1)?.result;
      if (bot.id === researcher.id) {
        if (bot._requestToolChoice === "none")
          return say(
            "选题 A 已能写作：人物、经过均有来源 A，日期需要再核对，其他候选不必等待。资料和缺口已明确。",
          );
        if (JSON.stringify(messages).includes("只补日期为周二"))
          return say("日期已核对为周二，其他事实沿用阶段材料，研究完成。");
        return call("history_search", {
          query: "fact",
          scope: "task",
          offset: ++researchReads,
        });
      }
      if (bot.id === writer.id) {
        assert.match(JSON.stringify(messages), /选题 A/);
        return find("file_write")
          ? say("第一篇正文已保存到 article.md，尚未发布。")
          : call("file_write", {
              path: "article.md",
              content: article,
              expectedHash: "",
            });
      }
      if (bot.id === reviewer.id)
        return find("review_decision")
          ? say("审核通过，正文与待发布参数一致。")
          : call("review_decision", {
              approved: true,
              reason: "已核对具体正文、来源及目标本地网站；同意本次发布。",
            });
      if (bot.id === publisher.id) {
        if (!find("file_read"))
          return call("file_read", { path: "article.md" });
        assert.equal(find("file_read").result.content, article);
        if (!find("request_review"))
          return call("request_review", {
            action: JSON.stringify(action),
            evidence: `正文：${article}；请核对与发布参数一致。`,
          });
        if (!find("wait_for_tasks"))
          return call("wait_for_tasks", {
            taskIds: [find("request_review").result.taskId],
          });
        if (!find("http_request")) return call(action.name, action.args);
        if (es.filter((e) => e.name === "http_request").length === 1) {
          assert.equal(last.status, 200);
          return call("http_request", {
            method: "GET",
            url: origin + "/article/1",
            body: "",
            connectionId: "",
          });
        }
        assert.equal(JSON.parse(last.text).article, article);
        return say(`发布已验证：${origin}/article/1`);
      }
      const researchTask = f.store
        .all("tasks")
        .find((t) => t.botId === researcher.id && t.parentId === root.id);
      const writingTask = f.store
        .all("tasks")
        .find((t) => t.botId === writer.id && t.parentId === root.id);
      const publishingTask = f.store
        .all("tasks")
        .find((t) => t.botId === publisher.id && t.parentId === root.id);
      switch (mainPhase++) {
        case 0:
          return call("delegate_task", {
            botId: researcher.id,
            task: "为第一篇找出可用选题；尽早交付已有事实和缺口。",
          });
        case 1:
          return call("wait_for_tasks", { taskIds: [researchTask.id] });
        case 2:
          assert.equal(last[0].partial, true);
          assert.match(last[0].result, /选题 A/);
          partialSeen = true;
          return call("send_task_message", {
            taskId: researchTask.id,
            content: "只补日期为周二的来源，已有事实不再重查。",
            resume: true,
          });
        case 3:
          return call("delegate_task", {
            botId: writer.id,
            task: "沿用选题 A 已核实事实写第一篇，日期补充为周二；保存具体正文，交给审核发布。",
          });
        case 4:
          return call("wait_for_tasks", { taskIds: [writingTask.id] });
        case 5:
          return call("delegate_task", {
            botId: publisher.id,
            task: "读取收到的 article.md，审核后发布并检查实际页面。",
            artifactIds: last[0].artifacts.map((a) => a.id),
          });
        case 6:
          return call("wait_for_tasks", { taskIds: [publishingTask.id] });
        default:
          assert.equal(posts.length, 1);
          assert.ok(verified > 0);
          return say(`一篇已完成审核并发布，实际页面 ${origin}/article/1`);
      }
    };
    const until = Date.now() + 60000;
    while (
      Date.now() < until &&
      !["completed", "failed"].includes(f.store.get("tasks", root.id).status)
    ) {
      f.runtime.tick();
      await new Promise((r) => setTimeout(r, 10));
    }
    const tasks = f.store.all("tasks");
    assert.equal(
      f.store.get("tasks", root.id).status,
      "completed",
      JSON.stringify(
        tasks.map(({ goal, status, error }) => ({ goal, status, error })),
      ),
    );
    assert.equal(partialSeen, true);
    assert.equal(researchReads, 24);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].article, article);
    assert.ok(verified > 0);
    assert.equal(f.store.all("reviews")[0].status, "approved");
    assert.equal(f.store.all("approvals").length, 0);
    assert.ok(
      f.store
        .messages(root.conversationId)
        .some((m) => m.handoff?.stage === "message_read"),
    );
    await f.restart();
    f.runtime.tick();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(posts.length, 1);
  },
);
