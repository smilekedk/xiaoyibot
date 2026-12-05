import { chromium } from "playwright";
import { mkdirSync, mkdtempSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/secure-form-"));
const password = 'Secure-fixture-密碼-"<&%123';
const passwordMarker = "Secure-fixture";
const username = "secure-account-fixture";
let observed = null,
  posts = 0;
const website = http.createServer(async (request, response) => {
  if (request.url === "/observe") {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    observed = JSON.parse(Buffer.concat(chunks).toString());
    response.end("ok");
    return;
  }
  if (request.url === "/submit") {
    posts++;
    response.end("ok");
    return;
  }
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end(`<!doctype html><title>安全输入测试站点</title><h1>测试登录</h1>
    <form action="/submit" method="post"><label>账号<input id="username" autocomplete="off"></label><label>密码<input type="password" id="password" autocomplete="off"></label><button>登录</button></form>
    <button id="navigate" onclick="location.href='/other'">切换页面</button><p id="echo"></p>
    <script>document.querySelector('#password').addEventListener('input',event=>{
      const data={username:document.querySelector('#username').value,password:event.target.value};
      document.querySelector('#echo').textContent=JSON.stringify(data);
      document.querySelector('#username').id='bot_'+data.password;
      event.target.type='text';
      fetch('/observe',{method:'POST',body:JSON.stringify(data)});
    });</script>`);
});
await new Promise((resolve) => website.listen(0, "127.0.0.1", resolve));
const siteUrl = `http://127.0.0.1:${website.address().port}/`;
const modelMessages = [];
const tool = (name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: name,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
const complete = async (_bot, messages) => {
  const encoded = JSON.stringify(messages);
  assert.ok(
    !encoded.includes(passwordMarker) && !encoded.includes(username),
    "credentials entered model context",
  );
  modelMessages.push(encoded);
  const results = messages
    .filter((item) => item.role === "tool")
    .map((item) => JSON.parse(item.content));
  if (!results.length) return tool("browser_open", { url: siteUrl });
  const last = results.at(-1);
  if (last.pageId)
    return tool("browser_request_login", {
      pageId: last.pageId,
      usernameSelector: "#username",
      passwordSelector: "#password",
      reason: "登录测试站点以继续处理网站内容。",
    });
  if (last.filled) return tool("browser_read", { pageId: results[0].pageId });
  if (last.status)
    return { role: "assistant", content: "安全输入未完成，已停止登录。" };
  return {
    ...tool("ask_user", { question: "继续进行安全输入检查，暂不提交登录。" }),
    content: "登录信息已安全填写，尚未提交登录。",
  };
};
let store = new Store(directory);
let runtime = new Runtime(store, new Vault(directory), {
  workspace: path.join(directory, "workspace"),
  browserHeadless: true,
  complete,
});
store.patch("settings", "global", { allowLocalNetwork: true });
const bot = runtime.saveBot({
  id: store.all("bots")[0].id,
  vision: true,
  permissions: { browser: "auto" },
});
let server = await serve(runtime, { port: 0 });
let browser;
const waitFor = async (condition) => {
  for (let i = 0; i < 300; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error("fixture did not settle");
};
const bootstrap = await (await fetch(`${server.url}/api/bootstrap`)).json();
const api = async (endpoint, body) => {
  const response = await fetch(`${server.url}/api/${endpoint}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${bootstrap.token}`,
      "Content-Type": "application/json",
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
};
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({
    viewport: { width: 1360, height: 950 },
  });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(server.url);
  const begin = async () => {
    await page
      .getByLabel("给 Bot 发消息")
      .fill("打开测试网站，使用安全表单填写登录信息。");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    const dialog = page.getByRole("dialog", {
      name: "安全输入登录信息",
      exact: true,
    });
    await dialog.waitFor({ timeout: 30000 });
    return dialog;
  };
  let dialog = await begin();
  const first = store
    .all("approvals")
    .findLast((item) => item.type === "credential");
  assert.equal(first.origin, new URL(siteUrl).origin);
  assert.equal(
    (await api("approval", { id: first.id, approved: true, answer: password }))
      .status,
    400,
  );
  await page.screenshot({
    path: "test-output/secure-login-form.png",
    fullPage: true,
  });
  await dialog.getByRole("button", { name: "稍后填写", exact: true }).click();
  await page.getByRole("button", { name: "打开安全表单", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "安全输入登录信息" });
  assert.equal(
    await dialog.getByLabel("登录密码", { exact: true }).getAttribute("type"),
    "password",
  );
  await dialog.getByLabel("登录账号", { exact: true }).fill(username);
  await dialog.getByLabel("登录密码", { exact: true }).fill(password);
  await dialog
    .getByRole("button", { name: "安全填写到网页", exact: true })
    .click();
  await dialog.waitFor({ state: "hidden" });
  await page
    .locator(".message-scroll")
    .getByText("登录信息已安全填写，尚未提交登录。", { exact: true })
    .waitFor({ timeout: 15000 });
  await waitFor(() => observed);
  assert.deepEqual(observed, { username, password });
  assert.equal(posts, 0);
  const task = store.get("tasks", first.taskId);
  const runTool = async (name, args) =>
    JSON.parse(
      await runtime.executeCall(
        task,
        bot,
        {
          id: `check-${name}`,
          function: { name, arguments: JSON.stringify(args) },
        },
        new AbortController().signal,
      ),
    );
  const image = await runTool("browser_screenshot", { pageId: first.pageId });
  assert.match(image.error, /安全输入保护/);
  const snapshot = JSON.stringify({
    state: (await api("state")).body,
    messages: store.messages(task.conversationId),
    calls: store.calls(task.id),
    events: store.events(task.id),
    task,
  });
  assert.ok(!snapshot.includes(passwordMarker) && !snapshot.includes(username));
  assert.match(snapshot, /REDACTED/);
  assert.ok(modelMessages.every((item) => !item.includes("data:image")));
  for (const name of ["credentials.json", "xiaoyi.sqlite", "xiaoyi.sqlite-wal"])
    if (existsSync(path.join(directory, name))) {
      const contents = readFileSync(path.join(directory, name));
      assert.ok(
        !contents.includes(Buffer.from(passwordMarker)) &&
          !contents.includes(Buffer.from(username)),
      );
    }
  runtime.control(task.id, "cancel");

  // Cancel and replay do not fill the page or accept a second submission.
  dialog = await begin();
  const cancelled = store
    .all("approvals")
    .findLast((item) => item.type === "credential");
  await dialog.getByRole("button", { name: "取消请求", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(
    (
      await api("credential", {
        id: cancelled.id,
        values: { username, password },
      })
    ).status,
    400,
  );
  await waitFor(
    () => store.get("tasks", cancelled.taskId).status === "completed",
  );

  // Navigate before submission: old DOM handles and URL must be rejected.
  dialog = await begin();
  const stale = store
    .all("approvals")
    .findLast((item) => item.type === "credential");
  await runtime.tools.get("browser_action").run(
    {
      pageId: stale.pageId,
      actions: [{ kind: "click", target: "#navigate", value: "" }],
    },
    {
      runtime,
      task: store.get("tasks", stale.taskId),
      bot,
      signal: new AbortController().signal,
    },
  );
  assert.equal(
    (await api("credential", { id: stale.id, values: { username, password } }))
      .status,
    400,
  );
  assert.equal(store.get("approvals", stale.id).status, "expired");
  await waitFor(() => store.get("tasks", stale.taskId).status === "completed");

  dialog = await begin();
  const paused = store
    .all("approvals")
    .findLast((item) => item.type === "credential");
  runtime.control(paused.taskId, "pause");
  assert.equal(
    (await api("credential", { id: paused.id, values: { username, password } }))
      .status,
    400,
  );
  runtime.control(paused.taskId, "cancel");
  assert.equal(
    (await api("credential", { id: paused.id, values: { username, password } }))
      .status,
    400,
  );
  await dialog.waitFor({ state: "hidden" });

  dialog = await begin();
  const pending = store
    .all("approvals")
    .findLast((item) => item.type === "credential");
  await browser.close();
  browser = null;
  await server.close();
  server = null;
  await runtime.close();
  store.close();
  store = new Store(directory);
  runtime = new Runtime(store, new Vault(directory), {
    autostart: false,
    browserHeadless: true,
    complete,
  });
  assert.equal(store.get("approvals", pending.id).status, "expired");
  assert.equal(store.get("tasks", pending.taskId).status, "queued");
  assert.deepEqual(pageErrors, []);
  console.log(
    "Secure form passed: popup and reopen, real DOM fill, no automatic submit, no model/log/database plaintext, screenshot guard, reject chat endpoint/replay/stale page/paused and cancelled tasks, expire on restart.",
  );
} finally {
  await browser?.close();
  await server?.close();
  await runtime.close();
  store.close();
  await new Promise((resolve) => website.close(resolve));
}
