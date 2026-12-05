import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { chromium } from "playwright";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { BOT_PRESETS } from "../shared/bot-presets.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/bot-welcome-ui-"));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "default"),
});
runtime.pump = () => {};
// This is a new isolated database: exercise the same empty state as deleting the last Bot.
for (const kind of ["bots", "groups", "botWorkspaces"])
  for (const item of store.all(kind)) store.delete(kind, item.id);
const server = await serve(runtime, { port: 0 });
let browser, page;
const errors = [],
  requests = [];
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  page = await browser.newPage({ viewport: { width: 2013, height: 807 } });
  page.setDefaultTimeout(12000);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => requests.push(r.url()));
  await page.goto(server.url);
  await page
    .getByRole("heading", { name: "从你的第一个 Bot 开始", exact: true })
    .waitFor();
  await page.screenshot({ path: path.join(directory, "wide.png") });
  const centered = await page
    .locator(".bot-welcome-content")
    .evaluate((node) => {
      const area = node.parentElement.getBoundingClientRect(),
        box = node.getBoundingClientRect();
      return (
        Math.abs(box.left + box.width / 2 - (area.left + area.width / 2)) < 2 &&
        box.top > 35
      );
    });
  assert.ok(centered);
  await page
    .getByRole("button", { name: "创建第一个 Bot", exact: true })
    .click();
  let dialog = page.getByRole("dialog", { name: "创建你的 Bot", exact: true });
  assert.equal(
    await dialog.getByLabel("Bot 名称", { exact: true }).inputValue(),
    "",
  );
  assert.equal(
    await dialog
      .getByRole("button", { name: "选择头像", exact: true })
      .getAttribute("aria-expanded"),
    "false",
  );
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(
    store.all("bots").length,
    0,
    "opening or cancelling does not create a Bot",
  );
  for (const [label, preset] of [
    ["写作助手", "writer-zh"],
    ["网站运营", "webmaster"],
    ["日常助理", "general"],
  ]) {
    await page.locator(".bot-welcome-role").filter({ hasText: label }).click();
    dialog = page.getByRole("dialog", { name: "创建你的 Bot", exact: true });
    assert.equal(
      await dialog.getByLabel("Bot 名称", { exact: true }).inputValue(),
      label,
    );
    assert.equal(
      await dialog.getByLabel("工作指令模板", { exact: true }).inputValue(),
      preset,
    );
    assert.equal(
      await dialog.getByLabel("工作指令", { exact: true }).inputValue(),
      BOT_PRESETS.find((p) => p.id === preset).instructions,
    );
    assert.equal(
      await dialog.getByLabel("选模方式", { exact: true }).inputValue(),
      "auto",
    );
    assert.equal(
      await dialog.getByLabel("Bot 类型", { exact: true }).inputValue(),
      "main",
    );
    if (preset === "webmaster")
      await page.screenshot({
        path: path.join(directory, "create-dialog.png"),
      });
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
  }
  // All starting points must remain usable in an ordinary desktop window and a narrow window.
  for (const [width, height, name] of [
    [1440, 900, "desktop"],
    [900, 700, "small-desktop"],
    [560, 780, "narrow"],
  ]) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: path.join(directory, `${name}.png`) });
    assert.ok(
      await page
        .locator(".main")
        .evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
    );
    for (const card of await page.locator(".bot-welcome-role").all()) {
      const box = await card.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width);
    }
  }
  await page
    .locator(".bot-welcome-role")
    .filter({ hasText: "写作助手" })
    .click();
  dialog = page.getByRole("dialog", { name: "创建你的 Bot", exact: true });
  await page.screenshot({ path: path.join(directory, "narrow-dialog.png") });
  assert.ok(
    await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
  );
  await dialog.getByRole("button", { name: "选择头像", exact: true }).click();
  await dialog.getByRole("group", { name: "头像颜色", exact: true }).waitFor();
  await dialog.getByRole("button", { name: "完成选择", exact: false }).click();
  await dialog
    .getByLabel("工作指令模板", { exact: true })
    .selectOption("translator");
  assert.equal(
    await dialog.getByLabel("角色 / 专长", { exact: true }).inputValue(),
    "翻译助理",
  );
  await dialog
    .getByRole("button", { name: "撤销套用模板", exact: true })
    .click();
  assert.equal(
    await dialog.getByLabel("工作指令模板", { exact: true }).inputValue(),
    "writer-zh",
  );
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await page
    .getByRole("button", { name: "还没接入模型？前往共享模型库", exact: true })
    .click();
  await page
    .getByRole("heading", { name: "共享模型库", exact: true })
    .waitFor();
  await page.reload();
  await page
    .getByRole("heading", { name: "从你的第一个 Bot 开始", exact: true })
    .waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page
    .locator(".bot-welcome-role")
    .filter({ hasText: "网站运营" })
    .click();
  dialog = page.getByRole("dialog", { name: "创建你的 Bot", exact: true });
  await dialog.getByRole("button", { name: "保存 Bot", exact: true }).click();
  const workspace = page.getByRole("dialog", {
    name: "设置 Bot 工作区目录",
    exact: true,
  });
  await workspace.waitFor();
  assert.equal(store.all("bots").length, 1);
  const created = store.all("bots")[0];
  assert.equal(created.role, "网站运营助理");
  assert.equal(
    created.instructions,
    BOT_PRESETS.find((p) => p.id === "webmaster").instructions,
  );
  assert.equal(created.modelRouting, "auto");
  assert.equal(created.teamManagement, "enabled");
  assert.ok(created.botWorkspaceId);
  await workspace
    .getByLabel("本地工作目录（文件夹）", { exact: true })
    .fill(path.join(directory, "website-work"));
  await workspace
    .getByRole("button", { name: "保存工作目录", exact: true })
    .click();
  await workspace.waitFor({ state: "hidden" });
  await page.reload();
  await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "设置 网站运营", exact: true });
  assert.equal(
    await dialog.getByLabel("工作指令模板", { exact: true }).inputValue(),
    "webmaster",
  );
  assert.equal(
    await dialog.getByLabel("Bot 名称", { exact: true }).inputValue(),
    "网站运营",
  );
  assert.equal(store.all("tasks").length, 0);
  assert.deepEqual(errors, []);
  assert.ok(
    requests.every(
      (url) => url.startsWith(server.url) || url.startsWith("data:"),
    ),
  );
  const result = {
    passed: true,
    checks: [
      "centered-empty-state",
      "three-functional-presets",
      "cancel-no-mutation",
      "desktop-and-narrow-layout",
      "avatar-picker",
      "preset-undo",
      "global-model-entry",
      "real-bot-creation-and-workspace",
      "reload-preserves-settings",
    ],
    directory,
    errors,
    paidModelCalls: 0,
  };
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} catch (error) {
  writeFileSync(
    path.join(directory, "errors.json"),
    JSON.stringify(errors, null, 2),
  );
  if (page)
    await page
      .screenshot({ path: path.join(directory, "failure.png") })
      .catch(() => {});
  throw error;
} finally {
  if (browser) await browser.close();
  await server.close();
  await runtime.close();
  store.close();
}
