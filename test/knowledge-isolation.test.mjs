import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { siteOrigin } from "../server/knowledge.mjs";
import { serve } from "../server/http.mjs";

function fixture(t) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(
    path.resolve("test-output/knowledge-isolation-"),
  );
  const f = { directory };
  f.open = () => {
    f.store = new Store(directory);
    f.runtime = new Runtime(f.store, new Vault(directory), {
      autostart: false,
      workspace: path.join(directory, "workspace"),
    });
    f.bot = f.store.all("bots")[0];
  };
  f.open();
  f.restart = async () => {
    await f.runtime.close();
    f.store.close();
    f.open();
  };
  t.after(async () => {
    await f.runtime.close();
    f.store.close();
  });
  f.a = f.runtime.saveGroup({
    name: "A",
    members: [f.bot.id],
    leaderId: f.bot.id,
    siteOrigin: "https://site-a.example/blog",
  });
  f.b = f.runtime.saveGroup({
    name: "B",
    members: [f.bot.id],
    leaderId: f.bot.id,
  });
  f.task = (group = f.a, extra = {}) =>
    f.runtime.enqueue({
      botId: f.bot.id,
      goal: "独立任务",
      conversationId: group ? `group:${group.id}` : `bot:${f.bot.id}`,
      ...extra,
    });
  f.save = (scope, content, extra = {}, kind = "memories") =>
    f.runtime.knowledge.saveUser(kind, {
      scope,
      title: content,
      name: content,
      content,
      category: kind === "skills" ? "procedure" : "context",
      ...extra,
    });
  let sequence = 0;
  f.execute = async (task, name, args) =>
    JSON.parse(
      await f.runtime.executeCall(
        f.store.get("tasks", task.id),
        f.runtime.getBot(task.botId),
        {
          id: `test-${++sequence}`,
          function: { name, arguments: JSON.stringify(args) },
        },
        new AbortController().signal,
      ),
    );
  f.ids = (task, kind = "memories") =>
    f.runtime.knowledgePage(kind, {}, task).items.map((i) => i.id);
  return f;
}

test("general preferences are shared, while group, site, compound and task backgrounds are independently scoped", (t) => {
  const f = fixture(t),
    a = f.task(),
    otherTask = f.task(),
    b = f.task(f.b),
    aOtherSite = f.task(f.a, { siteOrigin: "https://site-b.example" }),
    bSameSite = f.task(f.b, { siteOrigin: "https://site-a.example" });
  const shared = f.save("global", "GENERIC_LANGUAGE", {
    category: "preference",
  });
  const bot = f.save(`bot:${f.bot.id}`, "GENERIC_STYLE", {
    category: "preference",
  });
  const group = f.save(`group:${f.a.id}`, "GROUP_A_CONTEXT");
  const site = f.save("site:https://site-a.example", "SITE_A_CONTEXT");
  const compound = f.save(`group:${f.a.id}`, "GROUP_AND_SITE_A", {
    siteOrigin: "https://site-a.example/path",
  });
  const task = f.save(`task:${a.id}`, "ONLY_TASK_A");
  assert.deepEqual(
    new Set(f.ids(a)),
    new Set([shared.id, bot.id, group.id, site.id, compound.id, task.id]),
  );
  assert.ok(!f.ids(otherTask).includes(task.id));
  assert.deepEqual(new Set(f.ids(b)), new Set([shared.id, bot.id]));
  assert.deepEqual(
    new Set(f.ids(aOtherSite)),
    new Set([shared.id, bot.id, group.id]),
  );
  assert.deepEqual(
    new Set(f.ids(bSameSite)),
    new Set([shared.id, bot.id, site.id]),
  );
  assert.throws(() => f.save("global", "SITE_RULE"), /不能全局/);
  assert.throws(() => f.save(`bot:${f.bot.id}`, "TASK_RULE"), /不能全局/);
  assert.equal(
    siteOrigin("https://SITE-A.example:443/path?q=x#y"),
    "https://site-a.example",
  );
  assert.throws(() => siteOrigin("https://password@example.com"), /无账号密码/);
  assert.ok(
    !f
      .ids(f.task(f.a, { siteOrigin: "http://site-a.example" }))
      .includes(site.id),
  );
});

test("automatic saves and repeated titles cannot mutate or leak into another task or shared library", async (t) => {
  const f = fixture(t),
    a = f.task(),
    b = f.task();
  const shared = f.save("global", "共享规则", {
    title: "同名",
    category: "preference",
  });
  const first = await f.execute(a, "memory_save", {
    title: "同名",
    content: "A_ONLY",
    scope: "global",
    source: "任务 A",
  });
  const second = await f.execute(b, "memory_save", {
    title: "同名",
    content: "B_ONLY",
    scope: "group",
    source: "任务 B",
  });
  assert.notEqual(first.id, second.id);
  assert.equal(first.scope, `task:${a.id}`);
  assert.equal(first.suggestedScope, "global");
  assert.ok(!f.ids(b).includes(first.id));
  assert.equal(f.store.get("memories", shared.id).content, "共享规则");
  assert.match(
    (await f.execute(b, "memory_read", { id: first.id })).error,
    /不可访问/,
  );
  assert.match(
    (await f.execute(b, "memory_forget", { id: first.id })).error,
    /无权/,
  );
  assert.match(
    (await f.execute(a, "memory_forget", { id: shared.id })).error,
    /无权/,
  );
  await f.execute(a, "memory_save", {
    title: "同名",
    content: "A_REVISED",
    scope: "site",
    source: "修正",
  });
  assert.equal(f.store.get("memories", first.id).version, 2);
  assert.equal(f.store.get("memories", second.id).content, "B_ONLY");
  assert.equal(f.store.all("versions")[0].snapshot.content, "A_ONLY");
  const skill = await f.execute(a, "skill_save", {
    name: "发布流程",
    description: "仅 A 网站",
    content: "SITE_A_STEPS",
    scope: "bot",
  });
  assert.ok(f.ids(a, "skills").includes(skill.id));
  assert.match(
    (await f.execute(b, "skill_read", { id: skill.id })).error,
    /不可访问/,
  );
});

test("delegated Bots and temporary agents inherit the source group and website, not their private chat; sibling notes stay private", async (t) => {
  const f = fixture(t),
    a = f.task();
  const worker = f.runtime.saveBot({ name: "群外执行者" });
  const group = f.save(`group:${f.a.id}`, "SOURCE_GROUP");
  const site = f.save("site:https://site-a.example", "SOURCE_WEBSITE");
  const parent = f.save(`task:${a.id}`, "PARENT_INSTRUCTIONS");
  const otherPrivate = f.task(null, { botId: worker.id });
  const privateNote = f.save(`task:${otherPrivate.id}`, "UNRELATED_PRIVATE");
  const child = f.runtime.enqueue({
    botId: worker.id,
    conversationId: `bot:${worker.id}`,
    goal: "子任务",
    parentId: a.id,
    source: "delegation",
    siteOrigin: "https://wrong.example",
  });
  assert.deepEqual(
    new Set(f.ids(child)),
    new Set([group.id, site.id, parent.id]),
  );
  assert.ok(!f.ids(child).includes(privateNote.id));
  const spawned = await f.execute(a, "spawn_agent", {
    name: "临时助手",
    role: "研究",
    task: "核对资料",
  });
  const agentTask = f.store.get("tasks", spawned.taskId);
  assert.deepEqual(
    f.runtime.knowledge.context(agentTask),
    f.runtime.knowledge.context(a),
  );
  const own = await f.execute(agentTask, "memory_save", {
    title: "临时记录",
    content: "AGENT_ONLY",
    scope: "global",
    source: "临时",
  });
  assert.equal(own.suggestedScope, "");
  assert.ok(!f.ids(a).includes(own.id));
  assert.ok(!f.ids(child).includes(own.id));
  f.runtime.control(agentTask.id, "cancel");
  await f.runtime.agents.release(f.store.get("agents", spawned.agentId));
  assert.equal(f.store.get("memories", own.id), null);
  assert.ok(f.store.get("memories", parent.id));
});

test("legacy records are retained but never injected until explicitly classified, including skills", async (t) => {
  const f = fixture(t),
    task = f.task();
  for (const kind of ["memories", "skills"]) {
    f.store.put(kind, {
      id: `legacy-${kind}`,
      scope: "global",
      content: "LEGACY_WEBSITE_RULE",
      title: "旧记录",
      name: "旧技能",
    });
    assert.equal(f.runtime.knowledgePage(kind, {}, task).total, 0);
    const tool = kind === "memories" ? "memory_read" : "skill_read";
    assert.match(
      (await f.execute(task, tool, { id: `legacy-${kind}` })).error,
      /不可访问/,
    );
    f.save(
      `group:${f.a.id}`,
      "CONFIRMED_GROUP_RULE",
      { id: `legacy-${kind}` },
      kind,
    );
    assert.equal(f.runtime.knowledgePage(kind, {}, task).total, 1);
    assert.equal(f.runtime.knowledgePage(kind, {}, f.task(f.b)).total, 0);
  }
  assert.equal(f.store.all("versions").length, 2);
});

test("personal work index recalls an old goal while task protocol and scoped requirements require explicit continuation", async (t) => {
  const f = fixture(t),
    old = f.task(f.a, { goal: "OLD_SECRET_GOAL" });
  f.store.patch("tasks", old.id, { status: "completed" });
  const message = f.store.message(
    old.conversationId,
    "assistant",
    "OLD_SECRET_REPLY",
    { taskId: old.id },
  );
  const archive = f.runtime.contexts.append(old.id, [
    { role: "assistant", content: "OLD_ARCHIVE" },
  ]);
  f.store.saveCall({ id: "old-call", taskId: old.id, result: "OLD_CALL" });
  f.save(`task:${old.id}`, "OLD_TASK_MEMORY");
  const fresh = f.task(),
    linked = f.task(f.a, { contextTaskId: old.id });
  const requests = [];
  f.runtime.complete = async (_bot, messages) => {
    requests.push(JSON.stringify(messages));
    return { role: "assistant", content: "完成" };
  };
  await f.runtime.run(fresh.id, new AbortController().signal);
  await f.runtime.run(linked.id, new AbortController().signal);
  assert.match(requests[0], /OLD_SECRET_GOAL/);
  assert.doesNotMatch(requests[0], /OLD_SECRET_REPLY|OLD_TASK_MEMORY/);
  assert.match(requests[1], /OLD_SECRET_REPLY/);
  assert.match(requests[1], /OLD_TASK_MEMORY/);
  assert.equal(
    f.runtime.contexts.search(
      { scope: "conversation", query: "OLD_SECRET" },
      fresh,
    ).total,
    0,
  );
  for (const ref of [
    `message:${message.id}`,
    `context:${archive.protocol[0]._contextId}`,
    "call:old-call",
  ]) {
    assert.throws(() => f.runtime.contexts.read({ ref }, fresh), /无权/);
    assert.match(f.runtime.contexts.read({ ref }, linked).content, /OLD_/);
  }
  assert.throws(
    () =>
      f.task(f.b, {
        contextTaskId: old.id,
        siteOrigin: "https://site-a.example",
      }),
    /只能沿用/,
  );
  assert.throws(
    () =>
      f.task(f.a, {
        contextTaskId: old.id,
        siteOrigin: "https://site-b.example",
      }),
    /只能沿用/,
  );
  // Even stale frozen history IDs on older queued tasks must pass current binding checks.
  const stale = f.task();
  f.store.patch("tasks", stale.id, { historyMessageIds: [message.id] });
  await f.runtime.run(stale.id, new AbortController().signal);
  assert.doesNotMatch(requests[2], /OLD_SECRET_REPLY/);
});

test("scope filtering happens before search totals and pagination; website binding survives restart and group changes", async (t) => {
  const f = fixture(t),
    task = f.task();
  for (let n = 0; n < 35; n++) {
    f.save("site:https://site-a.example", `VISIBLE_${n}`);
    f.save("site:https://site-b.example", `HIDDEN_${n}`);
  }
  let offset = 0,
    ids = [];
  do {
    const page = f.runtime.knowledgePage("memories", { offset }, task);
    assert.equal(page.total, 35);
    assert.ok(page.items.every((item) => item.preview.startsWith("VISIBLE_")));
    ids.push(...page.items.map((item) => item.id));
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(new Set(ids).size, 35);
  f.runtime.saveGroup({ ...f.a, siteOrigin: "https://site-b.example" });
  await f.restart();
  assert.equal(
    f.runtime.knowledge.context(f.store.get("tasks", task.id)).siteOrigin,
    "https://site-a.example",
  );
  assert.ok(
    f.runtime.prompt(f.bot, f.store.get("tasks", task.id)).includes("VISIBLE_"),
  );
  assert.ok(
    !f.runtime.prompt(f.bot, f.store.get("tasks", task.id)).includes("HIDDEN_"),
  );
  assert.equal(
    f.runtime.knowledge.context(f.task()).siteOrigin,
    "https://site-b.example",
  );
});

test("HTTP rejects implicit global memories and forged continuation bindings, and confirms a reviewed scoped entry", async (t) => {
  const f = fixture(t);
  const app = await serve(f.runtime, {
    port: 0,
    host: "127.0.0.1",
    staticDirectory: path.resolve("dist"),
  });
  t.after(() => app.close());
  const base = app.url;
  const { token } = await (await fetch(`${base}/api/bootstrap`)).json();
  const post = async (route, body) => {
    const response = await fetch(`${base}/api/${route}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: base,
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const rejected = await post("memories", {
    scope: "global",
    title: "网站要求",
    content: "RULE",
  });
  assert.notEqual(rejected.status, 200);
  const created = await post("memories", {
    scope: `group:${f.a.id}`,
    title: "群组要求",
    content: "RULE",
    category: "context",
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.status, "confirmed");
  const task = await post("chat", {
    conversationId: `group:${f.a.id}`,
    content: "操作网站",
    mode: "new",
    siteOrigin: "https://site-b.example/path",
  });
  assert.equal(task.status, 200, JSON.stringify(task.body));
  assert.equal(task.body.knowledgeContext.siteOrigin, "https://site-b.example");
  f.store.patch("tasks", task.body.id, { status: "completed" });
  const forged = await post("chat", {
    conversationId: `group:${f.b.id}`,
    content: "不能隐式带入另一个群的背景",
    contextTaskId: task.body.id,
    siteOrigin: "https://site-b.example",
  });
  assert.equal(forged.status, 400);
  assert.equal(f.store.all("tasks").length, 1);
});

test("a long explicit continuation chain retains early scoped memories and history permissions without silent truncation", (t) => {
  const f = fixture(t);
  let previous = f.task();
  const first = previous;
  const memory = f.save(`task:${first.id}`, "EARLY_EXPLICIT_REQUIREMENT");
  for (let n = 0; n < 70; n++) {
    f.store.patch("tasks", previous.id, { status: "completed" });
    previous = f.task(f.a, { contextTaskId: previous.id });
  }
  assert.equal(previous.knowledgeContext.linkedTaskIds.length, 70);
  assert.equal(f.runtime.contexts.canRead(first, previous), true);
  assert.ok(f.ids(previous).includes(memory.id));
  assert.ok(!f.ids(f.task()).includes(memory.id));
});

test("scheduled runs bind their website without copying task requirements or exposing another site's schedule", async (t) => {
  const f = fixture(t),
    task = f.task(),
    otherSite = f.task(f.a, { siteOrigin: "https://site-b.example" });
  const memory = f.save(`task:${task.id}`, "ONE_OFF_REQUIREMENT");
  const schedule = await f.execute(task, "schedule_create", {
    name: "每天查看网站 A",
    prompt: "检查网站 A",
    kind: "interval",
    minutes: 60,
    time: "",
  });
  assert.equal(schedule.siteOrigin, "https://site-a.example");
  assert.equal((await f.execute(otherSite, "schedule_list", {})).length, 0);
  assert.match(
    (
      await f.execute(otherSite, "schedule_toggle", {
        id: schedule.id,
        enabled: false,
      })
    ).error,
    /不属于/,
  );
  f.store.patch("tasks", task.id, { status: "completed" });
  f.store.patch("tasks", otherSite.id, { status: "completed" });
  f.store.patch("schedules", schedule.id, { nextRunAt: Date.now() - 1 });
  f.runtime.complete = async () => ({ role: "assistant", content: "完成" });
  f.runtime.tick();
  const scheduled = f.store
    .all("tasks")
    .find((item) => item.source === `schedule:${schedule.id}`);
  assert.ok(scheduled);
  assert.equal(scheduled.knowledgeContext.siteOrigin, "https://site-a.example");
  assert.deepEqual(scheduled.historyMessageIds, []);
  assert.ok(!f.ids(scheduled).includes(memory.id));
});
