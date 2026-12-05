import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { serve } from "../server/http.mjs";

test("Bot gets a durable personal library at creation; own private and group history is recalled without peer or temporary-agent access", async (t) => {
  const f = controlFixture(t),
    b = f.runtime.saveBot({ name: "写作者" });
  const library = f.store.get("botLibraries", b.id);
  assert.equal(library.botId, b.id);
  assert.equal(f.runtime.botLibrary.recall(b.id).total, 0);
  const group = f.runtime.saveGroup({
    name: "历史团队",
    members: [b.id, f.bot.id],
    leaderId: f.bot.id,
  });
  const a = f.runtime.enqueue({
    botId: b.id,
    goal: "私聊后台资料",
    siteOrigin: "https://site.example",
  });
  f.runtime.contexts.archive(a.id, {
    role: "user",
    content: "后台是 https://site.example/studio-exact/。",
  });
  f.runtime.contexts.archive(a.id, {
    role: "assistant",
    content: "记得这个后台，稿件仍是草稿。",
  });
  f.store.patch("tasks", a.id, {
    status: "completed",
    result: "草稿已写好，尚未发布",
  });
  const parent = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "整理交付",
    conversationId: `group:${group.id}`,
  });
  const child = f.runtime.enqueue({
    botId: b.id,
    parentId: parent.id,
    goal: "审核草稿",
    conversationId: `group:${group.id}`,
  });
  const recall = await f.exec(child, "bot_recall", { query: "studio-exact" });
  assert.equal(recall.items[0].taskId, a.id);
  assert.equal(recall.items[0].conversation, "单聊");
  assert.match(
    (await f.exec(child, "bot_recall", { taskId: a.id })).content,
    /草稿/,
  );
  assert.equal(
    f.runtime.botLibrary.describe(child).interlocutor.botId,
    f.bot.id,
  );
  assert.match(
    (await f.exec(parent, "bot_recall", { taskId: a.id })).error,
    /不属于/,
  );
  // The original task-only protocol reader remains scoped.
  assert.equal(f.runtime.contexts.canRead(a, child), false);
  assert.equal(
    f.runtime.tools.get("bot_recall").available({ ephemeral: true }),
    false,
  );
  await f.restart();
  assert.equal(f.store.get("botLibraries", b.id).createdAt, library.createdAt);
  assert.match(
    f.runtime.botLibrary.recall(b.id, { taskId: a.id }).content,
    /studio-exact/,
  );
});

test("personal memory persists, is pageable across chats, retains scope and cannot replace another project's same-title memory", async (t) => {
  const f = controlFixture(t),
    group = f.runtime.saveGroup({
      name: "团队",
      members: [f.bot.id],
      leaderId: f.bot.id,
    });
  const a = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "A",
    siteOrigin: "https://a.example",
  });
  const b = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "B",
    siteOrigin: "https://b.example",
  });
  const same = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "A in group",
    conversationId: `group:${group.id}`,
    siteOrigin: "https://a.example",
  });
  const save = (task, content) =>
    f.exec(task, "memory_save", {
      title: "站点",
      content,
      scope: "bot",
      source: "用户",
    });
  const ma = await save(a, "A_ONLY" + "长资料".repeat(3000)),
    mb = await save(b, "B_ONLY");
  assert.notEqual(ma.id, mb.id);
  assert.equal(ma.status, "personal");
  assert.equal(f.runtime.knowledge.visible(ma, same), true);
  assert.equal(f.runtime.knowledge.visible(ma, b), false);
  const rule = await save(same, "GROUP_RULE");
  assert.equal(f.runtime.knowledge.visible(rule, a), false);
  assert.match(
    (await f.exec(b, "bot_recall", { memoryId: ma.id })).content,
    /A_ONLY/,
  );
  let content = "",
    offset = 0;
  do {
    const page = await f.exec(b, "bot_recall", { memoryId: ma.id, offset });
    content += page.content;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(content, ma.content);
  const edited = f.runtime.knowledge.saveUser("memories", {
    ...ma,
    content: "EDITED",
  });
  assert.equal(edited.status, "personal");
  assert.equal(edited.siteOrigin, ma.siteOrigin);
  const other = f.runtime.saveBot({ name: "另一个" });
  assert.throws(
    () => f.runtime.botLibrary.recall(other.id, { memoryId: ma.id }),
    /不属于/,
  );
  await f.restart();
  assert.equal(
    f.runtime.botLibrary.recall(f.bot.id, { memoryId: ma.id }).content,
    "EDITED",
  );
});

test("automatic personal context excludes another website brief, but exposes own ongoing work and explicitly recallable history", (t) => {
  const f = controlFixture(t);
  const a = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "SITE_A_PRIVATE_REQUIREMENT",
    siteOrigin: "https://a.example",
  });
  const b = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "B",
    siteOrigin: "https://b.example",
  });
  const prompt = f.runtime.botLibrary.prompt(f.bot, b);
  assert.ok(prompt.includes(a.id));
  assert.ok(!prompt.includes("SITE_A_PRIVATE_REQUIREMENT"));
  assert.match(prompt, /同一个 Bot/);
  assert.match(prompt, /用户/);
  assert.match(
    f.runtime.botLibrary.recall(f.bot.id, { query: "SITE_A" }).items[0].goal,
    /SITE_A/,
  );
});

test("original personal history is paged completely and known secrets remain redacted", async (t) => {
  const f = controlFixture(t),
    a = f.root();
  f.vault.set("test-private", "private-secret-6b2e95d71830");
  const raw = "完整记录".repeat(4000) + "private-secret-6b2e95d71830";
  f.runtime.contexts.archive(a.id, { role: "assistant", content: raw });
  let joined = "",
    offset = 0;
  do {
    const p = f.runtime.botLibrary.recall(f.bot.id, { taskId: a.id, offset });
    joined += p.content;
    offset = p.nextOffset;
  } while (offset !== null);
  assert.ok(joined.startsWith("[assistant] 完整记录"));
  assert.equal(joined.includes("private-secret-6b2e95d71830"), false);
  assert.equal(joined.split("完整记录").length - 1, 4000);
  f.store.patch("tasks", a.id, { result: "private-secret-6b2e95d71830" });
  assert.ok(
    !f.runtime.botLibrary
      .prompt(f.bot, f.root())
      .includes("private-secret-6b2e95d71830"),
  );
});

test("same-site independent tasks see an activity index, not unlinked drafts or plans; explicit recall and continuation retain them", (t) => {
  const f = controlFixture(t);
  const old = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "Prior writing task",
    siteOrigin: "https://site.example",
  });
  f.runtime.contexts.archive(old.id, {
    role: "assistant",
    content: "PRIOR_DRAFT_BODY",
  });
  f.store.patch("tasks", old.id, {
    status: "paused",
    pauseReason: "user",
    result: "PRIOR_DRAFT_BODY",
    contextCheckpoint: { content: "PRIOR_TEAM_AND_PLAN" },
  });
  const fresh = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "Create a new team and write a new article",
    siteOrigin: "https://site.example",
  });
  const prompt = f.runtime.botLibrary.prompt(f.bot, fresh);
  assert.ok(prompt.includes(old.id));
  assert.ok(prompt.includes("history_index"));
  assert.ok(!prompt.includes("PRIOR_DRAFT_BODY"));
  assert.ok(!prompt.includes("PRIOR_TEAM_AND_PLAN"));
  assert.match(
    f.runtime.botLibrary.recall(f.bot.id, { taskId: old.id }).content,
    /PRIOR_DRAFT_BODY/,
  );
  f.store.patch("tasks", old.id, { status: "completed" });
  const linked = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "Continue the completed article",
    siteOrigin: "https://site.example",
    contextTaskId: old.id,
  });
  assert.match(f.runtime.botLibrary.prompt(f.bot, linked), /PRIOR_DRAFT_BODY/);
  assert.match(
    f.runtime.botLibrary.prompt(f.bot, linked),
    /PRIOR_TEAM_AND_PLAN/,
  );
});

test("moving a note to another Bot does not expose its later private edits through the original task ID", async (t) => {
  const f = controlFixture(t),
    a = f.root(),
    b = f.runtime.saveBot({ name: "另一位" });
  const note = f.runtime.knowledge.saveBot(
    "memories",
    { title: "原记忆", content: "OLD", scope: "task", source: "user" },
    a,
    f.bot,
  );
  f.runtime.knowledge.saveUser("memories", {
    ...note,
    scope: `bot:${b.id}`,
    category: "preference",
    content: "NEW_PRIVATE_NOTE",
    siteOrigin: "",
    groupId: "",
  });
  assert.throws(
    () => f.runtime.botLibrary.recall(f.bot.id, { memoryId: note.id }),
    /不属于/,
  );
  assert.equal(
    f.runtime.botLibrary.recall(f.bot.id, { query: "NEW_PRIVATE_NOTE" })
      .memories.length,
    0,
  );
  assert.equal(
    f.runtime.botLibrary.recall(f.bot.id, { query: "NEW_PRIVATE_NOTE" }).total,
    0,
  );
  assert.equal(
    f.runtime.botLibrary.recall(b.id, { memoryId: note.id }).content,
    "NEW_PRIVATE_NOTE",
  );
});

test("new single publications summarize unlinked paused history but retain unresolved writes and explicit recall", (t) => {
  const f = controlFixture(t),
    origin = "https://site.example";
  const paused = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: origin,
    goal: "OLD_PAUSED_UNRELATED",
  });
  f.store.patch("tasks", paused.id, { status: "paused" });
  const uncertain = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: origin,
    goal: "Unresolved write",
  });
  f.store.patch("tasks", uncertain.id, {
    status: "paused",
    attentionCall: "unresolved",
  });
  const current = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: origin,
    goal: "自主派活并发布一篇新文章",
  });
  const prompt = f.runtime.botLibrary.prompt(f.bot, current);
  assert.ok(!prompt.includes(paused.id));
  assert.ok(!prompt.includes("OLD_PAUSED_UNRELATED"));
  assert.ok(prompt.includes("1 条已暂停"));
  assert.ok(prompt.includes(uncertain.id));
  assert.ok(
    f.runtime.botLibrary
      .recall(f.bot.id, { taskId: paused.id })
      .content.includes("OLD_PAUSED_UNRELATED"),
  );
});

test("ordinary group follow-ups steer current work, completed conversation retains website, explicit new remains independent and manual pause stays paused", async (t) => {
  const f = controlFixture(t),
    group = f.runtime.saveGroup({
      name: "团队",
      members: [f.bot.id],
      leaderId: f.bot.id,
    });
  const app = await serve(f.runtime, { port: 0 });
  t.after(() => app.close());
  const { token } = await (await fetch(`${app.url}/api/bootstrap`)).json();
  const post = async (body) => {
    const r = await fetch(`${app.url}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: app.url,
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        conversationId: `group:${group.id}`,
        mode: "steer",
        ...body,
      }),
    });
    return { status: r.status, body: await r.json() };
  };
  const first = (
    await post({ content: "检查网站", siteOrigin: "https://a.example" })
  ).body;
  const next = (await post({ content: "诊断后给我报告" })).body;
  assert.equal(next.id, first.id);
  assert.equal(f.store.all("tasks").length, 1);
  f.runtime.control(first.id, "pause");
  assert.equal(
    (await post({ content: "补充要求，先不执行" })).body.status,
    "paused",
  );
  f.store.patch("tasks", first.id, {
    status: "completed",
    result: "已完成诊断",
  });
  const continued = (
    await post({
      content: "报告简明一点",
      siteOrigin: "https://A.example/another-path",
    })
  ).body;
  assert.ok(continued.knowledgeContext.linkedTaskIds.includes(first.id));
  assert.equal(continued.knowledgeContext.siteOrigin, "https://a.example");
  const independent = (await post({ content: "新工作", mode: "new" })).body;
  assert.deepEqual(independent.knowledgeContext.linkedTaskIds, []);
  assert.equal(independent.knowledgeContext.siteOrigin, "");
  assert.notEqual((await post({ content: "继续" })).status, 200);
  assert.equal(
    (await post({ content: "继续", taskId: continued.id })).body.id,
    continued.id,
  );
});
