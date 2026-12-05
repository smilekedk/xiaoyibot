import { chromium } from "playwright";
import { promises as fs } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { controlFixture } from "../test/control-fixture.mjs";
import { serve } from "../server/http.mjs";

const closers = [],
  f = controlFixture({ after: (fn) => closers.push(fn) });
f.store.patch("modelConnections", f.bot.modelConnectionId, {
  provider: "custom",
  baseUrl: "http://127.0.0.1:9/v1",
  defaultModel: "ui-fixture",
});
f.store.patch("bots", f.bot.id, { provider: "custom", model: "ui-fixture" });
const cache = path.join(f.store.directory, "artifact-cache");
await fs.mkdir(cache);
const orphan = path.join(cache, "f".repeat(64));
await fs.writeFile(orphan, "obsolete isolated UI fixture");
const old = new Date(Date.now() - 100 * 86400000);
await fs.utimes(orphan, old, old);
const server = await serve(f.runtime, { port: 0 });
let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({
      viewport: { width: 1480, height: 960 },
    }),
    assets = new Set(),
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    if (r.url().includes("/assets/") && r.url().endsWith(".js"))
      assets.add(r.url().split("/").at(-1));
  });
  await page.goto(server.url);
  await page.getByRole("button", { name: "设置与连接", exact: true }).waitFor();
  assert(
    ![...assets].some((n) =>
      /storage-settings|agent-model-settings|message-markdown|usage-/.test(n),
    ),
    "optional modules loaded before use",
  );
  const initialAssets = [...assets];
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  await page
    .getByRole("heading", { name: "共享模型库", exact: true })
    .waitFor();
  assert([...assets].some((n) => n.startsWith("storage-settings")));
  await page
    .getByRole("button", { name: "查看可清理内容", exact: true })
    .click();
  await page
    .getByRole("button", { name: "确认清理以上 1 项", exact: true })
    .waitFor();
  await page
    .getByRole("heading", { name: "缓存与备份", exact: true })
    .scrollIntoViewIfNeeded();
  await page.screenshot({ path: "test-output/storage-settings-0.1.54.png" });
  await page
    .getByRole("button", { name: "确认清理以上 1 项", exact: true })
    .click();
  await page.getByText(/已删除 1 个缓存或归档文件/).waitFor();
  await assert.rejects(fs.stat(orphan), { code: "ENOENT" });
  await page
    .getByRole("button", { name: "向已有 API 添加模型", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("模型 ID", { exact: true }).fill("ui-writer");
  await dialog.getByText("自动选模与思考强度", { exact: true }).click();
  await dialog.getByLabel("写作", { exact: true }).check();
  await dialog
    .getByLabel("适合处理的最高复杂度", { exact: true })
    .selectOption("3");
  await dialog.getByLabel("相对成本", { exact: true }).selectOption("1");
  await dialog
    .getByLabel("工具调用能力", { exact: true })
    .selectOption("supported");
  await dialog
    .getByRole("button", { name: "添加共享模型", exact: true })
    .click();
  await page.getByText("ui-writer", { exact: true }).waitFor();
  const profile = f.runtime.modelConnections
    .agentCatalog()
    .find((m) => m.model === "ui-writer");
  assert.deepEqual(profile.capabilities, ["writing"]);
  assert.equal(profile.maxComplexity, 3);
  assert.equal(profile.costTier, 1);
  assert.equal(profile.toolSupport, "supported");
  await page.locator(".bot-nav").filter({ hasText: f.bot.name }).click();
  await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
  await dialog.getByLabel("选模方式", { exact: true }).selectOption("auto");
  await dialog.getByRole("button", { name: "保存 Bot", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(f.store.get("bots", f.bot.id).modelRouting, "auto");
  await page.reload();
  await page.getByRole("button", { name: "设置与连接", exact: true }).waitFor();
  f.store.message(`bot:${f.bot.id}`, "assistant", "**按需加载成功**");
  f.runtime.changed();
  await page
    .getByRole("button", { name: f.bot.name, exact: false })
    .filter({ has: page.locator(".conversation-copy") })
    .click();
  await page.getByText("按需加载成功", { exact: true }).waitFor();
  assert([...assets].some((n) => n.startsWith("message-markdown")));
  assert.equal(errors.length, 0, errors.join("\n"));
  const result = {
    passed: true,
    version: "0.1.54",
    directory: f.directory,
    initialAssets,
    loadedAssets: [...assets],
    checks: [
      "deferred modules",
      "storage preview and actual fixture cleanup",
      "capability profile persisted",
      "Bot auto selection persisted",
      "Markdown on demand",
    ],
    pageErrors: errors,
  };
  await fs.writeFile(
    "test-output/performance-settings-ui-0.1.54.json",
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} finally {
  await browser?.close();
  await server.close();
  for (const close of closers.reverse()) await close();
}
