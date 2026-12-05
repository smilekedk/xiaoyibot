import { chromium } from "playwright";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/knowledge-ui-"));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "workspace"),
});
const bot = store.all("bots")[0];
const group = runtime.saveGroup({
  name: "网站 A 内容团队",
  members: [bot.id],
  leaderId: bot.id,
  siteOrigin: "https://site-a.example",
});
const old = runtime.enqueue({
  conversationId: `group:${group.id}`,
  goal: "上一期文章",
  siteOrigin: "https://site-b.example",
});
store.patch("tasks", old.id, { status: "completed", result: "已完成" });
store.put("memories", {
  id: "old-memory",
  title: "待分类旧记忆",
  scope: "global",
  content: "某篇文章的专属要求",
  version: 1,
});
const server = await serve(runtime, { port: 0 });
let browser, page;
const errors = [];
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(server.url);
  await page.getByRole("button", { name: "记忆", exact: true }).click();
  await page.getByText("待确认范围", { exact: true }).waitFor();
  await page.getByRole("button", { name: "添加记忆", exact: true }).click();
  const modal = page.getByRole("dialog");
  const scope = modal.getByLabel("可访问范围", { exact: true });
  assert.equal(await scope.inputValue(), "");
  assert.equal(
    await scope.locator('option[value="global"]').isDisabled(),
    true,
  );
  await modal.getByLabel("记忆标题", { exact: true }).fill("网站 A 发布要求");
  await scope.selectOption("site");
  await modal
    .getByLabel("网站地址", { exact: true })
    .fill("https://site-a.example/articles");
  await modal
    .getByLabel("仅在此群组使用（可选）", { exact: true })
    .selectOption(group.id);
  await modal
    .getByLabel("内容", { exact: true })
    .fill("仅网站 A 使用此审核标准");
  await page.screenshot({ path: path.join(directory, "scoped-memory.png") });
  await modal.getByRole("button", { name: "保存", exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  const saved = store
    .all("memories")
    .find((m) => m.title === "网站 A 发布要求");
  assert.equal(saved.scope, "site:https://site-a.example");
  assert.equal(saved.groupId, group.id);
  assert.equal(saved.status, "confirmed");
  await page.getByRole("button", { name: "添加记忆", exact: true }).click();
  await modal
    .getByLabel("内容类型", { exact: true })
    .selectOption("preference");
  await scope.selectOption("global");
  await modal.getByLabel("记忆标题", { exact: true }).fill("通用语言偏好");
  await modal.getByLabel("内容", { exact: true }).fill("回答优先使用中文");
  await modal.getByRole("button", { name: "保存", exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  assert.equal(
    store.all("memories").find((m) => m.title === "通用语言偏好").category,
    "preference",
  );
  await page
    .locator(".conversation-row")
    .filter({ hasText: group.name })
    .click();
  await page.locator(".task-background summary").click();
  assert.equal(
    await page.getByLabel("本任务的网站", { exact: true }).inputValue(),
    "https://site-a.example",
  );
  await page.getByLabel("沿用已完成任务", { exact: true }).selectOption(old.id);
  assert.equal(
    await page.getByLabel("本任务的网站", { exact: true }).inputValue(),
    "https://site-b.example",
  );
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .fill("基于上一期文章继续校对");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="给 Bot 发消息"]').value === "",
  );
  const continuation = store
    .all("tasks")
    .find((t) => t.goal === "基于上一期文章继续校对");
  assert.deepEqual(continuation.knowledgeContext.linkedTaskIds, [old.id]);
  assert.equal(
    continuation.knowledgeContext.siteOrigin,
    "https://site-b.example",
  );
  await page.getByLabel("发送方式", { exact: true }).selectOption("new");
  if (!(await page.locator(".task-background").getAttribute("open"))) {
    // Boolean details attributes have the empty-string value when open.
    if (!(await page.locator(".task-background").evaluate((node) => node.open)))
      await page.locator(".task-background summary").click();
  }
  assert.equal(
    await page.getByLabel("沿用已完成任务", { exact: true }).inputValue(),
    "",
  );
  await page
    .getByLabel("本任务的网站", { exact: true })
    .fill("https://site-a.example");
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .fill("独立撰写新文章");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="给 Bot 发消息"]').value === "",
  );
  const fresh = store.all("tasks").find((t) => t.goal === "独立撰写新文章");
  assert.deepEqual(fresh.knowledgeContext.linkedTaskIds, []);
  assert.deepEqual(fresh.historyMessageIds, []);
  await page.reload();
  await page
    .locator(".conversation-row")
    .filter({ hasText: group.name })
    .click();
  await page.getByLabel("发送方式", { exact: true }).selectOption("new");
  await page.locator(".task-background summary").click();
  await page.setViewportSize({ width: 650, height: 900 });
  await page.screenshot({
    path: path.join(directory, "task-background-narrow.png"),
  });
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 2,
    ),
  );
  assert.deepEqual(errors, []);
  writeFileSync(
    path.join(directory, "report.json"),
    JSON.stringify(
      {
        passed: true,
        defaultScopeIsExplicit: true,
        compoundScopeSaved: true,
        genericPreferenceShared: true,
        explicitContinuation: true,
        independentNewTask: true,
        errors,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ directory, passed: true }));
} catch (error) {
  await page
    ?.screenshot({ path: path.join(directory, "failure.png") })
    .catch(() => {});
  console.error(directory);
  throw error;
} finally {
  await browser?.close();
  await server.close();
  await runtime.close();
  store.close();
}
