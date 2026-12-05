import { _electron as electron } from "playwright";
import http from "node:http";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { evidenceMessages } from "../test/model-evidence.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/browser-panel-ui-"));
const visits = [],
  observations = [],
  errors = [];
let modelRequests = 0;
const fixture = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://fixture");
  if (url.pathname === "/observed") {
    observations.push(Object.fromEntries(url.searchParams));
    return res.end("ok");
  }
  if (!req.url.startsWith("/v1/")) {
    const name = url.pathname.split("/")[1];
    visits.push({ path: url.pathname, cookie: req.headers.cookie || "" });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Set-Cookie", `login=${name}; Max-Age=3600; SameSite=Lax`);
    return res.end(
      `<title>${name} 的任务网页 ${url.pathname}</title><body style="margin:0;background:${name === "A" ? "#f1e8de" : "#deedf5"};font-family:Arial"><div style="padding:48px"><small>小易 Bot · 本地测试站点</small><h1>${name} 的任务网页</h1><h2>${url.pathname}</h2><p>这是 Bot 正在使用的真实页面，在软件内实时预览。</p><p>打开与收起预览不会刷新页面，也不会执行网站操作。</p><p>当前登录：${req.headers.cookie || "首次访问"}</p><input placeholder="用户名"><input type="password" value="masked-fixture"></div><script>fetch('/observed?name=${name}&headless='+navigator.userAgent.includes('HeadlessChrome'));${url.pathname.endsWith("/first") ? `window.open('/${name}/popup');` : ""}</script>`,
    );
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw),
    messages = evidenceMessages(body.messages);
  modelRequests++;
  const calls = messages.flatMap((m) => m.tool_calls || []);
  const opens = messages.filter(
    (m) =>
      m.role === "tool" &&
      calls.some(
        (c) => c.id === m.tool_call_id && c.function.name === "browser_open",
      ),
  );
  const tool = opens.length < 2 ? "browser_open" : "ask_user";
  const args =
    opens.length < 2
      ? {
          url: `http://127.0.0.1:${fixture.address().port}/${body.model}/${opens.length ? "second" : "first"}`,
        }
      : { question: `${body.model} 网页已就绪，请说明下一步。` };
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: `browser-${modelRequests}`,
                type: "function",
                function: { name: tool, arguments: JSON.stringify(args) },
              },
            ],
          },
        },
      ],
    }),
  );
});
await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "work"),
});
for (const name of ["A", "B"])
  runtime.saveBot({
    ...(name === "A" ? { id: store.all("bots")[0].id } : {}),
    name: `浏览助手 ${name}`,
    provider: "custom",
    baseUrl: `http://127.0.0.1:${fixture.address().port}/v1`,
    model: name,
    reasoningProtocol: "none",
    permissions: { browser: "auto" },
  });
store.patch("settings", "global", {
  allowLocalNetwork: true,
  operationPolicy: "balanced",
});
await runtime.close();
store.close();
const executablePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : undefined;
let app, page;
const attach = async () => {
  app = await electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: ["."] }),
    env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
    timeout: 45000,
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(25000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByLabel("给 Bot 发消息", { exact: true }).waitFor();
};
const send = async (text) => {
  const input = page.getByLabel("给 Bot 发消息", { exact: true });
  await input.fill(text);
  await input.press("Enter");
};
const selectBot = async (name) => {
  await page
    .locator(".sidebar")
    .getByText(`浏览助手 ${name}`, { exact: true })
    .click();
};
const panel = () =>
  page.getByRole("region", { name: "Bot 浏览器", exact: true });
const waitImage = async (name) => {
  await panel()
    .getByRole("img", { name: new RegExp(`网页实时预览：${name} 的任务网页`) })
    .waitFor();
  await page.waitForFunction(() => {
    const image = document.querySelector(".browser-page-viewport img");
    return image?.complete && image.naturalWidth === 1280;
  });
};
try {
  await attach();
  await send("打开 A 的两个网页并等我补充。");
  await page
    .getByText("A 网页已就绪，请说明下一步。", { exact: true })
    .last()
    .waitFor();
  await page
    .getByRole("button", { name: "查看 Bot 浏览器", exact: true })
    .click();
  await waitImage("A");
  const picker = panel().getByLabel("选择浏览器网页", { exact: true });
  await page.waitForFunction(
    () => document.querySelectorAll(".browser-page-picker option").length === 3,
  );
  const options = await picker
    .locator("option")
    .evaluateAll((nodes) =>
      nodes.map((node) => ({ value: node.value, label: node.textContent })),
    );
  await picker.selectOption(
    options.find((option) => option.label.endsWith("/A/first")).value,
  );
  await page.waitForFunction(() =>
    document
      .querySelector(".browser-page-url")
      ?.textContent.endsWith("/A/first"),
  );
  await waitImage("A");
  await panel().getByRole("button", { name: "放大浏览器预览" }).click();
  await page.screenshot({
    path: path.join(directory, "embedded-expanded.png"),
    fullPage: true,
  });
  const baseline = visits.length;
  await new Promise((r) => setTimeout(r, 3300));
  assert.equal(
    visits.length,
    baseline,
    "preview must not issue navigation requests",
  );
  await panel().getByRole("button", { name: "缩小浏览器预览" }).click();
  await panel().getByRole("button", { name: "收起浏览器" }).click();
  assert.equal(await panel().count(), 0);
  await selectBot("B");
  await send("打开 B 的两个网页并等我补充。");
  await page
    .getByText("B 网页已就绪，请说明下一步。", { exact: true })
    .last()
    .waitFor();
  await page
    .getByRole("button", { name: "查看 Bot 浏览器", exact: true })
    .click();
  await waitImage("B");
  assert.ok(
    (
      await panel()
        .getByLabel("选择浏览器网页")
        .locator("option")
        .allTextContents()
    ).every((text) => text.includes("浏览助手 B")),
  );
  await page.screenshot({
    path: path.join(directory, "embedded-compact.png"),
    fullPage: true,
  });
  await selectBot("A");
  await waitImage("A");
  assert.ok(
    (
      await panel()
        .getByLabel("选择浏览器网页")
        .locator("option")
        .allTextContents()
    ).every((text) => text.includes("浏览助手 A")),
  );
  const beforeReload = visits.length,
    beforeModel = modelRequests;
  await page.reload();
  await page
    .getByRole("button", { name: "查看 Bot 浏览器", exact: true })
    .click();
  await waitImage("A");
  assert.equal(visits.length, beforeReload);
  assert.equal(modelRequests, beforeModel);
  await app.close();
  app = null;
  await attach();
  await page
    .getByRole("button", { name: "查看 Bot 浏览器", exact: true })
    .click();
  await panel().getByText("暂时没有打开的网页", { exact: true }).waitFor();
  assert.equal(
    visits.length,
    beforeReload,
    "restart must not replay visited pages",
  );
  assert.equal(modelRequests, beforeModel);
  assert.ok(
    observations.length >= 6 &&
      observations.every((o) => o.headless === "true"),
    JSON.stringify({ observations, visits }),
  );
  assert.equal(visits.find((v) => v.path === "/B/first").cookie, "");
  assert.match(visits.find((v) => v.path === "/A/second").cookie, /login=A/);
  assert.match(visits.find((v) => v.path === "/B/second").cookie, /login=B/);
  assert.deepEqual(errors, []);
  const report = {
    directory,
    passed: true,
    packaged: Boolean(executablePath),
    allPagesAndPopupsHeadless: true,
    embeddedLivePreview: true,
    minimizeAndExpand: true,
    taskAndConversationIsolation: true,
    previewDoesNotNavigate: true,
    refreshAndRestartNoReplay: true,
    pageCount: observations.length,
    modelRequests,
    errors,
  };
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} catch (error) {
  await page
    ?.screenshot({ path: path.join(directory, "failure.png"), fullPage: true })
    .catch(() => {});
  throw error;
} finally {
  await app?.close();
  fixture.closeAllConnections();
  await new Promise((r) => fixture.close(r));
}
