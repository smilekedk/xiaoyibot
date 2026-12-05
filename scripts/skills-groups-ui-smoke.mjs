import { chromium, _electron as electron } from "playwright";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/skills-groups-ui-"));
const executablePath = process.argv[2] ? path.resolve(process.argv[2]) : null;
let store, runtime, server, browser, app, page;
const openRuntime = () => {
  store = new Store(path.join(directory, "data"));
  runtime = new Runtime(store, new Vault(store.directory), {
    autostart: false,
    workspace: path.join(directory, "workspace"),
  });
};
openRuntime();
const bot = store.all("bots")[0];
const group = runtime.saveGroup({
  name: "群组图标验证",
  members: [bot.id],
  leaderId: bot.id,
  siteOrigin: "https://a.example",
  description: "保留群组要求",
});
const { iconId, ...legacyGroup } = group;
store.put("groups", legacyGroup);
const task = runtime.enqueue({
  botId: bot.id,
  conversationId: `group:${group.id}`,
  goal: "原任务的专属流程",
});
store.patch("tasks", task.id, { status: "completed" });
const scoped = runtime.knowledge.saveUser("skills", {
  name: "网站专属发布流程",
  description: "保留原网站的要求",
  content: "按网站具体栏目发布",
  category: "procedure",
  skillKind: "scoped",
  scope: `task:${task.id}`,
  requirements: "仅甲网站使用",
  parameters: "网址：https://a.example",
});
store.put("skills", {
  id: "legacy-skill",
  name: "旧版技能",
  content: "需要确认适用范围",
  category: "procedure",
  scope: "global",
  scopeVersion: 1,
  status: "confirmed",
});
const errors = [];
const launch = async () => {
  if (executablePath) {
    await runtime?.close();
    store?.close();
    runtime = null;
    store = null;
    app = await electron.launch({
      executablePath,
      args: [],
      env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
      timeout: 45000,
    });
    page = await app.firstWindow();
  } else {
    server = await serve(runtime, { port: 0 });
    browser ||= await chromium.launch({ channel: "msedge", headless: true });
    page ||= await browser.newPage();
    await page.goto(server.url);
  }
  await page.setViewportSize({ width: 1360, height: 1000 });
  page.on("pageerror", (error) => errors.push(error.message));
  await page
    .getByRole("button", { name: "技能库", exact: true })
    .waitFor({ timeout: 45000 });
};
const state = () =>
  page.evaluate(async () => {
    const { token } = await (await fetch("/api/bootstrap")).json();
    return (
      await fetch("/api/state", {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
  });
const skillCard = (name) =>
  page
    .locator(".knowledge-card")
    .filter({ has: page.getByRole("heading", { name, exact: true }) });
const openSkill = async (name) => {
  await page.getByRole("button", { name: "技能库", exact: true }).click();
  await skillCard(name)
    .getByRole("button", { name: "编辑", exact: true })
    .click();
  return page.getByRole("dialog");
};
try {
  await launch();
  await page.getByRole("button", { name: "技能库", exact: true }).click();
  await skillCard("旧版技能")
    .getByText("待确认范围", { exact: true })
    .waitFor();
  let modal = await openSkill(scoped.name);
  assert.equal(
    await modal
      .getByLabel("技能类型", { exact: true })
      .locator('option[value="general"]')
      .isDisabled(),
    true,
  );
  await modal
    .getByRole("button", { name: "提炼为通用流程", exact: true })
    .click();
  assert.equal(
    await modal.getByLabel("操作说明", { exact: false }).inputValue(),
    "",
  );
  await modal.getByLabel("技能名称", { exact: true }).fill("通用发布检查");
  await modal
    .getByLabel("操作说明", { exact: false })
    .fill("发布到 https://a.example 的固定栏目");
  await modal.getByRole("checkbox", { name: /我已确认这是通用方法/ }).check();
  await modal.getByRole("button", { name: "保存", exact: true }).click();
  await modal.locator(".form-error").filter({ hasText: "固定网址" }).waitFor();
  await modal
    .getByLabel("操作说明", { exact: false })
    .fill("读取当前任务的资料与参数；检查授权；执行后核对结果。");
  await modal
    .getByLabel("流程参数说明（不填实际值）", { exact: true })
    .fill("{{site_origin}}：当前任务网站；{{output_path}}：本任务输出路径");
  assert.equal(
    await modal
      .getByRole("checkbox", { name: /我已确认这是通用方法/ })
      .isChecked(),
    false,
  );
  await modal.getByRole("checkbox", { name: /我已确认这是通用方法/ }).check();
  await page.screenshot({
    path: path.join(directory, "general-skill-review.png"),
  });
  await modal.getByRole("button", { name: "保存", exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  let saved = await state();
  const general = saved.skills.find((item) => item.name === "通用发布检查");
  assert.ok(general.generalReviewHash);
  assert.notEqual(general.id, scoped.id);
  assert.equal(
    saved.skills.find((item) => item.id === scoped.id).scope,
    scoped.scope,
  );
  await page.getByRole("button", { name: "添加技能", exact: true }).click();
  modal = page.getByRole("dialog");
  assert.equal(
    await modal.getByLabel("技能类型", { exact: true }).inputValue(),
    "scoped",
  );
  await modal.getByLabel("技能名称", { exact: true }).fill("本群专属发布");
  await modal
    .getByLabel("可访问范围", { exact: true })
    .selectOption(`group:${group.id}`);
  await modal
    .getByLabel("仅用于此网站（可选）", { exact: true })
    .fill("https://a.example");
  await modal
    .getByLabel("复用通用流程（可选）", { exact: true })
    .selectOption(general.id);
  await modal
    .getByLabel("实际参数（仅当前范围）", { exact: true })
    .fill("site_origin: https://a.example");
  await modal
    .getByLabel("专属要求（仅当前范围）", { exact: true })
    .fill("仅本群执行固定栏目要求");
  await page.screenshot({
    path: path.join(directory, "scoped-skill-reuse.png"),
  });
  await modal.getByRole("button", { name: "保存", exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  saved = await state();
  const variant = saved.skills.find((item) => item.name === "本群专属发布");
  assert.equal(variant.baseSkill.id, general.id);
  assert.equal(variant.baseSkill.version, 1);
  assert.equal(variant.siteOrigin, "https://a.example");
  assert.equal(
    saved.skills.find((item) => item.id === general.id).requirements,
    "",
  );
  modal = await openSkill(general.name);
  await modal
    .getByLabel("操作说明", { exact: false })
    .fill("新版通用步骤：先检查当前授权，再核对结果。");
  await modal.getByRole("checkbox", { name: /我已确认这是通用方法/ }).check();
  await modal.getByRole("button", { name: "保存", exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  assert.equal(
    (await state()).skills.find((item) => item.id === variant.id).baseSkill
      .version,
    1,
  );
  modal = await openSkill(general.name);
  await modal.getByText("查看历史版本", { exact: true }).click();
  await modal
    .getByRole("button", { name: "恢复此版本", exact: true })
    .first()
    .click();
  await page.getByRole("button", { name: "技能库", exact: true }).waitFor();
  await page.getByRole("button", { name: "技能库", exact: true }).click();
  await skillCard(general.name)
    .getByText(/待确认范围/)
    .waitFor();
  assert.equal(
    (await state()).skills.find((item) => item.id === general.id).status,
    "needs_review",
  );
  modal = await openSkill(general.name);
  await modal.getByRole("checkbox", { name: /我已确认这是通用方法/ }).check();
  await modal.getByRole("button", { name: "保存", exact: true }).click();
  await modal.waitFor({ state: "hidden" });

  const groupRow = () =>
    page.locator(".conversation-row").filter({ hasText: group.name });
  await groupRow().click();
  assert.equal(
    await groupRow()
      .locator("[data-group-icon]")
      .getAttribute("data-group-icon"),
    "team",
  );
  await page
    .locator(".chat-header")
    .getByRole("button", { name: "群组设置", exact: true })
    .click();
  modal = page.getByRole("dialog");
  assert.equal(
    await modal
      .getByRole("group", { name: "选择群组图标" })
      .getByRole("button")
      .count(),
    6,
  );
  await modal
    .getByRole("button", { name: "视觉创作群组图标", exact: true })
    .click();
  await modal.locator(".group-icon-options img").first().waitFor();
  await page.waitForFunction(() =>
    [...document.querySelectorAll(".group-icon-options img")].every(
      (img) => img.complete && img.naturalWidth > 0,
    ),
  );
  await modal
    .locator(".group-icon-editor")
    .screenshot({ path: path.join(directory, "group-icon-picker.png") });
  await page.setViewportSize({ width: 650, height: 900 });
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 2,
    ),
  );
  await page.screenshot({
    path: path.join(directory, "group-settings-narrow.png"),
  });
  await modal.getByRole("button", { name: "保存群组", exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  assert.equal(
    await groupRow()
      .locator("[data-group-icon]")
      .getAttribute("data-group-icon"),
    "creative",
  );
  assert.equal(
    await page
      .locator(".chat-header [data-group-icon]")
      .getAttribute("data-group-icon"),
    "creative",
  );
  saved = await state();
  assert.equal(
    saved.groups.find((item) => item.id === group.id).siteOrigin,
    group.siteOrigin,
  );
  assert.equal(
    saved.bots.find((item) => item.id === bot.id).avatarStyle,
    bot.avatarStyle,
  );
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("button", { name: "创建群组", exact: true }).click();
  modal = page.getByRole("dialog");
  await modal.getByLabel("群组名称", { exact: true }).fill("新研究团队");
  await modal
    .getByRole("button", { name: "研究核对群组图标", exact: true })
    .click();
  await modal.locator(".member-picker button").first().click();
  await modal.getByRole("button", { name: "保存群组", exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  assert.equal(
    (await state()).groups.find((item) => item.name === "新研究团队").iconId,
    "research",
  );
  await page.reload();
  await groupRow().click();
  assert.equal(
    await page
      .locator(".chat-header [data-group-icon]")
      .getAttribute("data-group-icon"),
    "creative",
  );
  if (app) {
    await app.close();
    app = null;
  } else {
    await server.close();
    server = null;
    await runtime.close();
    store.close();
    openRuntime();
  }
  await launch();
  await groupRow().click();
  await page.screenshot({
    path: path.join(directory, "group-icons-after-restart.png"),
  });
  saved = await state();
  assert.equal(
    saved.groups.find((item) => item.id === group.id).iconId,
    "creative",
  );
  assert.equal(
    saved.skills.find((item) => item.id === general.id).status,
    "confirmed",
  );
  assert.equal(
    saved.skills.find((item) => item.id === variant.id).baseSkill.version,
    1,
  );
  assert.equal(
    saved.skills.find((item) => item.id === scoped.id).scope,
    scoped.scope,
  );
  assert.deepEqual(errors, []);
  const report = {
    directory,
    packaged: Boolean(executablePath),
    passed: true,
    generalExtraction: true,
    fixedSiteRejected: true,
    scopedParametersAndRequirements: true,
    baseVersionPinned: true,
    restoredGeneralRequiresReview: true,
    sixGroupIcons: true,
    existingGroupChanged: true,
    newGroupIcon: true,
    botAvatarUnchanged: true,
    refreshAndRestart: true,
    narrowViewport: true,
    errors,
  };
  writeFileSync(
    path.join(directory, "report.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} catch (error) {
  await page
    ?.screenshot({ path: path.join(directory, "failure.png") })
    .catch(() => {});
  console.error(directory);
  throw error;
} finally {
  await app?.close();
  await browser?.close();
  await server?.close();
  await runtime?.close();
  store?.close();
}
