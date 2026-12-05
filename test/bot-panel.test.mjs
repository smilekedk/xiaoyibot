import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { controlFixture } from "./control-fixture.mjs";
import { panelLibrary } from "../server/panel-library.mjs";
import {
  panelSchedules,
  panelConnections,
  scheduleState,
} from "../shared/bot-panel.mjs";
import { serve } from "../server/http.mjs";
import { triggerSchedule } from "../server/schedule-events.mjs";

test("right panel plans distinguish executor, originating group, and other members' private plans", () => {
  const plans = [
    { id: "a", botId: "A", conversationId: "bot:A", enabled: true },
    { id: "b", botId: "B", conversationId: "bot:B" },
    { id: "g", botId: null, conversationId: "group:G", enabled: true },
    {
      id: "delegated",
      botId: "A",
      conversationId: "bot:A",
      scopeConversationId: "group:G",
    },
    { id: "foreign", botId: null, conversationId: "group:H" },
  ];
  assert.deepEqual(
    panelSchedules(plans, "bot:A", "A")
      .map((s) => s.id)
      .sort(),
    ["a", "delegated"],
  );
  assert.deepEqual(
    panelSchedules(plans, "group:G", "A")
      .map((s) => s.id)
      .sort(),
    ["delegated", "g"],
  );
});

test("library paginates complete history, delegated artifacts and attachments without crossing conversation or workspace", async (t) => {
  const f = controlFixture(t);
  const a = f.root();
  const b = f.runtime.saveBot({ name: "其他工作区", botKind: "main" });
  await f.runtime.botWorkspaces.setDirectory(
    b.botWorkspaceId,
    path.join(f.directory, "work-b"),
  );
  const foreign = f.runtime.enqueue({ botId: b.id, goal: "B 私有内容" });
  const member = f.runtime.saveBot({ name: "成员" });
  const group = f.runtime.saveGroup({
    name: "群组",
    leaderId: f.bot.id,
    members: [f.bot.id, member.id],
  });
  const g = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "群组内容",
    conversationId: `group:${group.id}`,
  });
  const child = f.runtime.enqueue({
    botId: member.id,
    parentId: a.id,
    conversationId: `bot:${member.id}`,
    goal: "交付给 A 的文件",
  });
  for (const source of [a, child, foreign, g])
    for (let i = 0; i < 19; i++)
      f.store.put("artifacts", {
        id: `${source.id}:${i}`,
        taskId: source.id,
        name: "同名稿件.json",
        path: "稿件.json",
      });
  f.store.put("uploads", {
    id: "upload-a",
    name: "历史附件.txt",
    status: "attached",
    taskId: a.id,
    conversationId: a.conversationId,
  });
  f.store.put("uploads", {
    id: "draft-a",
    name: "未发送.txt",
    status: "draft",
    conversationId: a.conversationId,
  });
  f.store.put("uploads", {
    id: "foreign-upload",
    name: "B私有.txt",
    status: "attached",
    taskId: foreign.id,
    conversationId: foreign.conversationId,
  });
  // Make A old enough to fall outside the recent-state window.
  f.store.patch("tasks", a.id, { status: "completed" });
  f.store.patch("tasks", child.id, { status: "completed" });
  for (let i = 0; i < 260; i++)
    f.store.put("tasks", {
      id: `recent-${i}`,
      botId: b.id,
      conversationId: `bot:${b.id}`,
      goal: "recent",
      status: "completed",
    });
  assert.ok(!f.store.stateTasks().some((s) => s.id === a.id));
  const ids = [];
  let before;
  do {
    const page = panelLibrary(f.runtime, {
      conversationId: a.conversationId,
      before,
    });
    assert.ok(page.items.length <= 16);
    assert.ok(page.items.every((i) => [a.id, child.id].includes(i.taskId)));
    ids.push(...page.items.map((i) => i.id));
    before = page.next;
  } while (before);
  assert.equal(ids.length, 39);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes("upload-a"));
  assert.throws(
    () =>
      panelLibrary(f.runtime, {
        conversationId: a.conversationId,
        taskId: foreign.id,
      }),
    /不属于/,
  );
  assert.throws(
    () =>
      panelLibrary(f.runtime, { conversationId: a.conversationId, before: -1 }),
    /分页/,
  );
  assert.equal(
    panelLibrary(f.runtime, {
      conversationId: g.conversationId,
      query: "历史附件",
    }).items.length,
    0,
  );
  assert.equal(
    panelLibrary(f.runtime, {
      conversationId: a.conversationId,
      taskId: child.id,
    }).items.length,
    16,
  );
});

test("panel memory and skill selection uses task/site/group scopes without altering runtime knowledge or loading other tasks", async (t) => {
  const f = controlFixture(t);
  const a = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "网站 A",
    siteOrigin: "https://a.example",
  });
  const b = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "网站 B",
    siteOrigin: "https://b.example",
  });
  const preference = f.runtime.knowledge.saveUser("memories", {
    title: "通用偏好",
    content: "简短表达",
    scope: "global",
    category: "preference",
  });
  const website = f.runtime.knowledge.saveUser("memories", {
    title: "A 站要求",
    content: "仅限 A",
    scope: "site:https://a.example",
    category: "context",
  });
  const taskNote = f.runtime.knowledge.saveUser("memories", {
    title: "A 任务",
    content: "仅限这轮",
    scope: `task:${a.id}`,
    category: "context",
  });
  const skill = f.runtime.knowledge.saveUser("skills", {
    name: "A 流程",
    content: "读取 A，核对后提交",
    scope: `task:${a.id}`,
    category: "procedure",
    skillKind: "scoped",
  });
  const group = f.runtime.saveGroup({
    name: "隔离群",
    members: [f.bot.id],
    leaderId: f.bot.id,
  });
  f.runtime.knowledge.saveUser("memories", {
    title: "群聊要求",
    content: "仅群聊",
    scope: `group:${group.id}`,
    category: "context",
  });
  const args = { conversationId: a.conversationId, kind: "memories" };
  assert.deepEqual(
    panelLibrary(f.runtime, args).items.map((i) => i.id),
    [preference.id],
  );
  assert.deepEqual(
    new Set(
      panelLibrary(f.runtime, { ...args, taskId: a.id }).items.map((i) => i.id),
    ),
    new Set([preference.id, website.id, taskNote.id]),
  );
  assert.deepEqual(
    panelLibrary(f.runtime, { ...args, taskId: b.id }).items.map((i) => i.id),
    [preference.id],
  );
  assert.throws(
    () => panelLibrary(f.runtime, { ...args, taskId: b.id, id: taskNote.id }),
    /不适用/,
  );
  assert.equal(
    panelLibrary(f.runtime, { ...args, kind: "skills", taskId: a.id }).items[0]
      .id,
    skill.id,
  );
  f.runtime.saveBot({ id: f.bot.id, disabledSkillIds: [skill.id] });
  assert.equal(
    panelLibrary(f.runtime, { ...args, kind: "skills", taskId: a.id }).items
      .length,
    0,
  );
  assert.equal(
    f.store.get("tasks", b.id).knowledgeContext.siteOrigin,
    "https://b.example",
  );
});

test("panel full personal memory passes its identifier and respects own-Bot access", async (t) => {
  const f = controlFixture(t),
    a = f.root();
  const memory = await f.exec(a, "memory_save", {
    title: "个人记录",
    content: "历史内容".repeat(2000),
    scope: "bot",
    source: "用户记录",
  });
  assert.ok(memory.id, JSON.stringify(memory));
  const other = f.runtime.saveBot({ name: "不相关 Bot" });
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const read = (botId) =>
    fetch(
      `${server.url}/api/bot-library?${new URLSearchParams({ botId, memoryId: memory.id, offset: "6000" })}`,
      { headers: { Authorization: `Bearer ${server.token}` } },
    );
  const good = await read(f.bot.id);
  assert.equal(good.status, 200);
  const body = await good.json();
  assert.equal(body.memoryId, memory.id);
  assert.ok(body.content.length > 1000);
  const denied = await read(other.id);
  assert.notEqual(denied.status, 200);
});

test("plan toggles preserve concurrently edited prompt, executor, provenance and history; webhook verifies real reception", async (t) => {
  const f = controlFixture(t);
  f.runtime.pump = () => {};
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const post = async (endpoint, data) => {
    const response = await fetch(`${server.url}/api/${endpoint}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${server.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(data),
    });
    assert.equal(
      response.status,
      200,
      await (response.status === 200 ? Promise.resolve("") : response.text()),
    );
    return response.json();
  };
  const s = await post("schedules", {
    name: "事件处理",
    prompt: "第一次",
    kind: "webhook",
    conversationId: `bot:${f.bot.id}`,
    botId: f.bot.id,
  });
  assert.equal(scheduleState(s), "待配置事件");
  const origin = f.runtime.saveGroup({
    name: "来源群",
    members: [f.bot.id],
    leaderId: f.bot.id,
  });
  f.store.patch("schedules", s.id, {
    prompt: "另一个页面已修改",
    lastTaskId: "previous-task",
    scopeConversationId: `group:${origin.id}`,
  });
  const paused = await post(`schedules/${s.id}/toggle`, {
    enabled: false,
    prompt: "旧值",
  });
  assert.equal(paused.prompt, "另一个页面已修改");
  assert.equal(paused.lastTaskId, "previous-task");
  assert.equal(paused.scopeConversationId, `group:${origin.id}`);
  assert.equal(scheduleState(paused), "已暂停");
  await post(`schedules/${s.id}/toggle`, { enabled: true });
  const config = await post(`schedules/${s.id}/webhook-key`, {});
  assert.equal(scheduleState(f.store.get("schedules", s.id)), "待首个事件");
  assert.equal(
    triggerSchedule(f.runtime, s.id, "bad", { eventId: "x" }).code,
    401,
  );
  assert.equal(f.store.get("schedules", s.id).lastEventAt, null);
  const first = triggerSchedule(f.runtime, s.id, config.key, {
    eventId: "x",
    data: "hello",
  });
  assert.equal(first.code, 202);
  assert.equal(scheduleState(f.store.get("schedules", s.id)), "已收到事件");
  assert.equal(
    triggerSchedule(f.runtime, s.id, config.key, { eventId: "x" }).body
      .duplicate,
    true,
  );
  const rotated = await post(`schedules/${s.id}/webhook-key`, {});
  assert.equal(scheduleState(f.store.get("schedules", s.id)), "待首个事件");
  assert.equal(
    triggerSchedule(f.runtime, s.id, config.key, { eventId: "y" }).code,
    401,
  );
  assert.equal(
    triggerSchedule(f.runtime, s.id, rotated.key, { eventId: "x" }).body.taskId,
    first.body.taskId,
  );
  assert.equal(f.store.all("tasks").length, 1);
  const state = await (
    await fetch(`${server.url}/api/state`, {
      headers: { Authorization: `Bearer ${server.token}` },
    })
  ).text();
  assert.ok(!state.includes(rotated.key));
  assert.equal(scheduleState(f.store.get("schedules", s.id)), "已收到事件");
  const changed = await post("schedules", {
    ...f.store.get("schedules", s.id),
    kind: "daily",
    time: "09:00",
    enabled: false,
  });
  await post("schedules", { ...changed, kind: "webhook", enabled: true });
  assert.equal(
    triggerSchedule(f.runtime, s.id, rotated.key, {
      eventId: "after-type-change",
    }).code,
    401,
  );
  assert.equal(scheduleState(f.store.get("schedules", s.id)), "待配置事件");
  const recurring = await post("schedules", {
    name: "幂等计划",
    prompt: "按原时间触发",
    kind: "interval",
    minutes: 60,
    botId: f.bot.id,
    conversationId: `bot:${f.bot.id}`,
    enabled: true,
  });
  const savedRecurring = f.store.get("schedules", recurring.id);
  const same = await post(`schedules/${recurring.id}/toggle`, {
    enabled: true,
  });
  assert.equal(same.nextRunAt, recurring.nextRunAt);
  assert.equal(same.updatedAt, savedRecurring.updatedAt);
});

test("service display shows allocation and verified configuration, not fictional live connections", () => {
  const a = {
    id: "A",
    name: "A",
    mcpServerIds: ["verified", "pending"],
    permissions: { network: true },
  };
  const b = {
    id: "B",
    name: "B",
    mcpServerIds: ["private"],
    permissions: { network: false },
  };
  const state = {
    bots: [a, b],
    mcpServers: [
      {
        id: "verified",
        enabled: true,
        transport: "http",
        testedAt: "2026-11-06",
        tools: [{}],
      },
      { id: "pending", enabled: true, transport: "http" },
      { id: "private", enabled: true, transport: "http" },
    ],
    connections: [{ id: "api", botIds: ["B"] }],
  };
  const result = panelConnections(state, a);
  assert.deepEqual(
    result.map((c) => c.status),
    ["最近测试通过", "待连接测试"],
  );
  const own = panelConnections(state, b);
  assert.deepEqual(
    own.map((c) => c.status),
    ["工具权限未开放", "已配置 · 连通性未验证"],
  );
});
