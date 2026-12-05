import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { chromium, _electron as electron } from "playwright";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/bot-library-ui-"));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "work"),
});
const bot = runtime.saveBot({ id: store.all("bots")[0].id, name: "档案助手" });
const empty = runtime.saveBot({ name: "新建助手" });
const group = runtime.saveGroup({
  name: "网站管理测试团队",
  members: [bot.id, empty.id],
  leaderId: bot.id,
});
const privateTask = runtime.enqueue({
  botId: bot.id,
  goal: "单聊后台资料",
  siteOrigin: "https://site.example",
});
runtime.contexts.archive(privateTask.id, {
  role: "user",
  content: "后台入口 https://site.example/studio-exact/",
});
runtime.contexts.archive(privateTask.id, {
  role: "assistant",
  content: "已保存三语草稿，尚未发布。",
});
store.patch("tasks", privateTask.id, { status: "completed" });
runtime.knowledge.saveBot(
  "memories",
  {
    title: "网站后台资料",
    content: "后台 https://site.example/studio-exact/；登录通过安全表单完成。",
    scope: "bot",
    source: "用户单聊",
  },
  privateTask,
  bot,
);
for (let i = 0; i < 8; i++) {
  const task = runtime.enqueue({
    botId: bot.id,
    conversationId: `group:${group.id}`,
    goal: `群内已交付 ${i}`,
  });
  store.patch("tasks", task.id, {
    status: "completed",
    result: `检查报告 ${i}`,
  });
}
const active = runtime.enqueue({
  botId: bot.id,
  conversationId: `group:${group.id}`,
  goal: "检查网站并给我报告",
});
// Keep the fixture inert in both browser and packaged app; pause must survive a follow-up.
runtime.control(active.id, "pause");
let server, browser, app, page;
const errors = [];
const binary = process.argv[2] ? path.resolve(process.argv[2]) : null;
try {
  if (binary) {
    await runtime.close();
    store.close();
    app = await electron.launch({
      executablePath: binary,
      env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
      timeout: 45000,
    });
    page = await app.firstWindow();
  } else {
    server = await serve(runtime, { port: 0 });
    browser = await chromium.launch({ channel: "msedge", headless: true });
    page = await browser.newPage();
    await page.goto(server.url);
  }
  page.setDefaultTimeout(15000);
  await page.setViewportSize({ width: 1360, height: 1000 });
  page.on("pageerror", (e) => errors.push(e.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  await button("记忆").click();
  const panel = page.getByRole("region", { name: "Bot 个人档案" });
  await panel.getByText(/档案已建立/).waitFor();
  await panel.getByLabel("搜索个人档案").fill("studio-exact");
  await panel.getByRole("button", { name: "搜索", exact: true }).click();
  await panel
    .locator("article")
    .filter({ hasText: "单聊后台资料" })
    .getByRole("button", { name: "查看原文" })
    .click();
  await panel.locator("pre").filter({ hasText: "尚未发布" }).waitFor();
  await page.screenshot({ path: path.join(directory, "personal-archive.png") });
  await panel.getByRole("button", { name: "返回记录列表" }).click();
  await panel.getByLabel("选择档案 Bot").selectOption(empty.id);
  await panel.getByText(/档案已准备好/).waitFor();
  assert.equal(await panel.locator("article").count(), 0);
  await panel.getByLabel("选择档案 Bot").selectOption(bot.id);
  await panel
    .locator("article")
    .filter({ hasText: "检查网站并给我报告" })
    .waitFor();
  await panel.getByRole("button", { name: "加载更多档案" }).click();
  await panel.getByText("单聊后台资料", { exact: true }).waitFor();
  // A personal note can be edited without forcing it into a shared scope.
  const card = page
    .locator(".knowledge-card")
    .filter({ hasText: "网站后台资料" });
  await card.getByRole("button", { name: "编辑", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page
    .locator(".conversation-row")
    .filter({ hasText: group.name })
    .click();
  await page.getByLabel("接收者与发送方式", { exact: true }).click();
  assert.equal(
    await page.getByLabel("发送方式", { exact: true }).inputValue(),
    "steer",
  );
  await page.getByLabel("接收者与发送方式", { exact: true }).click();
  const posted = page.waitForResponse(
    (r) => r.url().endsWith("/chat") && r.request().method() === "POST",
  );
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .fill("诊断完成后给我详细报告");
  await button("发送消息").click();
  const response = await posted;
  assert.equal(response.status(), 200);
  const task = await response.json();
  assert.equal(task.id, active.id);
  assert.equal(task.status, "paused");
  await page.reload();
  await button("记忆").click();
  await panel.getByText(/档案已建立/).waitFor();
  await page.setViewportSize({ width: 700, height: 850 });
  await page.screenshot({
    path: path.join(directory, "personal-archive-narrow.png"),
  });
  assert.deepEqual(errors, []);
  const result = {
    passed: true,
    personalArchive: true,
    emptyLibrary: true,
    searchAndPagination: true,
    personalNoteEdit: true,
    groupDefaultContinuation: true,
    preservesManualPause: true,
    refresh: true,
    errors,
    directory,
  };
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} finally {
  if (app) await app.close();
  if (browser) await browser.close();
  if (server) await server.close();
  if (!binary) {
    await runtime.close();
    store.close();
  }
}
