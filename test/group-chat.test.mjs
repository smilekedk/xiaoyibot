import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime, Suspend } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { modelKeyId } from "../server/model-connections.mjs";

const say = (content) => ({ role: "assistant", content });
const toolCall = (name, args, id = name) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

test("coordinator sees real assignments and existing specialists, not greeting replies as work", async (t) => {
  const f = fixture(t),
    root = f.root({ goal: "团队完成第一篇文章", groupParticipation: true });
  const prepared = f.runtime.groups.prepareReplies(root);
  let prompt = f.runtime.groups.prompt(f.bots[0], prepared);
  assert.match(prompt, /实际工作分派 0 项/);
  assert.match(prompt, /成员尚未收到执行任务/);
  assert.match(prompt, /delegate_task/);
  const delegated = await f.execute(root, "delegate_task", {
    botId: f.bots[1].id,
    task: "第一篇中文定稿及出处，交给主 Bot 填写，勿操作后台",
  });
  const task = f.store.get("tasks", delegated.taskId);
  assert.equal(task.conversationId, f.conversation);
  prompt = f.runtime.groups.prompt(f.bots[0], prepared);
  assert.match(prompt, /实际工作分派 1 项/);
  const assignments = f.runtime.deliveries.assignments(root);
  assert.equal(assignments.length, 1);
  assert.equal(assignments[0].botId, f.bots[1].id);
  assert.ok(
    !assignments.some((a) => a.taskId === prepared.groupChat.replyTaskIds[0]),
  );
  // A private project of the same Bot must not show in this group's work state.
  const privateTask = f.runtime.enqueue({
    botId: f.bots[0].id,
    goal: "PRIVATE OTHER SITE",
  });
  await f.execute(privateTask, "delegate_task", {
    botId: f.bots[1].id,
    task: "PRIVATE UNRELATED WORK",
  });
  assert.equal(f.runtime.deliveries.assignments(root).length, 1);
  assert.ok(
    !f.runtime
      .executionContext(f.bots[0], root)
      .includes("PRIVATE UNRELATED WORK"),
  );
});
function fixture(t, count = 3) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/group-chat-"));
  const store = new Store(directory),
    vault = new Vault(directory);
  const f = { store, vault, directory };
  f.runtime = new Runtime(store, vault, {
    workspace: path.join(directory, "workspace"),
    autostart: false,
    complete: async (bot) => say(`${bot.name} 在线`),
  });
  const owner = f.runtime.saveBot({
    id: store.all("bots")[0].id,
    name: "管理员",
    model: "local-admin",
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "TEST-SECRET-ADMIN",
    permissions: {
      browser: "deny",
      shell: "deny",
      desktop: "ask",
      files: true,
      network: false,
    },
  });
  f.bots = [
    owner,
    ...Array.from({ length: count - 1 }, (_, n) =>
      f.runtime.saveBot({ name: `成员 ${n + 1}`, model: `local-${n + 1}` }),
    ),
  ];
  f.group = f.runtime.saveGroup({
    name: "内容团队",
    description: "仅甲网站任务背景",
    siteOrigin: "https://a.example",
    members: f.bots.map((b) => b.id),
    leaderId: owner.id,
    reviewerId: f.bots.at(-1).id,
  });
  f.conversation = `group:${f.group.id}`;
  f.root = (extra = {}) =>
    f.runtime.enqueue({
      botId: owner.id,
      conversationId: f.conversation,
      goal: "大家好",
      ...extra,
    });
  let seq = 0;
  f.execute = (task, name, args = {}, callId = `call-${++seq}`) =>
    f.runtime
      .executeCall(
        store.get("tasks", task.id),
        f.runtime.getBot(task.botId),
        toolCall(name, args, callId),
        new AbortController().signal,
      )
      .then(JSON.parse);
  t.after(async () => {
    await f.runtime.close();
    store.close();
  });
  return f;
}
async function pump(f, condition, limit = 500) {
  for (let n = 0; n < limit; n++) {
    f.runtime.tick();
    if (condition()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(
    JSON.stringify(
      f.store
        .all("tasks")
        .map(({ id, status, error }) => ({ id, status, error })),
    ),
  );
}
async function api(f, t) {
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const { token } = await (await fetch(`${server.url}/api/bootstrap`)).json();
  return async (body) => {
    const response = await fetch(`${server.url}/api/chat`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        conversationId: f.conversation,
        content: "大家好",
        ...body,
      }),
    });
    return { status: response.status, body: await response.json() };
  };
}

test("default group chat gets eight real model replies and only the coordinator can execute work", async (t) => {
  const f = fixture(t, 8),
    post = await api(f, t),
    requests = [];
  f.runtime.complete = async (bot, messages, tools) => {
    requests.push({ botId: bot.id, model: bot.model });
    if (bot.id !== f.bots[0].id) {
      assert.ok(
        !tools.some((tool) =>
          [
            "file_write",
            "create_bot",
            "delegate_task",
            "spawn_agent",
            "http_request",
          ].includes(tool.function.name),
        ),
      );
      assert.match(
        messages
          .filter((m) => m.role === "system")
          .map((m) => m.content)
          .join("\n"),
        /当前是群聊回应环节/,
      );
    } else {
      const results = messages
        .filter((m) => m.role === "tool")
        .flatMap((m) => JSON.parse(m.content));
      assert.equal(results.length, 7);
      assert.ok(results.every((r) => r.status === "completed"));
    }
    return say(`${bot.name} 在线，负责 ${bot.role}`);
  };
  const { status, body: root } = await post({});
  assert.equal(status, 200);
  await pump(f, () => f.store.get("tasks", root.id).status === "completed");
  assert.equal(requests.length, 8);
  assert.deepEqual(
    new Set(requests.map((r) => r.botId)),
    new Set(f.bots.map((b) => b.id)),
  );
  assert.deepEqual(
    new Set(requests.map((r) => r.model)),
    new Set(f.bots.map((b) => b.model)),
  );
  assert.equal(
    f.store.messages(f.conversation).filter((m) => m.role === "user").length,
    1,
  );
  assert.equal(
    f.store.messages(f.conversation).filter((m) => m.role === "assistant")
      .length,
    8,
  );
  assert.equal(
    f.store.messages(f.conversation).filter((m) => m.role === "handoff").length,
    0,
  );
  assert.equal(f.store.all("tasks").length, 8);
  for (let n = 0; n < 4; n++) f.runtime.tick();
  assert.equal(
    f.store.all("tasks").length,
    8,
    "Bot replies do not create more rounds",
  );
});

test("explicit group recipients and private chat do not fan out; independent rounds do not share context", async (t) => {
  const f = fixture(t),
    post = await api(f, t);
  const directed = (await post({ botId: f.bots[1].id, content: "只问一个人" }))
    .body;
  const privateTask = (
    await post({ conversationId: `bot:${f.bots[0].id}`, content: "私人话题" })
  ).body;
  const a = (await post({ content: "ROUND_A_ONLY", mode: "new" })).body;
  const b = (
    await post({
      content: "ROUND_B_ONLY",
      mode: "new",
      siteOrigin: "https://b.example",
    })
  ).body;
  f.runtime.complete = async (bot, messages) => {
    const text = JSON.stringify(messages);
    assert.ok(
      !(text.includes("ROUND_A_ONLY") && text.includes("ROUND_B_ONLY")),
    );
    if (text.includes("ROUND_B_ONLY"))
      assert.ok(!text.includes("https://a.example"));
    assert.ok(!(text.includes("私人话题") && /ROUND_[AB]_ONLY/.test(text)));
    return say(`${bot.name} 已回复`);
  };
  await pump(f, () =>
    [directed, privateTask, a, b].every(
      (r) => f.store.get("tasks", r.id).status === "completed",
    ),
  );
  assert.equal(
    f.store.all("tasks").filter((r) => r.rootId === directed.id).length,
    1,
  );
  assert.equal(
    f.store.all("tasks").filter((r) => r.rootId === privateTask.id).length,
    1,
  );
  for (const root of [a, b]) {
    const tasks = f.store.all("tasks").filter((r) => r.rootId === root.id);
    assert.equal(tasks.length, 3);
    assert.ok(
      tasks.every(
        (r) =>
          r.knowledgeContext.siteOrigin === root.knowledgeContext.siteOrigin,
      ),
    );
  }
});

test("discussion tool restrictions are enforced at execution and only this round's attachments can be read", async (t) => {
  const f = fixture(t),
    root = f.root({ groupParticipation: true });
  writeFileSync(
    path.join(f.runtime.workspace, "current.txt"),
    "THIS_ATTACHMENT",
  );
  writeFileSync(
    path.join(f.runtime.workspace, "unrelated.txt"),
    "FOREIGN_FILE",
  );
  const upload = f.store.put("uploads", {
    id: "current-upload",
    workspace: f.runtime.workspace,
    path: "current.txt",
    name: "current.txt",
    taskId: root.id,
    status: "attached",
  });
  f.store.patch("tasks", root.id, { attachmentIds: [upload.id] });
  await f.runtime.run(root.id, new AbortController().signal);
  const member = f.store
    .all("tasks")
    .find((r) => r.source === "group-discussion");
  for (const [name, args] of [
    [
      "file_write",
      { path: "unexpected.txt", content: "bad", expectedHash: "" },
    ],
    ["create_bot", { name: "越权成员" }],
    ["add_bot_to_group", { botId: f.bots[0].id }],
    ["delegate_task", { botId: f.bots[2].id, task: "重复执行" }],
    ["spawn_agent", { name: "临时", role: "操作", task: "重复" }],
  ])
    assert.match((await f.execute(member, name, args)).error, /群聊回应/);
  assert.equal(
    existsSync(path.join(f.runtime.workspace, "unexpected.txt")),
    false,
  );
  assert.match(
    (await f.execute(member, "file_read", { path: "unrelated.txt" })).error,
    /本轮用户附件/,
  );
  assert.equal(
    (await f.execute(member, "file_read", { path: "current.txt" })).content,
    "THIS_ATTACHMENT",
  );
  assert.equal(f.store.all("bots").length, 3);
});

test("group rounds resume after restart without duplicate replies and one failed model does not silence the group", async (t) => {
  const f = fixture(t),
    root = f.root({ groupParticipation: true });
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", root.id).status, "waiting_children");
  const childIds = f.store
    .all("tasks")
    .filter((r) => r.parentId === root.id)
    .map((r) => r.id);
  await f.runtime.close();
  f.runtime = new Runtime(f.store, f.vault, {
    autostart: false,
    complete: async (bot, messages) => {
      if (bot.id === f.bots[1].id) throw new Error("模拟 API 不可用");
      if (bot.id === f.bots[0].id)
        assert.match(JSON.stringify(messages), /模拟 API 不可用/);
      return say(`${bot.name} 已回应`);
    },
  });
  await pump(f, () => f.store.get("tasks", root.id).status === "completed");
  assert.deepEqual(
    f.store
      .all("tasks")
      .filter((r) => r.parentId === root.id)
      .map((r) => r.id),
    childIds,
  );
  assert.equal(
    f.store.messages(f.conversation).filter((m) => m.role === "assistant")
      .length,
    2,
  );
  assert.equal(
    f.store.messages(f.conversation).filter((m) => m.role === "task_status")
      .length,
    1,
  );
});

test("steering appears once and pause or cancel affects only the selected discussion round", async (t) => {
  const f = fixture(t),
    a = f.root({ groupParticipation: true }),
    b = f.root({ groupParticipation: true, goal: "另一轮" });
  for (const root of [a, b])
    await f.runtime.run(root.id, new AbortController().signal);
  f.runtime.control(a.id, "steer", "只补充第一轮");
  assert.equal(
    f.store.messages(f.conversation).filter((m) => m.content === "只补充第一轮")
      .length,
    1,
  );
  f.runtime.control(a.id, "pause");
  assert.ok(
    f.store
      .all("tasks")
      .filter((r) => r.rootId === a.id)
      .every((r) => r.status === "paused"),
  );
  f.runtime.control(a.id, "resume");
  f.runtime.control(a.id, "cancel");
  assert.ok(
    f.store
      .all("tasks")
      .filter((r) => r.rootId === a.id)
      .every((r) => r.status === "cancelled"),
  );
  assert.ok(
    f.store
      .all("tasks")
      .filter((r) => r.rootId === b.id)
      .every(
        (r) =>
          !["paused", "cancelled"].includes(r.status) && !r.steering.length,
      ),
  );
});

test("corrections to queued rounds reach members created later without duplicating the user's message", async (t) => {
  const f = fixture(t),
    root = f.root({ groupParticipation: true });
  f.runtime.control(root.id, "steer", "QUEUED_CORRECTION: 只讨论，不执行");
  const seen = new Set();
  f.runtime.complete = async (bot, messages) => {
    assert.match(JSON.stringify(messages), /QUEUED_CORRECTION/);
    seen.add(bot.id);
    return say(`${bot.name} 按新要求回应`);
  };
  await pump(f, () => f.store.get("tasks", root.id).status === "completed");
  assert.equal(seen.size, 3);
  assert.equal(
    f.store
      .messages(f.conversation)
      .filter((m) => m.content.includes("QUEUED_CORRECTION")).length,
    1,
  );
});

test("bounded group replies do not consume the execution delegation quota", async (t) => {
  const f = fixture(t, 8),
    root = f.root({ groupParticipation: true });
  await f.runtime.run(root.id, new AbortController().signal);
  for (let n = 0; n < 23; n++)
    f.runtime.enqueue({
      botId: f.bots[1].id,
      conversationId: f.conversation,
      parentId: root.id,
      source: "delegation",
      goal: `工作 ${n}`,
    });
  assert.throws(
    () =>
      f.runtime.enqueue({
        botId: f.bots[1].id,
        conversationId: f.conversation,
        parentId: root.id,
        source: "delegation",
        goal: "超额工作",
      }),
    /本轮协作任务达到上限/,
  );
  assert.equal(
    f.store.all("tasks").filter((t) => t.source === "group-discussion").length,
    7,
  );
});

test("administrator creates a permanent Bot, binds existing models without exposing keys and adds existing Bots", async (t) => {
  const f = fixture(t),
    root = f.root();
  f.store.patch("bots", f.bots[0].id, {
    outputMode: undefined,
    maxOutputTokens: 4096,
  });
  const created = await f.execute(
    root,
    "create_bot",
    { name: "新写作助手", presetId: "writer-zh" },
    "create-one",
  );
  assert.ok(!created.error, JSON.stringify(created));
  const bot = f.store.get("bots", created.botId);
  assert.equal(bot.modelConnectionId, f.bots[0].modelConnectionId);
  assert.equal(bot.model, f.bots[0].model);
  assert.equal(
    bot.outputMode,
    "model",
    "a legacy administrator must not force its old 4096 default onto new Bots",
  );
  assert.deepEqual(bot.permissions, f.bots[0].permissions);
  assert.match(bot.instructions, /中文/);
  assert.equal(bot.instructions.includes(f.group.description), false);
  assert.equal(f.vault.get(modelKeyId(bot)), "TEST-SECRET-ADMIN");
  assert.equal(f.vault.has(bot.id), false);
  assert.ok(!JSON.stringify(created).includes("SECRET"));
  assert.equal(
    (
      await f.execute(
        root,
        "create_bot",
        { name: "新写作助手", presetId: "writer-zh" },
        "create-one",
      )
    ).botId,
    bot.id,
  );
  const outside = f.runtime.saveBot({
    name: "图片助手",
    model: "local-image-writer",
    baseUrl: "http://127.0.0.1:9/another",
    apiKey: "OTHER-SECRET",
  });
  const profile = f.runtime.modelConnections
    .agentCandidates()
    .find((p) => p.connectionId === outside.modelConnectionId);
  const alternate = await f.execute(root, "create_bot", {
    name: "独立审核",
    modelProfileId: profile.id,
    addToGroup: false,
  });
  assert.equal(f.store.get("bots", alternate.botId).model, outside.model);
  assert.equal(alternate.inGroup, false);
  assert.equal(
    (await f.execute(root, "add_bot_to_group", { botId: alternate.botId }))
      .inGroup,
    true,
  );
  const size = f.store.get("groups", f.group.id).members.length;
  await f.execute(root, "add_bot_to_group", { botId: alternate.botId });
  assert.equal(f.store.get("groups", f.group.id).members.length, size);
  assert.equal(
    f.store.get("groups", f.group.id).reviewerId,
    f.group.reviewerId,
  );
  assert.equal(f.store.all("modelConnections").length, 2);
  assert.equal(
    f.store.messages(f.conversation).filter((m) => m.role === "group_notice")
      .length,
    3,
  );
});

test("only the actual current group administrator can manage members, and revocation takes effect immediately", async (t) => {
  const f = fixture(t),
    root = f.root();
  const ordinary = f.root({ botId: f.bots[1].id });
  assert.match(
    (await f.execute(ordinary, "create_bot", { name: "非法" })).error,
    /无权/,
  );
  const privateTask = f.runtime.enqueue({
    botId: f.bots[0].id,
    goal: "私人任务",
  });
  assert.match(
    (await f.execute(privateTask, "add_bot_to_group", { botId: f.bots[1].id }))
      .error,
    /无权/,
  );
  const review = f.root({ reviewId: "review-only" });
  assert.match(
    (await f.execute(review, "create_bot", { name: "非法" })).error,
    /无权/,
  );
  f.runtime.saveGroup({ id: f.group.id, allowBotManagement: false });
  assert.match(
    (await f.execute(root, "create_bot", { name: "已撤销" })).error,
    /无权/,
  );
  f.runtime.saveGroup({
    id: f.group.id,
    allowBotManagement: true,
    leaderId: f.bots[1].id,
  });
  assert.match(
    (await f.execute(root, "create_bot", { name: "旧管理员" })).error,
    /无权/,
  );
  assert.equal(f.store.all("bots").length, 3);
});

test("full groups reject creation and invitations atomically; rolled back creation can safely be retried", async (t) => {
  const f = fixture(t, 7),
    root = f.root();
  const outside = f.runtime.saveBot({ name: "候补" });
  const before = f.store.all("bots").length;
  const saveGroup = f.runtime.saveGroup.bind(f.runtime);
  f.runtime.saveGroup = () => {
    throw new Error("模拟群组保存失败");
  };
  assert.match(
    (await f.execute(root, "create_bot", { name: "可重试" })).error,
    /保存失败/,
  );
  assert.equal(f.store.all("bots").length, before);
  f.runtime.saveGroup = saveGroup;
  const results = await Promise.all([
    f.execute(root, "create_bot", { name: "第八位" }),
    f
      .execute(root, "add_bot_to_group", { botId: outside.id })
      .catch((error) => ({ suspended: error instanceof Suspend })),
  ]);
  // Resource contention may suspend the second call, but never admit both.
  assert.equal(results.filter((r) => r.inGroup).length, 1);
  assert.equal(f.store.get("groups", f.group.id).members.length, 8);
  const count = f.store.all("bots").length;
  assert.match(
    (await f.execute(root, "create_bot", { name: "第九位" })).error,
    /已满 8/,
  );
  assert.match(
    (await f.execute(root, "add_bot_to_group", { botId: outside.id })).error,
    /已满 8/,
  );
  assert.equal(f.store.all("bots").length, count);
});

test("ask-all policy requires approval for administrator changes, and restart replay creates a single Bot", async (t) => {
  const f = fixture(t),
    root = f.root();
  f.store.patch("settings", "global", { operationPolicy: "ask_all" });
  const args = { name: "经授权创建" };
  await assert.rejects(
    f.execute(root, "create_bot", args, "approved-create"),
    (e) => e instanceof Suspend && e.status === "waiting_approval",
  );
  assert.equal(f.store.all("bots").length, 3);
  const approval = f.store.all("approvals")[0];
  f.runtime.answer(approval.id, true);
  const created = await f.execute(root, "create_bot", args, "approved-create");
  assert.ok(created.botId);
  await f.runtime.close();
  f.runtime = new Runtime(f.store, f.vault, { autostart: false });
  assert.equal(
    (await f.execute(root, "create_bot", args, "approved-create")).botId,
    created.botId,
  );
  // Also cover a crash between the atomic database write and the tool journal.
  f.store.saveCall({
    id: `${root.id}:approved-create`,
    taskId: root.id,
    status: "started",
    effect: false,
  });
  assert.equal(
    (await f.execute(root, "create_bot", args, "approved-create")).botId,
    created.botId,
  );
  assert.equal(f.store.all("bots").length, 4);
});
