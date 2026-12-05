import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import { serve } from "../server/http.mjs";
import { installBrowserPreview } from "../server/browser-preview.mjs";

test("background task pages have authenticated, read-only, task-bound previews and retain login isolation", async (t) => {
  const f = controlFixture(t);
  assert.equal(f.runtime.browserHeadless, true);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  let visits = 0;
  const site = http.createServer((req, res) => {
    visits++;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/one")
      res.setHeader("Set-Cookie", "session=one; Max-Age=3600; SameSite=Lax");
    res.end(
      `<title>预览 ${req.url}</title><h1>${req.url}</h1><p>${req.headers.cookie || "no session"}</p><p id="headless"></p><script>headless.textContent=navigator.userAgent.includes('HeadlessChrome')?'HEADLESS':'VISIBLE';</script><input id="user"><input id="password" type="password">`,
    );
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  t.after(() => {
    site.closeAllConnections();
    site.close();
  });
  const base = `http://127.0.0.1:${site.address().port}`;
  const a = f.root();
  const group = f.runtime.saveGroup({
    name: "隔离验证组",
    members: [f.bot.id],
    leaderId: f.bot.id,
  });
  const b = f.runtime.enqueue({
    botId: f.bot.id,
    conversationId: `group:${group.id}`,
    goal: "另一个群的网页",
  });
  const first = await f.exec(a, "browser_open", { url: `${base}/one` });
  assert.match(first.text, /HEADLESS/);
  const second = await f.exec(b, "browser_open", { url: `${base}/two` });
  assert.match(second.text, /no session/);
  assert.equal(f.runtime.browserTabs().length, 2);
  const app = await serve(f.runtime, { port: 0 });
  t.after(() => app.close());
  const endpoint = `${app.url}/api/browser/preview/${first.pageId}?task=${a.id}`;
  assert.equal((await fetch(endpoint)).status, 401);
  const headers = { Authorization: `Bearer ${app.token}` };
  assert.equal(
    (
      await fetch(endpoint, {
        headers: { ...headers, Origin: "https://foreign.example" },
      })
    ).status,
    403,
  );
  assert.equal(
    (await fetch(endpoint.replace(a.id, b.id), { headers })).status,
    400,
  );
  const before = {
    visits,
    calls: f.store.calls(a.id).length,
    artifacts: f.store.all("artifacts").length,
  };
  const capture = await fetch(endpoint, { headers });
  assert.match(capture.headers.get("cache-control"), /no-store/);
  const preview = await capture.json();
  assert.equal(preview.pageId, first.pageId);
  assert.equal(preview.taskId, a.id);
  assert.equal(preview.url, `${base}/one`);
  assert.match(preview.image, /^data:image\/jpeg;base64,/);
  assert.equal(
    Buffer.from(preview.image.split(",")[1], "base64")
      .subarray(0, 2)
      .toString("hex"),
    "ffd8",
  );
  assert.deepEqual(
    {
      visits,
      calls: f.store.calls(a.id).length,
      artifacts: f.store.all("artifacts").length,
    },
    before,
  );
  assert.match(
    (await f.exec(b, "browser_read", { pageId: first.pageId })).error,
    /不属于当前任务/,
  );
  const control = await f.exec(a, "http_request", {
    url: endpoint,
    method: "GET",
    body: "",
    connectionId: "",
  });
  assert.match(control.error, /执行器|控制接口|工作台/);
  await assert.rejects(
    f.exec(a, "browser_request_login", {
      pageId: first.pageId,
      usernameSelector: "#user",
      passwordSelector: "#password",
      reason: "测试登录",
    }),
  );
  f.store.patch("tasks", a.id, { status: "waiting_user" });
  assert.equal((await fetch(endpoint, { headers })).status, 400);
  const approval = f.store
    .all("approvals")
    .find((item) => item.type === "credential");
  await f.runtime.submitCredential({
    id: approval.id,
    values: { username: "preview-account", password: "123" },
  });
  assert.equal(f.runtime.hasSensitiveInput(), true);
  assert.equal(f.runtime.browserPreviewBlocked(), false);
  // The user's preview can return; the model still cannot take images.
  assert.match(
    (await f.exec(a, "browser_screenshot", { pageId: first.pageId })).error,
    /安全输入保护/,
  );
  const afterLogin = await (await fetch(endpoint, { headers })).json();
  assert.match(afterLogin.image, /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/);
  assert.ok(!JSON.stringify(f.store.calls(a.id)).includes("preview-account"));
  f.store.patch("tasks", a.id, { status: "paused" });
  await f.runtime.closeBrowsers();
  assert.equal((await fetch(endpoint, { headers })).status, 400);
  f.store.patch("tasks", a.id, { status: "queued" });
  const reopened = await f.exec(a, "browser_open", { url: `${base}/restored` });
  assert.match(reopened.text, /session=one/);
  assert.notEqual(reopened.pageId, first.pageId);
});

function fakeCapture() {
  let finish,
    calls = 0,
    options;
  const approvals = [],
    page = {
      isClosed: () => false,
      url: () => "https://fixture.example/page",
      title: async () => "测试",
      frames: () =>
        ["main", "child"].map((id) => ({
          locator: (selector) => ({ id, selector }),
        })),
      screenshot: async (input) => {
        calls++;
        options = input;
        return new Promise((r) => {
          finish = () => r(Buffer.from("jpeg"));
        });
      },
    };
  const runtime = {
    store: {
      get: (_kind, id) => (id === "task-a" ? { botId: "bot-a" } : null),
      all: () => approvals,
    },
    getBot: () => ({ permissions: { browser: "auto" } }),
  };
  installBrowserPreview(
    runtime,
    new Map([["page-a", { page, taskId: "task-a", botId: "bot-a" }]]),
  );
  return {
    runtime,
    approvals,
    get calls() {
      return calls;
    },
    get options() {
      return options;
    },
    finish: () => finish(),
  };
}
test("preview masks child frames, coalesces concurrent capture and rejects changed safety state", async () => {
  const f = fakeCapture();
  const first = f.runtime.browserPreview("page-a", "task-a");
  const second = f.runtime.browserPreview("page-a", "task-a");
  await new Promise((r) => setImmediate(r));
  assert.equal(f.calls, 1);
  assert.equal(f.options.mask.length, 2);
  assert.ok(
    f.options.mask.every((mask) =>
      mask.selector.includes("data-xiaoyi-private"),
    ),
  );
  f.approvals.push({ type: "credential", status: "filling" });
  f.finish();
  const results = await Promise.allSettled([first, second]);
  assert.ok(
    results.every(
      (r) => r.status === "rejected" && /安全输入/.test(r.reason.message),
    ),
  );
});
test("preview never returns an old capture after the page owner or executor is gone", async () => {
  const f = fakeCapture();
  await assert.rejects(
    f.runtime.browserPreview("page-a", "other-task"),
    /不属于所选任务/,
  );
  assert.equal(f.calls, 0);
  const request = f.runtime.browserPreview("page-a", "task-a");
  await new Promise((r) => setImmediate(r));
  f.runtime.closed = true;
  f.finish();
  await assert.rejects(request, /网页已关闭/);
});
