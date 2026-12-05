import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

function fixture(t) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/skill-isolation-"));
  const f = { directory };
  f.open = () => {
    f.store = new Store(directory);
    f.runtime = new Runtime(f.store, new Vault(directory), {
      workspace: path.join(directory, "workspace"),
      autostart: false,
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
    name: "甲网站编辑组",
    members: [f.bot.id],
    leaderId: f.bot.id,
    siteOrigin: "https://a.example",
  });
  f.b = f.runtime.saveGroup({
    name: "乙网站编辑组",
    members: [f.bot.id],
    leaderId: f.bot.id,
    siteOrigin: "https://b.example",
  });
  f.task = (group = f.a, extra = {}) =>
    f.runtime.enqueue({
      botId: f.bot.id,
      conversationId: `group:${group.id}`,
      goal: "写作并审核文章",
      ...extra,
    });
  f.save = (extra = {}) =>
    f.runtime.knowledge.saveUser("skills", {
      name: "审核并发布",
      description: "先核对再操作",
      content: "读取当前任务要求，核对资料，执行前检查授权，完成后验证结果。",
      category: "procedure",
      scope: "global",
      skillKind: "general",
      generalReviewed: true,
      ...extra,
    });
  let seq = 0;
  f.exec = async (task, name, args) =>
    JSON.parse(
      await f.runtime.executeCall(
        f.store.get("tasks", task.id),
        f.runtime.getBot(task.botId),
        {
          id: `skill-${++seq}`,
          function: { name, arguments: JSON.stringify(args) },
        },
        new AbortController().signal,
      ),
    );
  return f;
}

test("a scoped skill cannot be relabelled as global or moved to another site's scope", (t) => {
  const f = fixture(t);
  const task = f.task();
  const scoped = f.save({
    scope: `task:${task.id}`,
    skillKind: "scoped",
    content: "只对甲网站使用特定栏目与审核要求。",
  });
  assert.throws(
    () =>
      f.save({
        ...scoped,
        scope: "global",
        siteOrigin: "",
        groupId: "",
        skillKind: "general",
        generalReviewed: true,
      }),
    /提炼|扩大|范围/,
  );
  assert.throws(
    () =>
      f.save({
        ...scoped,
        scope: "site:https://b.example",
        siteOrigin: "https://b.example",
        groupId: "",
      }),
    /范围/,
  );
  assert.equal(f.store.get("skills", scoped.id).scope, `task:${task.id}`);
});

test("shared templates require explicit classification and review and cannot carry fixed site or task bindings", (t) => {
  const f = fixture(t);
  assert.throws(() => f.save({ skillKind: "scoped" }), /通用|专属/);
  assert.throws(() => f.save({ generalReviewed: false }), /确认/);
  assert.throws(
    () => f.save({ requirements: "文章必须使用甲网站的固定分类" }),
    /专属/,
  );
  assert.throws(
    () =>
      f.save({
        content: "把稿件发布到 https://a.example/wp-admin，固定使用第 9 栏目。",
      }),
    /网址|参数/,
  );
  assert.throws(
    () => f.save({ content: "打开 C:\\ClientA\\articles 并覆盖指定文件" }),
    /路径|参数/,
  );
});

test("reuse separates parameters and requirements per task without updating the common template, including actual model requests", async (t) => {
  const f = fixture(t),
    a = f.task(),
    b = f.task(f.b);
  const common = f.save({ parameters: "{{site_origin}}：当前任务的网站" });
  const save = (task, marker) =>
    f.exec(task, "skill_save", {
      name: "审核并发布",
      description: "复用共同方法",
      content: "核对本次结果",
      scope: "global",
      baseSkillId: common.id,
      parameters: `${marker}_PARAMS`,
      requirements: `${marker}_REQUIREMENTS`,
    });
  const localA = await save(a, "ONLY_A"),
    localB = await save(b, "ONLY_B");
  assert.notEqual(localA.id, localB.id);
  assert.equal(localA.scope, `task:${a.id}`);
  assert.equal(localA.skillKind, "scoped");
  assert.equal(localA.suggestedScope, "global");
  assert.equal(f.store.get("skills", common.id).version, 1);
  assert.equal(f.store.get("skills", common.id).requirements, "");
  assert.match(
    (await f.exec(b, "skill_read", { id: localA.id })).error,
    /不可访问/,
  );
  const captured = [];
  f.runtime.complete = async (_bot, messages) => {
    const body = JSON.stringify(messages),
      task = body.includes(a.id) ? a : b;
    captured.push({ taskId: task.id, body });
    if (!messages.some((message) => message.role === "tool"))
      return {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "read-template",
            type: "function",
            function: {
              name: "skill_read",
              arguments: JSON.stringify({
                id: task.id === a.id ? localA.id : localB.id,
              }),
            },
          },
        ],
      };
    return { role: "assistant", content: "已核对本次要求与通用流程" };
  };
  await f.runtime.run(a.id, new AbortController().signal);
  await f.runtime.run(b.id, new AbortController().signal);
  assert.ok(
    captured
      .filter((request) => request.taskId === a.id)
      .every((request) => !request.body.includes("ONLY_B")),
  );
  assert.ok(
    captured
      .filter((request) => request.taskId === b.id)
      .every((request) => !request.body.includes("ONLY_A")),
  );
  assert.ok(
    captured.some(
      (request) =>
        request.taskId === a.id && request.body.includes("ONLY_A_REQUIREMENTS"),
    ),
  );
  assert.ok(
    captured.some(
      (request) =>
        request.taskId === b.id && request.body.includes("ONLY_B_REQUIREMENTS"),
    ),
  );
  assert.deepEqual(f.store.get("skills", common.id), common);
});

test("base versions stay pinned across edits and restart, require explicit refresh and respect current access and deletion", async (t) => {
  const f = fixture(t),
    task = f.task(),
    base = f.save({ content: "COMMON_VERSION_ONE" });
  const saved = await f.exec(task, "skill_save", {
    name: "本次发布",
    description: "",
    content: "",
    scope: "task",
    baseSkillId: base.id,
    requirements: "本次要求",
  });
  assert.equal(saved.baseSkill.version, 1);
  const updated = f.save({ ...base, content: "COMMON_VERSION_TWO" });
  await f.restart();
  let read = await f.exec(task, "skill_read", { id: saved.id });
  assert.equal(read.baseSkill.content, "COMMON_VERSION_ONE");
  await f.exec(task, "skill_save", {
    name: saved.name,
    description: "",
    content: "",
    scope: "task",
    baseSkillId: base.id,
    requirements: "修正本次要求",
  });
  read = await f.exec(task, "skill_read", { id: saved.id });
  assert.equal(read.baseSkill.version, 1);
  await f.exec(task, "skill_save", {
    name: saved.name,
    description: "",
    content: "",
    scope: "task",
    baseSkillId: base.id,
    refreshBase: true,
  });
  read = await f.exec(task, "skill_read", { id: saved.id });
  assert.equal(read.baseSkill.version, updated.version);
  assert.equal(read.baseSkill.content, "COMMON_VERSION_TWO");
  assert.equal(read.requirements, "修正本次要求");
  const other = f.runtime.saveBot({ name: "另一位" });
  f.save({ ...updated, scope: `bot:${other.id}` });
  assert.match(
    (await f.exec(task, "skill_read", { id: saved.id })).error,
    /不可访问/,
  );
  assert.equal(
    f.runtime.knowledgePage("skills", { query: saved.name }, task).total,
    0,
  );
  f.store.delete("skills", base.id);
  assert.match(
    (await f.exec(task, "skill_read", { id: saved.id })).error,
    /不可访问/,
  );
});

test("general text edits invalidate approval and a forged review hash cannot bypass it; legacy records stay pending", (t) => {
  const f = fixture(t),
    task = f.task();
  const base = f.save();
  assert.throws(
    () =>
      f.save({
        ...base,
        content: "CHANGED_PROCEDURE",
        generalReviewed: false,
        generalReviewHash: base.generalReviewHash,
      }),
    /确认/,
  );
  assert.equal(f.store.get("skills", base.id).content, base.content);
  f.store.patch("skills", base.id, { content: "UNREVIEWED_EDIT" });
  assert.equal(f.runtime.knowledgePage("skills", {}, task).total, 0);
  f.store.put("skills", {
    id: "legacy",
    name: "旧通用流程",
    content: "旧网站专属规则",
    scope: "global",
    category: "procedure",
    scopeVersion: 1,
    status: "confirmed",
  });
  assert.equal(f.runtime.knowledgePage("skills", {}, task).total, 0);
});

test("extraction creates a separate generic procedure and its model view does not disclose scoped provenance", async (t) => {
  const f = fixture(t),
    a = f.task(),
    b = f.task(f.b);
  const local = await f.exec(a, "skill_save", {
    name: "甲网站专属规则",
    description: "来自甲网站编辑组",
    content: "按固定栏目发布",
    scope: "global",
    parameters: "https://a.example",
  });
  assert.throws(
    () =>
      f.save({
        derivedFromSkillId: local.id,
        content: "按照甲网站编辑组约定的格式处理",
      }),
    /来源网站或群组/,
  );
  assert.throws(
    () =>
      f.save({
        derivedFromSkillId: local.id,
        content: "发布到 a.example 指定栏目",
      }),
    /来源网站或群组/,
  );
  const generic = f.save({
    derivedFromSkillId: local.id,
    content: "读取本次任务参数；核对资料来源；检查当前授权；操作后验证结果。",
  });
  assert.equal(f.store.get("skills", local.id).scope, `task:${a.id}`);
  assert.equal(generic.derivedFromSkillId, local.id);
  const read = await f.exec(b, "skill_read", { id: generic.id });
  assert.equal(read.id, generic.id);
  assert.equal(read.derivedFromSkillId, undefined);
  assert.equal(read.sourceTaskId, undefined);
  const payload = JSON.stringify(read);
  assert.ok(
    !payload.includes(local.id) &&
      !payload.includes(a.id) &&
      !payload.includes("a.example") &&
      !payload.includes("甲网站编辑组"),
  );
});

test("scoped reuse follows source group through external delegation and temporary agent cleanup", async (t) => {
  const f = fixture(t),
    a = f.task(),
    other = f.task(f.b),
    generic = f.save();
  const group = f.save({
    skillKind: "scoped",
    scope: `group:${f.a.id}`,
    siteOrigin: "https://a.example",
    baseSkillId: generic.id,
    requirements: "ONLY_GROUP_A",
    parameters: "当前网站：a.example",
  });
  const worker = f.runtime.saveBot({ name: "群外执行者" });
  const child = f.runtime.enqueue({
    botId: worker.id,
    goal: "处理任务",
    parentId: a.id,
    source: "delegation",
    conversationId: `bot:${worker.id}`,
  });
  assert.equal(
    (await f.exec(child, "skill_read", { id: group.id })).requirements,
    "ONLY_GROUP_A",
  );
  assert.match(
    (await f.exec(other, "skill_read", { id: group.id })).error,
    /不可访问/,
  );
  const spawned = await f.exec(a, "spawn_agent", {
    name: "临时助手",
    role: "校对",
    task: "核对任务",
  });
  const agentTask = f.store.get("tasks", spawned.taskId);
  const temp = await f.exec(agentTask, "skill_save", {
    name: "临时经验",
    description: "",
    content: "临时步骤",
    scope: "global",
    baseSkillId: generic.id,
  });
  assert.equal(temp.suggestedScope, "");
  assert.match(
    (await f.exec(child, "skill_read", { id: temp.id })).error,
    /不可访问/,
  );
  f.runtime.control(agentTask.id, "cancel");
  await f.runtime.agents.release(f.store.get("agents", spawned.agentId));
  assert.equal(f.store.get("skills", temp.id), null);
  assert.ok(f.store.get("skills", generic.id));
  assert.ok(f.store.get("skills", group.id));
});

test("version restore preserves the current narrow scope, rechecks generality and cannot reintroduce another site's content through HTTP", async (t) => {
  const f = fixture(t),
    task = f.task();
  const base = f.save({ content: "FIRST_PROCEDURE" });
  f.save({ ...base, content: "SECOND_PROCEDURE" });
  const version = f.store
    .all("versions")
    .find((item) => item.recordId === base.id);
  const app = await serve(f.runtime, { port: 0 });
  t.after(() => app.close());
  const { token } = await (await fetch(`${app.url}/api/bootstrap`)).json();
  const restore = async (id) => {
    const response = await fetch(`${app.url}/api/restore-version`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: app.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id }),
    });
    return { status: response.status, body: await response.json() };
  };
  const restored = await restore(version.id);
  assert.equal(restored.status, 200);
  assert.equal(restored.body.needsReview, true);
  assert.match(
    (await f.exec(task, "skill_read", { id: base.id })).error,
    /不可访问/,
  );
  const approved = f.save({
    ...f.store.get("skills", base.id),
    generalReviewed: true,
  });
  assert.equal(approved.content, "FIRST_PROCEDURE");
  f.save({
    ...approved,
    skillKind: "scoped",
    scope: `group:${f.a.id}`,
    content: "LOCAL_EXTENSION",
  });
  await restore(version.id);
  assert.equal(f.store.get("skills", base.id).scope, `group:${f.a.id}`);
  assert.equal(f.store.get("skills", base.id).skillKind, "scoped");
  const siteA = f.save({
    skillKind: "scoped",
    scope: "site:https://a.example",
    name: "网站规则",
    content: "SITE_A",
  });
  f.save({ ...siteA, content: "SITE_A_UPDATE" });
  const oldSiteVersion = f.store
    .all("versions")
    .find((item) => item.recordId === siteA.id);
  // Simulate an older release having moved this record to another website.
  f.store.patch("skills", siteA.id, {
    scope: "site:https://b.example",
    siteOrigin: "https://b.example",
    content: "SITE_B",
  });
  assert.equal((await restore(oldSiteVersion.id)).status, 400);
  assert.equal(f.store.get("skills", siteA.id).content, "SITE_B");
});

test("skill catalogs filter before counts and pagination, including inaccessible base templates", async (t) => {
  const f = fixture(t),
    task = f.task(),
    otherBot = f.runtime.saveBot({ name: "另一个 Bot" });
  const privateBase = f.save({ scope: `bot:${otherBot.id}` });
  for (let n = 0; n < 27; n++) {
    f.save({
      name: `VISIBLE_${n}`,
      skillKind: "scoped",
      scope: `group:${f.a.id}`,
      content: "本组流程",
    });
    f.save({
      name: `HIDDEN_${n}`,
      skillKind: "scoped",
      scope: `group:${f.b.id}`,
      content: "其他群组要求",
    });
  }
  const inaccessible = f.save({
    name: "隐藏依赖",
    skillKind: "scoped",
    scope: `group:${f.a.id}`,
    baseSkillId: privateBase.id,
  });
  assert.match(
    (await f.exec(task, "skill_read", { id: inaccessible.id })).error,
    /不可访问/,
  );
  let offset = 0,
    seen = [];
  do {
    const page = f.runtime.knowledgePage("skills", { offset }, task);
    assert.equal(page.total, 27);
    assert.ok(page.items.every((item) => item.title.startsWith("VISIBLE_")));
    seen.push(...page.items.map((item) => item.id));
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(new Set(seen).size, 27);
});

test("an extracted and reviewed procedure survives source cleanup without exposing or forgetting its provenance constraints", async (t) => {
  const f = fixture(t),
    task = f.task();
  const local = await f.exec(task, "skill_save", {
    name: "网站经验",
    description: "",
    content: "只对来源网站使用",
    scope: "site",
  });
  const extracted = f.save({ derivedFromSkillId: local.id });
  f.store.delete("skills", local.id);
  f.store.delete("groups", f.a.id);
  const updated = f.save({
    ...extracted,
    content: "读取当前任务的资料，检查当前授权，再验证结果。",
  });
  assert.equal(updated.version, 2);
  assert.throws(
    () => f.save({ ...updated, content: "执行甲网站编辑组的专属规定" }),
    /来源网站或群组/,
  );
  const other = f.task(f.b);
  const read = await f.exec(other, "skill_read", { id: updated.id });
  assert.equal(read.derivedFromContext, undefined);
  assert.ok(!JSON.stringify(read).includes("a.example"));
});
