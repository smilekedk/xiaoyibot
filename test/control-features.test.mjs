import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { writeFileSync, existsSync } from "node:fs";
import { controlFixture } from "./control-fixture.mjs";
import {
  nextSchedule,
  zonedTimestamp,
  zonedInput,
} from "../shared/schedules.mjs";
import { serve } from "../server/http.mjs";

test("daily, weekly, once and DST schedules retain timezone and trigger once across restart", async (t) => {
  assert.equal(
    new Date(
      nextSchedule(
        {
          kind: "weekly",
          time: "09:00",
          weekdays: [1, 5],
          timeZone: "Asia/Shanghai",
        },
        Date.parse("2026-10-29T12:00:00Z"),
      ),
    ).toISOString(),
    "2026-10-30T01:00:00.000Z",
  );
  assert.equal(
    zonedTimestamp("2026-11-01T09:00", "Asia/Shanghai"),
    "2026-11-01T01:00:00.000Z",
  );
  assert.equal(
    zonedInput("2026-11-01T01:00:00Z", "Asia/Shanghai"),
    "2026-11-01T09:00",
  );
  assert.equal(
    new Date(
      nextSchedule(
        { kind: "daily", time: "02:30", timeZone: "America/New_York" },
        Date.parse("2026-03-08T05:00:00Z"),
      ),
    ).toISOString(),
    "2026-03-09T06:30:00.000Z",
  );
  assert.throws(
    () => nextSchedule({ kind: "weekly", weekdays: [], time: "09:00" }),
    /星期/,
  );
  assert.throws(
    () => nextSchedule({ kind: "once", at: "2026-11-01T09:00" }),
    /时区/,
  );
  const f = controlFixture(t, {
    complete: async () => ({ role: "assistant", content: "计划已完成" }),
  });
  f.store.put("schedules", {
    id: "once-test",
    kind: "once",
    at: new Date(Date.now() - 60000).toISOString(),
    nextRunAt: Date.now() - 60000,
    botId: f.bot.id,
    prompt: "一次",
    enabled: true,
  });
  f.runtime.tick();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(f.store.get("schedules", "once-test").enabled, false);
  assert.equal(f.store.all("tasks").length, 1);
  await f.restart();
  f.runtime.tick();
  assert.equal(f.store.all("tasks").length, 1);
});
test("schedule HTTP API validates calendar fields and roundtrips weekly/once settings", async (t) => {
  const f = controlFixture(t);
  const app = await serve(f.runtime, { port: 0 });
  t.after(() => app.close());
  const base = app.url;
  const post = async (body) => {
    const r = await fetch(`${base}/api/schedules`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${app.token}`,
      },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  const body = {
    botId: f.bot.id,
    conversationId: `bot:${f.bot.id}`,
    prompt: "周报",
    name: "周报",
    kind: "weekly",
    weekdays: [5],
    time: "17:00",
    timeZone: "Asia/Shanghai",
  };
  const weekly = await post(body);
  assert.equal(weekly.status, 200);
  assert.deepEqual(weekly.body.weekdays, [5]);
  assert.notEqual((await post({ ...body, weekdays: [9] })).status, 200);
  const once = await post({
    ...body,
    kind: "once",
    at: new Date(Date.now() + 86400000).toISOString(),
  });
  assert.equal(once.status, 200);
  assert.notEqual(
    (
      await post({
        ...body,
        kind: "once",
        at: new Date(Date.now() - 10000).toISOString(),
      })
    ).status,
    200,
  );
});
test("read-only and group restrictions apply through cross-group delegation and cannot change another group", async (t) => {
  const f = controlFixture(t);
  const worker = f.runtime.saveBot({ name: "执行者", accessMode: "full" });
  const a = f.runtime.saveGroup({
    name: "只读群",
    members: [f.bot.id, worker.id],
    leaderId: f.bot.id,
    accessMode: "read_only",
  });
  const b = f.runtime.saveGroup({
    name: "写作群",
    members: [f.bot.id, worker.id],
    leaderId: f.bot.id,
  });
  const root = f.runtime.enqueue({
    conversationId: `group:${a.id}`,
    goal: "检查",
    botId: f.bot.id,
  });
  const child = f.runtime.enqueue({
    botId: worker.id,
    conversationId: `bot:${worker.id}`,
    parentId: root.id,
    goal: "分派",
  });
  assert.match(
    (
      await f.exec(child, "file_write", {
        path: "forbidden.txt",
        content: "bad",
        expectedHash: "",
      })
    ).error,
    /只读/,
  );
  assert.equal(
    existsSync(path.join(f.runtime.workspace, "forbidden.txt")),
    false,
  );
  const independent = f.runtime.enqueue({
    conversationId: `group:${b.id}`,
    botId: worker.id,
    goal: "写作",
  });
  assert.ok(
    (
      await f.exec(independent, "file_write", {
        path: "allowed.txt",
        content: "good",
        expectedHash: "",
      })
    ).id,
  );
  f.runtime.saveGroup({ id: b.id, accessMode: "read_only" });
  assert.match(
    (
      await f.exec(independent, "terminal_run", {
        command: "echo should not run",
      })
    ).error,
    /只读|参数/,
  );
});
test("workspace access denies outside files while full access still requires a one-operation approval", async (t) => {
  const f = controlFixture(t);
  f.store.patch("settings", "global", { operationPolicy: "workspace_auto" });
  f.runtime.saveBot({ id: f.bot.id, accessMode: "workspace" });
  const outside = path.join(f.directory, "outside.txt");
  writeFileSync(outside, "outside data");
  const task = f.root();
  assert.match(
    (await f.exec(task, "file_read", { path: outside })).error,
    /工作区/,
  );
  f.runtime.saveBot({ id: f.bot.id, accessMode: "full" });
  await assert.rejects(
    () => f.exec(task, "file_read", { path: outside }, "outside"),
    (e) => e.status === "waiting_approval",
  );
  f.runtime.answer(`operation:${task.id}:outside`, true);
  assert.equal(
    (await f.exec(task, "file_read", { path: outside }, "outside")).content,
    "outside data",
  );
});

test("revoking source group access while a delegated file operation is waiting prevents its write", async (t) => {
  const f = controlFixture(t),
    worker = f.runtime.saveBot({ name: "后台执行者" });
  const group = f.runtime.saveGroup({
    name: "来源群",
    members: [f.bot.id],
    leaderId: f.bot.id,
  });
  const root = f.runtime.enqueue({
    conversationId: `group:${group.id}`,
    botId: f.bot.id,
    goal: "准备写入",
  });
  const child = f.runtime.enqueue({
    botId: worker.id,
    conversationId: `bot:${worker.id}`,
    parentId: root.id,
    goal: "写入",
  });
  const tool = f.runtime.tools.get("file_write"),
    authorize = tool.authorize;
  let ready, release;
  const reached = new Promise((r) => (ready = r)),
    held = new Promise((r) => (release = r));
  tool.authorize = async (...args) => {
    await authorize?.(...args);
    ready();
    await held;
  };
  const pending = f.exec(child, "file_write", {
    path: "revoked.txt",
    content: "must not write",
    expectedHash: "",
  });
  await reached;
  f.runtime.saveGroup({ id: group.id, accessMode: "read_only" });
  release();
  assert.match((await pending).error, /权限|配置/);
  assert.equal(
    existsSync(path.join(f.runtime.workspace, "revoked.txt")),
    false,
  );
});
test("model defaults, selected profiles and inherited reasoning remain independent and persist", async (t) => {
  const f = controlFixture(t);
  const owner = f.runtime.saveBot({
    id: f.bot.id,
    provider: "deepseek",
    model: "deepseek-flash",
    baseUrl: "http://127.0.0.1:9/v1",
    reasoningEffort: "low",
  });
  const profile = f.runtime.modelConnections.saveAgentModel({
    connectionId: owner.modelConnectionId,
    model: "deepseek-flash",
    reasoningEffort: "max",
    purpose: "审核",
  });
  const root = f.root();
  const agent = f.runtime.agents.spawn(
    {
      name: "审核",
      role: "审核",
      task: "审核稿件",
      modelProfileId: profile.id,
    },
    {
      bot: owner,
      task: root,
      callId: "reasoning-child",
      signal: new AbortController().signal,
    },
  );
  const child = f.store.get("tasks", agent.taskId);
  assert.equal(f.runtime.getBot(child.botId).reasoningEffort, "max");
  assert.equal(f.runtime.getBot(owner.id).reasoningEffort, "low");
  await f.restart();
  assert.equal(f.runtime.getBot(child.botId).reasoningEffort, "max");
  f.runtime.modelConnections.saveAgentModel({ ...profile, enabled: false });
  assert.equal(f.runtime.getBot(child.botId).reasoningEffort, "low");
});
test("usage ledger retains actual models after rebind, includes retries and keeps filters independent", async (t) => {
  const f = controlFixture(t);
  const task = f.root();
  const first = {
    ...f.bot,
    model: "model-a",
    provider: "deepseek",
    reasoningEffort: "high",
  };
  f.runtime.usage.record(first, task, {
    prompt_tokens: 100,
    completion_tokens: 20,
    prompt_cache_hit_tokens: 10,
  });
  f.runtime.usage.record({ ...first, model: "model-b" }, task, {
    prompt_tokens: 40,
    completion_tokens: 5,
  });
  const second = f.runtime.saveBot({ name: "另一位" });
  f.runtime.usage.record({ ...second, model: "model-c" }, null, {
    prompt_tokens: 12,
    completion_tokens: 8,
  });
  await f.restart();
  const all = f.runtime.usage.summary();
  assert.equal(all.total.input, 152);
  assert.equal(all.total.output, 33);
  assert.equal(all.total.requests, 3);
  assert.equal(all.byModel.length, 3);
  assert.equal(f.runtime.usage.summary({ botId: first.id }).total.input, 140);
  assert.equal(
    f.runtime.usage.summary({
      model: all.byModel.find((m) => m.name === "model-a").id,
    }).total.output,
    20,
  );
  assert.equal(
    f.runtime.usage.summary({ from: "2099-01-01" }).total.requests,
    0,
  );
});
test("a Bot can disable a shared skill without exposing scoped skills or changing another Bot", async (t) => {
  const f = controlFixture(t);
  const task = f.root();
  const skill = f.runtime.knowledge.saveUser("skills", {
    name: "通用检查",
    description: "检查",
    content: "读取输入，核对结果。",
    scope: "global",
    category: "procedure",
    skillKind: "general",
    generalReviewed: true,
  });
  assert.equal(f.runtime.knowledge.skills.visible(skill, task), true);
  f.runtime.saveBot({ id: f.bot.id, disabledSkillIds: [skill.id] });
  assert.equal(f.runtime.knowledge.skills.visible(skill, task), false);
  const other = f.runtime.saveBot({ name: "另外一位" }),
    otherTask = f.runtime.enqueue({ botId: other.id, goal: "其他任务" });
  assert.equal(f.runtime.knowledge.skills.visible(skill, otherTask), true);
});
