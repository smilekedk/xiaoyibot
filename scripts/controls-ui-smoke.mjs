import { chromium } from "playwright";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/controls-ui-"));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(
  store,
  new Vault(store.directory, { masterKey: "49".repeat(32) }),
  {
    workspace: path.join(directory, "work"),
    complete: async (bot, messages, tools, key, signal, onUsage) => {
      onUsage({ prompt_tokens: 123, completion_tokens: 45 });
      return {
        role: "assistant",
        content: `${bot.name} 已完成测试回复。`,
        reasoning_content: "",
      };
    },
  },
);
const owner = runtime.saveBot({
  id: store.all("bots")[0].id,
  name: "主助手",
  provider: "deepseek",
  model: "deepseek-flash",
  baseUrl: "http://127.0.0.1:9/v1",
});
const other = runtime.saveBot({ name: "独立助手" });
const group = runtime.saveGroup({
  name: "界面验证组",
  members: [owner.id, other.id],
  leaderId: owner.id,
});
const skill = runtime.knowledge.saveUser("skills", {
  name: "通用写作流程",
  scope: "global",
  category: "procedure",
  skillKind: "general",
  generalReviewed: true,
  content: "核对来源，编辑草稿并检查结果。",
});
for (let i = 0; i < 351; i++)
  store.message(`bot:${owner.id}`, "user", `HISTORY-${i}`);
store.message(`bot:${other.id}`, "user", "INDEPENDENT-CONTEXT");
const mcp = http.createServer(async (req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405);
    return res.end();
  }
  let raw = "";
  for await (const c of req) raw += c;
  const msg = JSON.parse(raw);
  if (msg.id === undefined) {
    res.writeHead(204);
    return res.end();
  }
  const result =
    msg.method === "initialize"
      ? {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "ui-fixture", version: "1" },
        }
      : {
          tools: [
            {
              name: "echo",
              description: "UI 测试工具",
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
              },
            },
          ],
        };
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
});
await new Promise((r) => mcp.listen(0, "127.0.0.1", r));
const app = await serve(runtime, { port: 0 });
let browser;
const errors = [],
  report = {};
try {
  try {
    browser = await chromium.launch({ channel: "msedge", headless: true });
  } catch {
    browser = await chromium.launch({ channel: "chrome", headless: true });
  }
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
  });
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(15000);
  await page.goto(app.url);
  await page.getByLabel("给 Bot 发消息", { exact: true }).waitFor();
  const input = page.getByLabel("给 Bot 发消息", { exact: true });
  assert.ok((await page.locator(".composer").boundingBox()).height <= 60);
  await input.fill("多行内容\n".repeat(12));
  assert.ok((await input.boundingBox()).height <= 176);
  await input.fill("");
  await page
    .locator(".composer")
    .screenshot({ path: path.join(directory, "compact-composer.png") });
  report.compact = true;
  await page.getByLabel("任务背景", { exact: true }).click();
  await page
    .getByLabel("本任务的网站", { exact: true })
    .fill("https://example.com");
  await page.keyboard.press("Escape");
  assert.equal(
    await page.locator(".task-background").getAttribute("open"),
    null,
  );
  await page.locator(".message-scroll").evaluate((n) => (n.scrollTop = 0));
  await page.getByRole("button", { name: "加载更早消息", exact: true }).click();
  await page
    .getByText("HISTORY-100", { exact: true })
    .waitFor({ state: "attached" });
  await page.locator(".message-scroll").evaluate((n) => (n.scrollTop = 0));
  await page.getByRole("button", { name: "加载更早消息", exact: true }).click();
  await page
    .getByText("HISTORY-0", { exact: true })
    .waitFor({ state: "attached" });
  await page.locator(".message-scroll").evaluate((n) => (n.scrollTop = 20));
  store.message(`bot:${owner.id}`, "assistant", "LATEST-PAGINATION-CHECK");
  runtime.changed();
  await page
    .getByText("LATEST-PAGINATION-CHECK", { exact: true })
    .waitFor({ state: "attached" });
  assert.ok(
    (await page.locator(".message-scroll").evaluate((n) => n.scrollTop)) < 500,
  );
  report.historyPages = 351;
  await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
  let dialog = page.getByRole("dialog");
  await dialog.getByLabel("思考强度", { exact: true }).selectOption("max");
  await dialog
    .getByLabel("访问范围", { exact: true })
    .selectOption("workspace");
  await dialog.getByLabel("通用写作流程", { exact: true }).uncheck();
  await dialog.getByRole("button", { name: "保存 Bot", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(runtime.getBot(owner.id).reasoningEffort, "max");
  assert.ok(runtime.getBot(owner.id).disabledSkillIds.includes(skill.id));
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  await page
    .getByRole("button", { name: "添加 MCP 服务", exact: true })
    .click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("MCP 服务名称", { exact: true }).fill("本机 MCP");
  await dialog
    .getByLabel("MCP 地址", { exact: true })
    .fill(`http://127.0.0.1:${mcp.address().port}/mcp`);
  await dialog
    .getByRole("button", { name: "保存 MCP 服务", exact: true })
    .click();
  await dialog.waitFor({ state: "hidden" });
  await page
    .getByRole("button", { name: "授权连接并读取工具", exact: true })
    .click();
  await page.getByText(/已连接，发现 1 个工具/).waitFor();
  const service = store.all("mcpServers")[0];
  assert.equal(service.tools.length, 1);
  await page
    .getByRole("button", { name: /主助手/, exact: false })
    .filter({ has: page.locator(".conversation-copy") })
    .click();
  await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel(/本机 MCP/).check();
  await dialog.getByRole("button", { name: "保存 Bot", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.ok(runtime.getBot(owner.id).mcpServerIds.includes(service.id));
  report.modelAndCapabilities = true;
  await page.getByRole("button", { name: "自动化", exact: true }).click();
  await page.getByRole("button", { name: "创建自动任务", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("任务名称", { exact: true }).fill("每周工作计划");
  await dialog.getByLabel("任务目标", { exact: true }).fill("整理本周结果");
  await dialog.getByLabel("执行频率", { exact: true }).selectOption("weekly");
  await dialog.getByLabel("周日", { exact: true }).check();
  await dialog
    .getByRole("button", { name: "保存自动任务", exact: true })
    .click();
  await dialog.waitFor({ state: "hidden" });
  assert.ok(store.all("schedules")[0].weekdays.includes(0));
  await page.getByRole("button", { name: "创建自动任务", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("任务名称", { exact: true }).fill("一次工作计划");
  await dialog.getByLabel("任务目标", { exact: true }).fill("检查一次");
  await dialog.getByLabel("执行频率", { exact: true }).selectOption("once");
  await dialog
    .getByRole("button", { name: "保存自动任务", exact: true })
    .click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(
    store.all("schedules").filter((s) => s.kind === "once").length,
    1,
  );
  report.schedules = true;
  await page
    .locator(".conversation-row")
    .filter({ hasText: "界面验证组" })
    .click();
  await page
    .locator(".chat-header")
    .getByRole("button", { name: "群组设置", exact: true })
    .click();
  dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("群组统一权限", { exact: true })
    .selectOption("read_only");
  await dialog.getByRole("button", { name: "保存群组", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(store.get("groups", group.id).accessMode, "read_only");
  await page.getByLabel("接收者与发送方式", { exact: true }).click();
  await page.getByLabel("选择群组接收者").selectOption(owner.id);
  await input.click();
  await input.fill("界面测试回复");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page
    .locator(".message-scroll")
    .getByText("主助手 已完成测试回复。", { exact: true })
    .waitFor();
  await page.getByRole("button", { name: "模型用量", exact: true }).click();
  await page.getByRole("heading", { name: "模型用量", exact: true }).waitFor();
  await page.getByText("123", { exact: true }).first().waitFor();
  assert.equal(runtime.usage.summary().total.requests, 1);
  await page.screenshot({ path: path.join(directory, "usage.png") });
  report.usage = true;
  await page.reload();
  await page.getByLabel("给 Bot 发消息", { exact: true }).waitFor();
  await page.getByTitle("主助手", { exact: true }).click();
  await page
    .getByRole("button", { name: "加载更早消息", exact: true })
    .waitFor();
  let releaseHistory, startedHistory, finishedHistory;
  const heldHistory = new Promise((r) => (releaseHistory = r));
  const historyStarted = new Promise((r) => (startedHistory = r));
  const historyFinished = new Promise((r) => (finishedHistory = r));
  const historyRoute = /\/messages\?/;
  await page.route(historyRoute, async (route) => {
    if (new URL(route.request().url()).searchParams.has("before")) {
      startedHistory();
      await heldHistory;
      const response = await route.fetch();
      await route.fulfill({ response });
      finishedHistory();
    } else await route.continue();
  });
  await page.locator(".message-scroll").evaluate((n) => (n.scrollTop = 0));
  await page.getByRole("button", { name: "加载更早消息", exact: true }).click();
  try {
    await Promise.race([
      historyStarted,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("历史分页请求未到达")), 10000),
      ),
    ]);
    await page.getByTitle("独立助手", { exact: true }).click();
    await page
      .locator(".message-scroll")
      .getByText("INDEPENDENT-CONTEXT", { exact: true })
      .waitFor();
  } finally {
    releaseHistory();
  }
  await Promise.race([
    historyFinished,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("历史分页响应未完成")), 10000),
    ),
  ]);
  await page.unroute(historyRoute);
  await page.waitForTimeout(100);
  report.lateHistoryIsolation = true;
  await page
    .locator(".message-scroll")
    .getByText("INDEPENDENT-CONTEXT", { exact: true })
    .waitFor();
  assert.equal(
    await page
      .locator(".message-scroll")
      .getByText("HISTORY-0", { exact: true })
      .count(),
    0,
  );
  await page.setViewportSize({ width: 650, height: 900 });
  await input.fill("");
  await page.screenshot({ path: path.join(directory, "compact-narrow.png") });
  assert.ok((await page.locator(".composer").boundingBox()).height <= 60);
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    ),
    false,
  );
  report.narrow = true;
  assert.deepEqual(errors, []);
  report.errors = errors;
  writeFileSync(
    path.join(directory, "report.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify({ directory, ...report }));
} catch (error) {
  console.error(error);
  await browser
    ?.contexts()[0]
    ?.pages()[0]
    ?.screenshot({ path: path.join(directory, "failure.png"), fullPage: true });
  throw error;
} finally {
  await browser?.close();
  await app.close();
  await runtime.close();
  store.close();
  mcp.closeAllConnections();
  await new Promise((r) => mcp.close(r));
}
