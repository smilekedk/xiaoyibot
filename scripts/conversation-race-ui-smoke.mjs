import { chromium } from "playwright";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/conversation-race-"));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(
  store,
  new Vault(store.directory, { masterKey: "64".repeat(32) }),
  {
    autostart: false,
    workspace: path.join(directory, "work"),
  },
);
const owner = runtime.saveBot({
  id: store.all("bots")[0].id,
  name: "发送助手",
});
const other = runtime.saveBot({ name: "新会话助手" });
const app = await serve(runtime, { port: 0 });
let browser, release;
try {
  try {
    browser = await chromium.launch({ channel: "msedge", headless: true });
  } catch {
    browser = await chromium.launch({ channel: "chrome", headless: true });
  }
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);
  await page.goto(app.url);
  const input = page.getByLabel("给 Bot 发消息", { exact: true });
  await input.waitFor();
  const held = new Promise((r) => {
    release = r;
  });
  let intercepted;
  const pending = new Promise((r) => {
    intercepted = r;
  });
  await page.route(/\/chat$/, async (route) => {
    intercepted();
    await held;
    await route.continue();
  });
  await input.fill("A 会话请求");
  await input.press("Enter");
  await Promise.race([
    pending,
    page.waitForTimeout(10000).then(() => {
      throw new Error("Chat request not intercepted");
    }),
  ]);
  await page.getByTitle("新会话助手", { exact: true }).click();
  await page.getByLabel("任务背景", { exact: true }).click();
  const website = page.getByLabel("本任务的网站", { exact: true });
  await website.fill("https://site-b.example");
  await input.fill("B 会话草稿");
  const response = page.waitForResponse(
    (response) =>
      response.url().endsWith("/chat") &&
      response.request().method() === "POST",
  );
  release();
  await response;
  await page.waitForFunction(
    () => !document.querySelector(".send-button .spin"),
  );
  // Wait for the post-send reload and React state update to finish, not just HTTP.
  await page.waitForTimeout(300);
  assert.equal(
    await website.inputValue(),
    "https://site-b.example",
    "A's late response must not clear B's website background",
  );
  assert.equal(await input.inputValue(), "B 会话草稿");
  assert.equal(
    store.all("tasks").filter((task) => task.botId === owner.id).length,
    1,
  );
  assert.equal(
    store.all("tasks").filter((task) => task.botId === other.id).length,
    0,
  );
  assert.deepEqual(errors, []);
  console.log(
    "Conversation race passed: delayed send preserves the newly selected conversation's website and draft.",
  );
} finally {
  release?.();
  await browser?.close();
  await app.close();
  await runtime.close();
  store.close();
}
