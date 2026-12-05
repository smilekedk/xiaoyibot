import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime, Suspend } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { describeApproval } from "../shared/approval-description.mjs";

function fixture(t) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/team-management-"));
  const store = new Store(directory),
    vault = new Vault(directory);
  const runtime = new Runtime(store, vault, {
    workspace: path.join(directory, "work"),
    autostart: false,
    complete: async () => ({
      role: "assistant",
      content: "已经完成所委派的工作，结果是 42。",
    }),
  });
  const manager = runtime.saveBot({
    id: store.all("bots")[0].id,
    name: "主 Bot",
    teamManagement: "enabled",
    permissions: {
      browser: "deny",
      shell: "deny",
      desktop: "deny",
      files: true,
      network: false,
    },
  });
  const root = runtime.enqueue({
    botId: manager.id,
    goal: "按需组建团队并完成交付",
  });
  let seq = 0;
  const execute = async (task, name, args = {}, callId = `call-${++seq}`) =>
    JSON.parse(
      await runtime.executeCall(
        store.get("tasks", task.id),
        runtime.getBot(task.botId),
        {
          id: callId,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
        new AbortController().signal,
      ),
    );
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  return { store, vault, runtime, manager, root, execute };
}

test("private manager creates named specialists with instructions/keywords, groups and real child handoff", async (t) => {
  const f = fixture(t),
    { root, runtime, store, execute } = f;
  assert.match(runtime.groups.prompt(f.manager, root), /create_group/);
  const spec = {
    name: "数据核对员",
    role: "数据校验",
    instructions: "验证数字并返回可核查的结论。",
    keywords: ["数据", "核对", "数据"],
  };
  const created = await execute(root, "create_bot", spec);
  assert.ok(created.botId, JSON.stringify(created));
  const bot = store.get("bots", created.botId);
  assert.equal(bot.instructions, spec.instructions);
  assert.deepEqual(bot.keywords, ["数据", "核对"]);
  assert.equal(bot.teamManagement, "disabled");
  assert.deepEqual(bot.permissions, f.manager.permissions);
  assert.ok(store.get("botLibraries", bot.id));
  assert.equal(created.inGroup, false);
  assert.equal((await execute(root, "create_bot", spec)).botId, bot.id);
  const listed = await execute(root, "list_bots", { scope: "all" });
  assert.deepEqual(listed.find((item) => item.id === bot.id).keywords, [
    "数据",
    "核对",
  ]);
  const group = await execute(root, "create_group", {
    name: "临时项目协作群",
    description: "一起交付准确结果",
    botIds: [bot.id],
    reviewerId: bot.id,
  });
  assert.ok(group.groupId, JSON.stringify(group));
  assert.deepEqual(group.members, [f.manager.id, bot.id]);
  const replay = await execute(root, "create_group", {
    name: "临时项目协作群",
    botIds: [bot.id],
  });
  assert.equal(replay.groupId, group.groupId);
  assert.equal(store.all("groups").length, 1);
  const assigned = await execute(root, "delegate_task", {
    botId: bot.id,
    groupId: group.groupId,
    task: "只回复 6 × 7 的计算结果",
  });
  assert.ok(assigned.taskId, JSON.stringify(assigned));
  let child = store.get("tasks", assigned.taskId);
  assert.equal(child.conversationId, `group:${group.groupId}`);
  assert.equal(child.parentId, root.id);
  assert.equal(child.rootId, root.id);
  assert.deepEqual(
    child.knowledgeContext,
    root.knowledgeContext,
    "dispatch must retain original scope rather than import unrelated group instructions",
  );
  assert.equal(runtime.groups.isManager(bot, child), false);
  await runtime.run(child.id, new AbortController().signal);
  child = store.get("tasks", child.id);
  assert.equal(child.status, "completed", JSON.stringify(child));
  const results = await execute(root, "wait_for_tasks", {
    taskIds: [child.id],
  });
  assert.equal(results[0].status, "completed");
  assert.match(results[0].result, /42/);
  const dissolved = await execute(root, "dissolve_group", {
    groupId: group.groupId,
    reason: "项目交付完成",
  });
  assert.equal(dissolved.archived, true);
  assert.ok(store.get("bots", bot.id));
  assert.ok(
    store
      .messages(`group:${group.groupId}`)
      .some((message) => /42/.test(message.content)),
  );
  assert.equal(store.all("approvals").length, 0);
});

test("group owner works in private but membership, revocation, review and inherited scopes cannot grant management", async (t) => {
  const f = fixture(t),
    { root, runtime, store, execute } = f;
  runtime.saveBot({ id: f.manager.id, teamManagement: "auto" });
  assert.match(
    (await execute(root, "create_bot", { name: "无主群" })).error,
    /无权/,
  );
  const group = runtime.saveGroup({
    name: "自己负责的群",
    members: [f.manager.id],
    leaderId: f.manager.id,
  });
  assert.ok((await execute(root, "create_bot", { name: "私聊可建" })).botId);
  const other = runtime.saveBot({
    name: "其他负责人",
    teamManagement: "enabled",
  });
  const foreign = runtime.saveGroup({
    name: "别人负责的群",
    members: [other.id, f.manager.id],
    leaderId: other.id,
  });
  assert.match(
    (
      await execute(root, "add_bot_to_group", {
        botId: other.id,
        groupId: foreign.id,
      })
    ).error,
    /无权/,
  );
  assert.match(
    (
      await execute(root, "dissolve_group", {
        groupId: foreign.id,
        reason: "不允许",
      })
    ).error,
    /无权/,
  );
  runtime.saveGroup({ id: group.id, allowBotManagement: false });
  assert.match(
    (
      await execute(root, "create_group", {
        name: "撤销权限后不可建",
        botIds: [],
      })
    ).error,
    /无权/,
  );
  runtime.saveBot({ id: f.manager.id, teamManagement: "enabled" });
  const disabledGroupTask = runtime.enqueue({
    conversationId: `group:${group.id}`,
    goal: "群里仍然禁用",
  });
  assert.match(
    (await execute(disabledGroupTask, "create_bot", { name: "群里绕过" }))
      .error,
    /无权/,
  );
  const review = runtime.enqueue({
    botId: f.manager.id,
    goal: "仅审核",
    reviewId: "review",
  });
  assert.match(
    (await execute(review, "create_group", { name: "审核绕过", botIds: [] }))
      .error,
    /无权/,
  );
  const upstream = runtime.enqueue({ botId: other.id, goal: "委派" });
  const inherited = runtime.enqueue({
    botId: f.manager.id,
    parentId: upstream.id,
    goal: "受托任务",
    source: "delegation",
  });
  assert.match(
    (await execute(inherited, "create_bot", { name: "借用管理员" })).error,
    /无权/,
  );
  runtime.saveBot({ id: f.manager.id, teamManagement: "disabled" });
  assert.match(
    (await execute(root, "create_bot", { name: "关闭后不可建" })).error,
    /无权/,
  );
  assert.ok(store.get("groups", foreign.id));
});

test("dissolution blocks unfinished tasks, then pauses plans and keeps history, memories and results", async (t) => {
  const f = fixture(t),
    { root, runtime, store, execute } = f;
  const bot = runtime.saveBot({ name: "执行者" });
  const group = await execute(root, "create_group", {
    name: "待结束的群",
    botIds: [bot.id],
  });
  const childReceipt = await execute(root, "delegate_task", {
    groupId: group.groupId,
    botId: bot.id,
    task: "尚未完成",
  });
  const child = store.get("tasks", childReceipt.taskId);
  store.patch("tasks", child.id, { status: "paused" });
  store.put("memories", {
    id: "remember",
    scope: `group:${group.groupId}`,
    content: "保留的项目要求",
  });
  store.put("schedules", {
    id: "plan",
    botId: bot.id,
    conversationId: `bot:${bot.id}`,
    scopeConversationId: `group:${group.groupId}`,
    enabled: true,
    kind: "interval",
    minutes: 60,
  });
  let result = await execute(root, "dissolve_group", {
    groupId: group.groupId,
    reason: "结束协作",
  });
  assert.equal(result.blocked, true);
  assert.equal(store.get("groups", group.groupId).archived, false);
  assert.equal(store.get("schedules", "plan").enabled, true);
  const cancelled = await execute(root, "control_delegated_task", {
    taskId: child.id,
    action: "cancel",
  });
  assert.ok(!cancelled.error, JSON.stringify(cancelled));
  result = await execute(root, "dissolve_group", {
    groupId: group.groupId,
    reason: "已确认取消受托工作",
  });
  assert.equal(result.archived, true);
  assert.equal(store.get("schedules", "plan").enabled, false);
  assert.ok(store.get("memories", "remember"));
  assert.ok(store.get("tasks", child.id));
  assert.deepEqual(await execute(root, "list_groups"), []);
  assert.equal(
    (await execute(root, "list_groups", { includeArchived: true }))[0].archived,
    true,
  );
  assert.equal(
    (
      await execute(root, "dissolve_group", {
        groupId: group.groupId,
        reason: "重复请求",
      })
    ).reused,
    true,
  );
  assert.throws(
    () =>
      runtime.enqueue({
        conversationId: `group:${group.groupId}`,
        goal: "不能再开工",
      }),
    /撤销/,
  );
  assert.throws(
    () => runtime.uploads.validateConversation(`group:${group.groupId}`),
    /撤销/,
  );
  assert.throws(
    () =>
      runtime.enqueue({
        botId: bot.id,
        source: "schedule:plan",
        goal: "不能从私聊计划绕过",
      }),
    /撤销/,
  );
  const server = await serve(runtime, { port: 0 });
  t.after(() => server.close());
  const { token } = await fetch(`${server.url}/api/bootstrap`).then(
    (response) => response.json(),
  );
  const response = await fetch(`${server.url}/api/schedules`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...store.get("schedules", "plan"),
      prompt: "不能恢复",
      enabled: true,
    }),
  });
  assert.ok(response.status >= 400);
  assert.match((await response.json()).error, /撤销/);
});

test("manager can dissolve its current finished group and replay after an interrupted tool journal", async (t) => {
  const f = fixture(t),
    { runtime, store, execute } = f;
  const group = runtime.saveGroup({
    name: "当前群",
    members: [f.manager.id],
    leaderId: f.manager.id,
  });
  const root = runtime.enqueue({
    conversationId: `group:${group.id}`,
    goal: "撤销本群",
  });
  const args = { groupId: group.id, reason: "工作完成" };
  assert.equal(
    (await execute(root, "dissolve_group", args, "archive-call")).archived,
    true,
  );
  store.saveCall({
    id: `${root.id}:archive-call`,
    taskId: root.id,
    status: "started",
    effect: false,
  });
  const replay = await execute(root, "dissolve_group", args, "archive-call");
  assert.equal(replay.archived, true, JSON.stringify(replay));
  assert.match(
    (await execute(root, "create_bot", { name: "撤销群内不再创建" })).error,
    /无权/,
  );
});

test("group size, site boundary and read-only mode apply to autonomous management", async (t) => {
  const f = fixture(t),
    { root, runtime, store, execute } = f;
  const workers = Array.from({ length: 8 }, (_, n) =>
    runtime.saveBot({ name: `成员${n}` }),
  );
  assert.match(
    (
      await execute(root, "create_group", {
        name: "超员",
        botIds: workers.map((b) => b.id),
      })
    ).error,
    /8/,
  );
  assert.equal(store.all("groups").length, 0);
  const group = await execute(root, "create_group", {
    name: "满员",
    botIds: workers.slice(0, 7).map((b) => b.id),
  });
  assert.equal(group.members.length, 8);
  for (const worker of workers)
    store.patch("bots", worker.id, {
      createdByBotId: f.manager.id,
      creationRootId: root.rootId,
    });
  const reusedAtCapacity = await execute(root, "create_bot", {
    name: workers[0].name,
    groupId: group.groupId,
  });
  assert.equal(reusedAtCapacity.botId, workers[0].id);
  assert.equal(reusedAtCapacity.inGroup, true);
  assert.equal(reusedAtCapacity.reused, true);
  assert.equal(store.all("bots").length, 9);
  assert.match(
    (
      await execute(root, "add_bot_to_group", {
        groupId: group.groupId,
        botId: workers[7].id,
      })
    ).error,
    /已满/,
  );
  runtime.saveGroup({ id: group.groupId, siteOrigin: "https://other.example" });
  assert.match(
    (
      await execute(root, "delegate_task", {
        botId: workers[0].id,
        groupId: group.groupId,
        task: "不能串网站",
      })
    ).error,
    /网站/,
  );
  runtime.saveBot({ id: f.manager.id, accessMode: "read_only" });
  assert.match(
    (await execute(root, "create_bot", { name: "只读不能建" })).error,
    /只读/,
  );
  assert.match(
    (await execute(root, "create_group", { name: "只读不能建群", botIds: [] }))
      .error,
    /只读/,
  );
  assert.match(
    (
      await execute(root, "dissolve_group", {
        groupId: group.groupId,
        reason: "只读不可撤销",
      })
    ).error,
    /只读/,
  );
});

test("ask-all approvals describe actual target; revocation prevents approved creation; metadata validates", async (t) => {
  const f = fixture(t),
    { root, runtime, store, execute } = f;
  store.patch("settings", "global", { operationPolicy: "ask_all" });
  const args = { name: "明确的新群", description: "核查数字", botIds: [] };
  await assert.rejects(
    execute(root, "create_group", args, "create-approval"),
    (error) => error instanceof Suspend && error.status === "waiting_approval",
  );
  const approval = store.all("approvals")[0];
  const detail = describeApproval(approval, {
    tasks: [root],
    bots: [f.manager],
    groups: [],
  });
  assert.match(JSON.stringify(detail), /明确的新群/);
  const ungrouped = describeApproval(
    {
      ...approval,
      name: "create_bot",
      args: { name: "独立成员", groupId: "target", addToGroup: false },
    },
    {
      tasks: [root],
      bots: [f.manager],
      groups: [{ id: "target", name: "不应显示为加入的群" }],
    },
  );
  assert.match(JSON.stringify(ungrouped), /不自动入群/);
  assert.doesNotMatch(JSON.stringify(ungrouped), /不应显示为加入的群/);
  runtime.answer(approval.id, true);
  runtime.saveBot({ id: f.manager.id, teamManagement: "disabled" });
  assert.match(
    (await execute(root, "create_group", args, "create-approval")).error,
    /无权/,
  );
  assert.equal(store.all("groups").length, 0);
  assert.throws(
    () => runtime.saveBot({ name: "坏关键词", keywords: "not-array" }),
    /关键词/,
  );
  assert.throws(
    () => runtime.saveBot({ name: "坏权限", teamManagement: true }),
    /权限/,
  );
});
