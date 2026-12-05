import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import { hash } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { websiteState, mergeWebsiteState } from "../server/websites.mjs";

function approved(f, task, url, extra = {}) {
  const value = {
    id: `credential:${task.id}:${extra.suffix || "login"}`,
    type: "credential",
    botId: task.botId,
    taskId: task.id,
    origin: new URL(url).origin,
    url,
    status: "approved",
    createdAt: "2026-10-30T00:00:00.000Z",
    resolvedAt: "2026-10-30T00:01:00.000Z",
    ...extra,
  };
  f.store.put("approvals", value);
  f.runtime.websites.register(value);
  return value;
}
const cookie = (domain, value) => ({
  name: "session",
  value,
  domain,
  path: "/",
  expires: -1,
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
});

test("temporary workers inherit only their registered root owner's bound website session", async (t) => {
  const f = controlFixture(t);
  const origin = "https://site.example";
  const prior = f.root();
  approved(f, prior, `${origin}/studio/`);
  f.runtime.websites.persist(prior.id, {
    cookies: [
      cookie("site.example", "OWNER_PRIVATE"),
      cookie("other.example", "FOREIGN_PRIVATE"),
    ],
    origins: [
      { origin, localStorage: [{ name: "auth", value: "LOCAL_PRIVATE" }] },
      {
        origin: "https://other.example",
        localStorage: [{ name: "auth", value: "FOREIGN_PRIVATE" }],
      },
    ],
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: `管理 ${origin}`,
    siteOrigin: origin,
  });
  const child = await f.exec(root, "spawn_agent", {
    name: "页面检查员",
    role: "网站检查",
    task: "检查当前网站的编辑字段",
    waitForResult: false,
  });
  assert.ok(child.taskId, JSON.stringify(child));
  const task = () => f.store.get("tasks", child.taskId);
  const bot = f.runtime.getBot(child.agentId);
  const state = () =>
    f.runtime.websites.initialState(bot, task(), `${origin}/studio/`).state;
  assert.deepEqual(
    state().cookies.map((c) => c.value),
    ["OWNER_PRIVATE"],
  );
  assert.equal(state().origins.length, 1);
  assert.match(f.runtime.websites.prompt(bot, task()), /studio/);
  assert.doesNotMatch(
    f.runtime.websites.prompt(bot, task()),
    /OWNER_PRIVATE|LOCAL_PRIVATE|FOREIGN_PRIVATE/,
  );
  assert.equal(
    f.runtime.websites.initialState(bot, task(), "https://other.example/")
      .state,
    undefined,
  );
  const nested = await f.exec(task(), "spawn_agent", {
    name: "嵌套检查员",
    role: "检查",
    task: "核对同站页面",
    waitForResult: false,
  });
  assert.ok(nested.taskId, JSON.stringify(nested));
  assert.equal(
    f.runtime.websites.initialState(
      f.runtime.getBot(nested.agentId),
      f.store.get("tasks", nested.taskId),
      origin,
    ).state.cookies[0].value,
    "OWNER_PRIVATE",
  );
  const profile = f.runtime.websites.profiles(f.bot.id)[0];
  f.runtime.websites.save({ ...profile, shareLogin: false });
  assert.equal(state(), undefined);
  f.runtime.websites.save({ ...profile, shareLogin: true });
  for (const patch of [
    { botWorkspaceId: "different-workspace" },
    { status: "paused" },
    { status: "completed" },
    { rootId: prior.id },
  ]) {
    const before = task();
    f.store.patch("tasks", child.taskId, patch);
    assert.equal(state(), undefined, JSON.stringify(patch));
    f.store.put("tasks", before);
  }
  f.store.patch("tasks", root.id, { status: "paused" });
  assert.equal(state(), undefined);
  f.store.patch("tasks", root.id, { status: root.status });
  const agent = f.store.get("agents", child.agentId);
  f.store.patch("agents", child.agentId, { ownerBotId: "different-owner" });
  assert.equal(state(), undefined);
  f.store.put("agents", agent);
  f.store.patch("agents", child.agentId, { status: "released" });
  assert.equal(state(), undefined);
  f.store.put("agents", agent);
  assert.equal(state().cookies[0].value, "OWNER_PRIVATE");
  const preserved = f.runtime.websites.sharedState(profile);
  f.runtime.websites.persist(child.taskId, { cookies: [], origins: [] });
  assert.deepEqual(f.runtime.websites.sharedState(profile), preserved);
});

test("temporary website browsers reuse login across restart and erase only their own snapshot on release", async (t) => {
  const f = controlFixture(t);
  f.bot = f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const site = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const loggedIn = req.headers.cookie?.includes("SESSION_TEST_PRIVATE");
    res.end(
      `<title>检查后台</title><h1>${loggedIn ? "已登录后台" : "需要登录"}</h1><input id="draft">`,
    );
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    site.closeAllConnections();
    site.close();
  });
  const origin = `http://127.0.0.1:${site.address().port}`;
  const prior = f.root();
  approved(f, prior, `${origin}/studio/`);
  f.runtime.websites.persist(prior.id, {
    cookies: [
      { ...cookie("127.0.0.1", "SESSION_TEST_PRIVATE"), secure: false },
    ],
    origins: [],
  });
  const profile = f.runtime.websites.profiles(f.bot.id)[0];
  const original = f.runtime.websites.sharedState(profile);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: `检查 ${origin}`,
    siteOrigin: origin,
  });
  const child = await f.exec(root, "spawn_agent", {
    name: "页面检查",
    role: "检查",
    task: "检查后台字段",
    waitForResult: false,
  });
  const childTask = () => f.store.get("tasks", child.taskId);
  const opened = await f.exec(childTask(), "browser_open", {
    url: `${origin}/studio/`,
  });
  assert.equal(opened.error, undefined, JSON.stringify(opened));
  assert.match(opened.text, /已登录后台/);
  assert.doesNotMatch(JSON.stringify(opened), /SESSION_TEST_PRIVATE/);
  await f.runtime.persistBrowserState(child.taskId);
  assert.ok(f.vault.get(`browser-task:${child.taskId}`));
  assert.equal(
    f.vault.get(`browser-login:${child.agentId}:${hash(root.conversationId)}`),
    "",
  );
  assert.deepEqual(f.runtime.websites.sharedState(profile), original);
  await f.restart();
  const restored = await f.exec(childTask(), "browser_open", {
    url: `${origin}/studio/`,
  });
  assert.match(restored.text, /已登录后台/);
  assert.equal(
    f.store.all("approvals").filter((a) => a.type === "credential").length,
    1,
  );
  f.store.patch("tasks", child.taskId, { status: "completed" });
  await f.runtime.agents.release(f.store.get("agents", child.agentId));
  assert.equal(f.vault.get(`browser-task:${child.taskId}`), "");
  assert.deepEqual(f.runtime.websites.sharedState(profile), original);
  assert.ok(
    f.runtime.browserTabs().every((tab) => tab.taskId !== child.taskId),
  );
});

test("legacy confirmed login links the same Bot's site across chats without merging task or group requirements", async (t) => {
  const f = controlFixture(t),
    personal = f.root();
  const approval = approved(f, personal, "https://site.example/studio-hidden/");
  // Emulate the encrypted pre-upgrade conversation snapshot after old tasks
  // released their private task key. No credential plaintext enters metadata.
  f.vault.set(
    `browser-login:${f.bot.id}:${hash(personal.conversationId)}`,
    JSON.stringify({
      cookies: [
        cookie("site.example", "SESSION_PRIVATE"),
        cookie("foreign.example", "FOREIGN_PRIVATE"),
      ],
      origins: [
        {
          origin: "https://site.example",
          localStorage: [{ name: "auth", value: "LOCAL_PRIVATE" }],
        },
        {
          origin: "https://foreign.example",
          localStorage: [{ name: "other", value: "FOREIGN_PRIVATE" }],
        },
      ],
    }),
  );
  f.store.delete("websites", f.runtime.websites.profiles(f.bot.id)[0].id);
  await f.restart();
  const profile = f.runtime.websites.profiles(f.bot.id)[0];
  assert.equal(profile.sourceTaskId, personal.id);
  assert.equal(profile.adminUrl, approval.url);
  const group = f.runtime.saveGroup({
    name: "网站团队",
    members: [f.bot.id],
    leaderId: f.bot.id,
  });
  const task = f.runtime.enqueue({
    botId: f.bot.id,
    conversationId: `group:${group.id}`,
    goal: "请管理 site.example，先查已有后台。",
  });
  assert.equal(
    f.runtime.knowledge.context(task).siteOrigin,
    "https://site.example",
  );
  f.runtime.knowledge.saveUser("memories", {
    scope: "global",
    category: "preference",
    title: "偏好",
    content: "GENERAL_PREFERENCE",
  });
  f.runtime.knowledge.saveUser("memories", {
    scope: "site:https://site.example",
    category: "context",
    title: "网站",
    content: "SITE_REQUIREMENT",
  });
  f.runtime.knowledge.saveBot(
    "memories",
    { title: "私聊任务", content: "PRIVATE_TASK_REQUIREMENT" },
    personal,
    f.bot,
  );
  const prompt =
    f.runtime.prompt(f.bot, task) + f.runtime.websites.prompt(f.bot, task);
  assert.match(prompt, /GENERAL_PREFERENCE/);
  assert.match(prompt, /SITE_REQUIREMENT/);
  assert.match(prompt, /studio-hidden/);
  assert.doesNotMatch(
    prompt,
    /PRIVATE_TASK_REQUIREMENT|SESSION_PRIVATE|FOREIGN_PRIVATE|LOCAL_PRIVATE/,
  );
  const state = f.runtime.websites.initialState(
    f.bot,
    task,
    approval.url,
  ).state;
  assert.equal(state.cookies.length, 1);
  assert.equal(state.origins.length, 1);
  assert.equal(state.cookies[0].value, "SESSION_PRIVATE");
  const other = f.runtime.saveBot({ name: "另外的 Bot" });
  assert.equal(
    f.runtime.websites.initialState(
      other,
      { ...task, botId: other.id },
      approval.url,
    ).state,
    undefined,
  );
  assert.equal(f.runtime.websites.prompt(other, task), "");
  assert.equal(
    f.runtime.websites.initialState(
      { ...f.bot, ephemeral: true },
      task,
      approval.url,
    ).state,
    undefined,
  );
  const unrelated = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "其他网站",
    siteOrigin: "https://other.example",
  });
  assert.equal(f.runtime.websites.prompt(f.bot, unrelated), "");
  assert.equal(
    f.runtime.websites.initialState(f.bot, unrelated, approval.url).state,
    undefined,
  );
  const app = await serve(f.runtime, { port: 0 });
  t.after(() => app.close());
  const publicState = await (
    await fetch(`${app.url}/api/state`, {
      headers: { Authorization: `Bearer ${app.token}` },
    })
  ).json();
  assert.equal(publicState.websites[0].hasSavedSession, true);
  assert.doesNotMatch(
    JSON.stringify(publicState.websites),
    /SESSION_PRIVATE|FOREIGN_PRIVATE|LOCAL_PRIVATE|cookies|localStorage|sourceConversationId/,
  );
  f.runtime.websites.save({ ...profile, enabled: false });
  await f.restart();
  assert.equal(f.runtime.websites.profiles(f.bot.id)[0].enabled, false);
  assert.equal(f.runtime.websites.prompt(f.bot, task), "");
  assert.equal(
    f.runtime.knowledge.context(task).siteOrigin,
    "https://site.example",
  );
});

test("website identity only follows explicit user input and confirmed fixed endpoints", (t) => {
  const f = controlFixture(t);
  const own = f.runtime.websites.save({
    botId: f.bot.id,
    origin: "https://site.example",
    adminUrl: "https://site.example/studio/",
  });
  const task = f.root();
  f.store.message(task.conversationId, "assistant", "https://site.example", {
    taskId: task.id,
  });
  assert.equal(f.runtime.knowledge.context(task).siteOrigin, "");
  const answerTask = f.root();
  f.store.put("approvals", {
    id: "answered-site",
    taskId: answerTask.id,
    type: "question",
    status: "approved",
    answer: "就是 site.example",
  });
  assert.equal(
    f.runtime.knowledge.context(answerTask).siteOrigin,
    "https://site.example",
  );
  f.store.message(
    task.conversationId,
    "user",
    "后台是 https://site.example/studio/",
    { taskId: task.id },
  );
  assert.equal(
    f.runtime.knowledge.context(task).siteOrigin,
    "https://site.example",
  );
  assert.equal(
    f.runtime.websites.infer(f.bot.id, "https://site.example.evil.test/"),
    "",
  );
  assert.equal(
    f.runtime.websites.infer(f.bot.id, "https://evil.test/?next=site.example"),
    "",
  );
  assert.equal(
    f.runtime.websites.infer(f.bot.id, "http://site.example/studio/"),
    "",
  );
  f.runtime.websites.save({
    botId: f.bot.id,
    origin: "https://other.example",
    adminUrl: "https://other.example/studio/",
  });
  assert.equal(
    f.runtime.websites.infer(f.bot.id, "site.example 和 other.example"),
    "",
  );
  assert.throws(
    () =>
      f.runtime.websites.save({ ...own, adminUrl: "https://other.example/" }),
    /同/,
  );
  assert.throws(
    () =>
      f.runtime.websites.save({
        ...own,
        adminUrl: "https://site.example/?token=SECRET",
      }),
    /查询参数/,
  );
  approved(f, task, "https://pending.example/login", { status: "pending" });
  approved(f, task, "https://unsafe.example/login?token=SECRET");
  assert.equal(f.runtime.websites.profiles(f.bot.id).length, 2);
});

test("a login on a known editor fragment renews its stable site profile without saving private URL fragments", (t) => {
  const f = controlFixture(t),
    first = f.root(),
    next = f.root();
  approved(f, first, "https://site.example/studio/");
  approved(f, next, "https://site.example/studio/#edit:private-draft", {
    resolvedAt: "2026-11-01T10:00:00Z",
  });
  const [profile] = f.runtime.websites.profiles(f.bot.id);
  assert.equal(profile.adminUrl, "https://site.example/studio/");
  assert.equal(profile.sourceTaskId, next.id);
  assert.ok(!JSON.stringify(profile).includes("private-draft"));
  approved(f, first, "https://unrelated.example/login#fragment");
  assert.equal(f.runtime.websites.profiles(f.bot.id).length, 1);
});

test("session snapshots preserve other origins and never let an old task overwrite a newer account", (t) => {
  const f = controlFixture(t),
    a = f.root(),
    b = f.root();
  approved(f, a, "https://login.example/studio");
  let profile = f.runtime.websites.profiles(f.bot.id)[0];
  f.runtime.websites.persist(a.id, {
    cookies: [cookie("login.example", "OLD_ACCOUNT")],
    origins: [],
  });
  approved(f, b, "https://login.example/studio", {
    resolvedAt: "2026-10-30T01:00:00.000Z",
  });
  profile = f.runtime.websites.profiles(f.bot.id)[0];
  f.runtime.websites.persist(b.id, {
    cookies: [cookie("login.example", "NEW_ACCOUNT")],
    origins: [],
  });
  f.runtime.websites.persist(a.id, {
    cookies: [cookie("login.example", "STALE_ACCOUNT")],
    origins: [],
  });
  assert.equal(
    f.runtime.websites.sharedState(profile).cookies[0].value,
    "NEW_ACCOUNT",
  );
  const filtered = websiteState(
    {
      cookies: [
        cookie("login.example", "RIGHT"),
        cookie(".example", "PARENT"),
        cookie("other.example", "OTHER"),
        { ...cookie("login.example", "EXPIRED"), expires: 1 },
      ],
      origins: [],
    },
    profile.origin,
  );
  assert.deepEqual(
    filtered.cookies.map((c) => c.value),
    ["RIGHT"],
  );
  const merged = mergeWebsiteState(
    {
      cookies: [cookie("different.example", "KEEP")],
      origins: [
        {
          origin: "https://different.example",
          localStorage: [{ name: "draft", value: "KEEP" }],
        },
      ],
    },
    filtered,
    profile.origin,
  );
  assert.equal(merged.cookies.length, 2);
  assert.equal(merged.origins[0].localStorage[0].value, "KEEP");
  f.runtime.websites.persist(b.id, { cookies: [], origins: [] });
  assert.equal(
    f.runtime.websites.sharedState(profile),
    null,
    "logout must not revive a stale legacy snapshot",
  );
});

test("a real secure login is reused in a group without exposing the password or replacing its already-open draft", async (t) => {
  const f = controlFixture(t);
  f.bot = f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  let loginPosts = 0;
  const password = "fixture-only-password-765";
  const site = http.createServer(async (req, res) => {
    if (req.url === "/login") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const submitted = JSON.parse(body);
      assert.equal(submitted.password, password);
      loginPosts++;
      res.setHeader(
        "Set-Cookie",
        `website_session=${submitted.username === "second-user" ? "SECOND_ACCOUNT" : "AUTHENTICATED"}; Max-Age=3600; HttpOnly; SameSite=Lax`,
      );
      return res.end("ok");
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      `<title>测试后台</title><h1>${req.headers.cookie?.includes("SECOND_ACCOUNT") ? "新账号后台" : req.headers.cookie?.includes("AUTHENTICATED") ? "已登录后台" : "待登录"}</h1><input id="user"><input type="password" id="password"><textarea id="draft"></textarea><button id="login" onclick="fetch('/login',{method:'POST',body:JSON.stringify({username:document.querySelector('#user').value,password:document.querySelector('#password').value})}).then(()=>{localStorage.setItem('account','KNOWN');document.querySelector('h1').textContent='已登录后台';})">登录</button>`,
    );
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  t.after(() => {
    site.closeAllConnections();
    site.close();
  });
  const origin = `http://127.0.0.1:${site.address().port}`;
  const group = f.runtime.saveGroup({
    name: "网站管理团队",
    members: [f.bot.id],
    leaderId: f.bot.id,
  });
  const groupTask = f.runtime.enqueue({
    botId: f.bot.id,
    conversationId: `group:${group.id}`,
    goal: `管理 ${origin}`,
  });
  const oldPage = await f.exec(groupTask, "browser_open", {
    url: `${origin}/draft`,
  });
  await f.exec(groupTask, "browser_action", {
    pageId: oldPage.pageId,
    actions: [{ kind: "fill", target: "#draft", value: "未保存的群任务草稿" }],
  });
  // Explicitly hand off the same Bot's website ownership while retaining the
  // open draft; a separate private root must not silently interleave edits.
  f.runtime.control(groupTask.id, "pause");
  const personal = f.runtime.enqueue({
    botId: f.bot.id,
    goal: `管理 ${origin}`,
  });
  const login = await f.exec(personal, "browser_open", {
    url: `${origin}/studio-hidden`,
  });
  await assert.rejects(
    f.exec(personal, "browser_request_login", {
      pageId: login.pageId,
      usernameSelector: "#user",
      passwordSelector: "#password",
      reason: "登录测试网站",
    }),
  );
  f.store.patch("tasks", personal.id, { status: "waiting_user" });
  const form = f.store.all("approvals").find((a) => a.type === "credential");
  await f.runtime.submitCredential({
    id: form.id,
    values: { username: "website-user", password },
  });
  await f.exec(personal, "browser_action", {
    pageId: login.pageId,
    actions: [{ kind: "click", target: "#login", value: "" }],
  });
  for (let n = 0; n < 100 && !loginPosts; n++)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(loginPosts, 1);
  await f.exec(personal, "browser_open", { url: `${origin}/verify` });
  const publicProfile = f.runtime.websites.public(
    f.runtime.websites.profiles(f.bot.id)[0],
  );
  assert.equal(publicProfile.hasSavedSession, true);
  assert.equal(publicProfile.adminUrl, `${origin}/studio-hidden`);
  f.store.patch("tasks", personal.id, { status: "completed" });
  f.runtime.control(groupTask.id, "resume");
  const groupPage = await f.exec(groupTask, "browser_open", {
    url: publicProfile.adminUrl,
  });
  assert.equal(groupPage.error, undefined, JSON.stringify(groupPage));
  assert.match(groupPage.text, /已登录后台/);
  const prior = await f.exec(groupTask, "browser_read", {
    pageId: oldPage.pageId,
  });
  assert.ok(prior.inputs.some((input) => input.value === "未保存的群任务草稿"));
  assert.match(
    prior.text,
    /待登录/,
    "the old page is not navigated or overwritten",
  );
  assert.equal(
    loginPosts,
    1,
    "the group must reuse the session without posting credentials again",
  );
  assert.match(
    (await f.exec(groupTask, "browser_read", { pageId: login.pageId })).error,
    /不属于当前任务/,
  );
  assert.doesNotMatch(
    JSON.stringify({
      profiles: f.runtime.websites.profiles(f.bot.id),
      calls: f.store.calls(personal.id),
      metadata: publicProfile,
      prompt: f.runtime.websites.prompt(f.bot, groupTask),
    }),
    new RegExp(password),
  );
  assert.equal(
    f.store.all("approvals").filter((a) => a.type === "credential").length,
    1,
  );
  // An explicit new login in the old tab wins for subsequent opens and saved
  // state, without resetting the already-open imported account's page.
  await assert.rejects(
    f.exec(groupTask, "browser_request_login", {
      pageId: oldPage.pageId,
      usernameSelector: "#user",
      passwordSelector: "#password",
      reason: "明确切换测试账号",
    }),
  );
  f.store.patch("tasks", groupTask.id, { status: "waiting_user" });
  const secondForm = f.store
    .all("approvals")
    .findLast((a) => a.type === "credential");
  await f.runtime.submitCredential({
    id: secondForm.id,
    values: { username: "second-user", password },
  });
  await f.exec(groupTask, "browser_action", {
    pageId: oldPage.pageId,
    actions: [{ kind: "click", target: "#login", value: "" }],
  });
  for (let n = 0; n < 100 && loginPosts < 2; n++)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(loginPosts, 2);
  const changed = await f.exec(groupTask, "browser_open", {
    url: publicProfile.adminUrl,
  });
  assert.match(changed.text, /新账号后台/);
  assert.match(
    (await f.exec(groupTask, "browser_read", { pageId: groupPage.pageId }))
      .text,
    /已登录后台/,
  );
  await f.runtime.closeBrowsers();
  const restored = await f.exec(groupTask, "browser_open", {
    url: publicProfile.adminUrl,
  });
  assert.match(restored.text, /新账号后台/);
  await f.runtime.releaseTaskBrowser(groupTask.id);
  assert.ok(
    f.runtime.browserTabs().every((tab) => tab.taskId !== groupTask.id),
  );
});
