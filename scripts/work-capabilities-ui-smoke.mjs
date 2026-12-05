import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { chromium } from "playwright";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/089-capability-ui-"));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "workspace"),
  complete: async () => {
    throw Error("UI validation must never call a model");
  },
});
runtime.pump = () => {};
const seeded = store.all("bots")[0];
const bot = runtime.saveBot({
  ...seeded,
  name: "能力配置验收",
  role: "原创作者（非翻译）",
  instructions: "保留这段原有工作指令，不随能力配置修改。",
});
const server = await serve(runtime, { port: 0 });
let browser, page;
const errors = [],
  requests = [];
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => requests.push(r.url()));
  await page.goto(server.url);
  await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
  let dialog = page.getByRole("dialog", {
    name: "设置 能力配置验收",
    exact: true,
  });
  await dialog.getByRole("checkbox", { name: "原创写作", exact: true }).check();
  await dialog.getByLabel("工作语言", { exact: true }).fill("zh-Hans, en");
  await dialog.getByRole("checkbox", { name: "翻译", exact: true }).check();
  await dialog
    .getByLabel("翻译方向（每行一组）", { exact: true })
    .fill("zh-Hans → en\nen -> ja");
  await dialog
    .locator(".work-capabilities")
    .screenshot({ path: path.join(directory, "capabilities.png") });
  await dialog.getByRole("button", { name: "保存 Bot", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(store.get("bots", bot.id).workCapabilities, {
    kinds: ["writing", "translation"],
    languages: ["zh-Hans", "en-Latn"],
    translationPairs: [
      { from: "zh-Hans", to: "en-Latn" },
      { from: "en-Latn", to: "ja-Jpan" },
    ],
  });
  assert.equal(store.get("bots", bot.id).instructions, bot.instructions);
  await page.reload();
  await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "设置 能力配置验收", exact: true });
  assert.equal(
    await dialog
      .getByRole("checkbox", { name: "翻译", exact: true })
      .isChecked(),
    true,
  );
  assert.equal(
    await dialog
      .getByLabel("翻译方向（每行一组）", { exact: true })
      .inputValue(),
    "zh-Hans → en-Latn\nen-Latn → ja-Jpan",
  );
  await page.setViewportSize({ width: 560, height: 780 });
  const within = await dialog
    .locator(".work-capabilities")
    .evaluate((n) => n.scrollWidth <= n.clientWidth + 1);
  assert.ok(
    within,
    "capability configuration must not overflow at a narrow width",
  );
  await dialog
    .locator(".work-capabilities")
    .screenshot({ path: path.join(directory, "narrow.png") });
  assert.deepEqual(errors, []);
  assert.equal(store.all("tasks").length, 0);
  assert.ok(
    requests.every(
      (url) => url.startsWith(server.url) || url.startsWith("data:"),
    ),
  );
  const result = {
    passed: true,
    directory,
    modelCalls: 0,
    checks: [
      "save-normalized-capabilities",
      "preserve-persona",
      "reload",
      "narrow-layout",
    ],
    errors,
  };
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} catch (error) {
  if (page) {
    console.error(
      JSON.stringify(
        await page.locator(".work-capabilities label").allTextContents(),
      ),
    );
    await page
      .screenshot({ path: path.join(directory, "failure.png"), fullPage: true })
      .catch(() => {});
  }
  throw error;
} finally {
  if (browser) await browser.close();
  await server.close();
  await runtime.close();
  store.close();
}
