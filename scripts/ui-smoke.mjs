import { connectSharedModel } from "./model-library-ui.mjs";
import { chromium } from "playwright";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { BOT_PRESETS } from "../shared/bot-presets.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/ui-"));
const realFetch = globalThis.fetch;
const modelInputs = [];
globalThis.fetch = async (url, options) => {
  if (String(url) === "https://api.deepseek.com/v1/tools/search") {
    assert.equal(
      options.headers.Authorization,
      "Bearer fixture-web-not-a-real-key",
    );
    return new Response(
      JSON.stringify({
        results: [
          {
            title: "搜索测试资料",
            url: "https://source.example/article",
            summary: "独立搜索服务的模拟响应",
          },
        ],
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  }
  return realFetch(url, options);
};
const modelServer = http.createServer(async (request, response) => {
  const chunks = [];
  for await (const c of request) chunks.push(c);
  const input = JSON.parse(Buffer.concat(chunks).toString());
  modelInputs.push(input);
  let message;
  if (input.messages.at(-1).content?.includes?.("连接测试"))
    message = { role: "assistant", content: "连接成功" };
  else if (input.messages.some((m) => m.role === "tool"))
    message = {
      role: "assistant",
      content:
        "已生成本地验证报告，文件位于 **reports/verification.md**。\n\n文件已写入并记录在成果区。",
    };
  else
    message = {
      role: "assistant",
      content: "我会在工作目录生成这份报告，并将结果交付给你。",
      tool_calls: [
        {
          id: "fixture-write",
          type: "function",
          function: {
            name: "file_write",
            arguments: JSON.stringify({
              path: "reports/verification.md",
              content:
                "# 本地验证报告\n\n此文件由浏览器端到端测试通过真实工具生成。",
              expectedHash: "",
            }),
          },
        },
      ],
    };
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(
    JSON.stringify({
      choices: [{ message }],
      usage: { prompt_tokens: 120, completion_tokens: 45 },
    }),
  );
});
await new Promise((r) => modelServer.listen(0, "127.0.0.1", r));
const store = new Store(directory);
const runtime = new Runtime(store, new Vault(directory));
// Exercise the editor with a pre-avatar Bot, including its original palette.
const legacyBot = { ...store.all("bots")[0], color: "#5e75a3" };
delete legacyBot.avatarStyle;
store.put("bots", legacyBot);
const server = await serve(runtime, { port: 0 });
let browser;
try {
  try {
    browser = await chromium.launch({ channel: "msedge", headless: true });
  } catch {
    try {
      browser = await chromium.launch({ channel: "chrome", headless: true });
    } catch {
      browser = await chromium.launch({ headless: true });
    }
  }
  const page = await browser.newPage({
    viewport: { width: 1480, height: 960 },
    deviceScaleFactor: 1,
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(server.url);
  await page
    .getByRole("heading", { name: "让 Bot 在这里开始工作", exact: true })
    .waitFor();
  const selectedWorkspace = path.join(directory, "中文工作区域");
  await page
    .getByLabel("未归属 Bot 的默认工作目录", { exact: true })
    .fill(selectedWorkspace);
  await page.screenshot({
    path: "test-output/workspace-onboarding.png",
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "保存并进入工作台", exact: true })
    .click();
  await page.getByText("把目标交给小易").waitFor();
  assert.equal(runtime.workspace, selectedWorkspace);
  await page.reload();
  await page.getByText("把目标交给小易").waitFor();
  assert.equal(
    await page
      .getByRole("heading", { name: "让 Bot 在这里开始工作", exact: true })
      .count(),
    0,
  );
  await page.screenshot({ path: "test-output/first-run.png", fullPage: true });
  await connectSharedModel(page, {
    name: "测试共享连接",
    baseUrl: `http://127.0.0.1:${modelServer.address().port}/v1`,
    model: "local-test-fixture",
    apiKey: "fixture-not-a-real-key",
  });
  await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
  let dialog = page.getByRole("dialog");
  const originalInstructions = await dialog
    .getByLabel("工作指令", { exact: true })
    .inputValue();
  assert.equal(originalInstructions, legacyBot.instructions);
  await dialog
    .getByLabel("工作指令模板", { exact: true })
    .selectOption("writer-zh");
  assert.equal(
    await dialog.getByLabel("角色 / 专长").inputValue(),
    "写作助手（中文）",
  );
  await dialog
    .getByRole("button", { name: "撤销套用模板", exact: true })
    .click();
  assert.equal(
    await dialog.getByLabel("工作指令", { exact: true }).inputValue(),
    originalInstructions,
  );
  await dialog
    .getByLabel("工作指令模板", { exact: true })
    .selectOption("writer-en");
  assert.equal(
    await dialog.getByLabel("Bot 名称", { exact: true }).inputValue(),
    "小易",
  );
  await page.screenshot({
    path: "test-output/instruction-presets.png",
    fullPage: true,
  });
  await dialog.getByRole("button", { name: "选择头像", exact: true }).click();
  await dialog
    .getByRole("button", { name: "红色头像颜色", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "原有颜色头像颜色", exact: true })
    .click();
  assert.equal(
    await dialog
      .getByRole("button", { name: "原有颜色头像颜色", exact: true })
      .getAttribute("aria-pressed"),
    "true",
  );
  await dialog.getByRole("button", { name: "水滴头像", exact: true }).click();
  await dialog
    .getByRole("button", { name: "红色头像颜色", exact: true })
    .click();
  await page.screenshot({
    path: "test-output/avatar-picker.png",
    fullPage: true,
    animations: "disabled",
  });
  await dialog.getByRole("button", { name: "完成选择", exact: true }).click();
  await dialog.locator(".advanced summary").click();
  await dialog
    .getByLabel("请求文本预算模式", { exact: true })
    .selectOption("custom");
  assert.equal(
    await dialog
      .getByLabel("请求文本预算（字符）", { exact: true })
      .inputValue(),
    "60000",
  );
  await dialog
    .getByLabel("请求文本预算（字符）", { exact: true })
    .fill("80000");
  await dialog.getByLabel("选模方式", { exact: true }).selectOption("fixed");
  await dialog
    .getByLabel("固定使用的共享模型", { exact: true })
    .selectOption({ label: "测试共享连接 · local-test-fixture" });
  await dialog
    .getByLabel("搜索与抓取服务", { exact: true })
    .selectOption("deepseek");
  await dialog
    .getByLabel("搜索服务凭据", { exact: true })
    .selectOption("separate");
  await dialog
    .getByLabel("DeepSeek 搜索 API Key", { exact: true })
    .fill("fixture-web-not-a-real-key");
  await page.screenshot({
    path: "test-output/web-settings.png",
    fullPage: true,
  });
  await dialog.getByRole("button", { name: "保存 Bot", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(store.all("bots")[0].webProvider, "deepseek");
  assert.equal(store.all("bots")[0].contextBudget, 80000);
  assert.equal(store.all("bots")[0].avatarStyle, "droplet");
  assert.equal(store.all("bots")[0].color, "#f52845");
  assert.equal(
    store.all("bots")[0].instructions,
    BOT_PRESETS.find((item) => item.id === "writer-en").instructions,
  );
  await page.reload();
  await page
    .locator(
      '.bot-nav .avatar[data-avatar-style="droplet"][data-avatar-color="#f52845"]',
    )
    .waitFor();
  await page
    .locator('.chat-header .avatar[data-avatar-style="droplet"]')
    .waitFor();
  assert.equal(
    runtime.vault.get(`web:${store.all("bots")[0].id}`),
    "fixture-web-not-a-real-key",
  );
  await page
    .getByLabel("给 Bot 发消息")
    .fill("写一份本地验证报告，保存为 Markdown。");
  await page.getByRole("button", { name: "发送消息" }).click();
  await page
    .locator(".message-scroll")
    .getByText("已生成本地验证报告", { exact: false })
    .waitFor({ timeout: 15000 });
  assert.match(
    readFileSync(
      path.join(runtime.workspace, "reports/verification.md"),
      "utf8",
    ),
    /真实工具生成/,
  );
  assert.ok(
    modelInputs.some((input) =>
      input.messages.some(
        (message) =>
          message.role === "system" &&
          message.content.includes("You are an English writing assistant"),
      ),
    ),
  );
  const teamOwner = runtime.saveBot({ id: legacyBot.id, botKind: "main" });
  await runtime.botWorkspaces.setDirectory(
    teamOwner.botWorkspaceId,
    path.join(directory, "协作工作区"),
  );
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("button", { name: "创建 Bot", exact: true }).click();
  dialog = page.getByRole("dialog");
  assert.equal(
    await dialog.getByLabel("选模方式", { exact: true }).inputValue(),
    "auto",
  );
  assert.equal(await dialog.getByLabel("API Key", { exact: true }).count(), 0);
  await dialog.getByLabel("Bot 名称", { exact: true }).fill("审阅员");
  await dialog.getByLabel("Bot 类型", { exact: true }).selectOption("member");
  await dialog
    .getByLabel("所属 Bot 工作区", { exact: true })
    .selectOption(teamOwner.botWorkspaceId);
  await dialog
    .getByLabel("工作指令模板", { exact: true })
    .selectOption("reviewer");
  const reviewerInstructions = `${await dialog.getByLabel("工作指令", { exact: true }).inputValue()}\n对重要数字逐条列出来源。`;
  await dialog
    .getByLabel("工作指令", { exact: true })
    .fill(reviewerInstructions);
  await dialog.getByLabel("角色 / 专长").fill("核对事实与操作");
  await dialog.getByRole("button", { name: "星星头像", exact: true }).click();
  await dialog
    .getByRole("button", { name: "蓝色头像颜色", exact: true })
    .click();
  await dialog.getByRole("button", { name: "完成选择", exact: true }).click();
  await dialog.getByRole("button", { name: "保存 Bot", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  const reviewer = store.all("bots").find((bot) => bot.name === "审阅员");
  assert.equal(reviewer.avatarStyle, "star");
  assert.equal(reviewer.color, "#2884f5");
  assert.equal(
    reviewer.modelConnectionId,
    store.all("bots")[0].modelConnectionId,
  );
  await page.locator(".bot-nav").filter({ hasText: "审阅员" }).click();
  await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
  dialog = page.getByRole("dialog");
  assert.equal(
    await dialog.getByLabel("工作指令", { exact: true }).inputValue(),
    reviewerInstructions,
  );
  assert.equal(
    await dialog.getByLabel("工作指令模板", { exact: true }).inputValue(),
    "custom",
  );
  await dialog
    .getByLabel("工作指令模板", { exact: true })
    .selectOption("translator");
  assert.equal(await dialog.getByLabel("角色 / 专长").inputValue(), "翻译助理");
  await dialog.getByRole("button", { name: "选择头像", exact: true }).click();
  assert.equal(
    await dialog
      .getByRole("button", { name: "星星头像", exact: true })
      .getAttribute("aria-pressed"),
    "true",
  );
  assert.equal(
    await dialog
      .getByRole("button", { name: "蓝色头像颜色", exact: true })
      .getAttribute("aria-pressed"),
    "true",
  );
  await dialog.getByRole("button", { name: "小花头像", exact: true }).click();
  await dialog
    .getByRole("button", { name: "粉色头像颜色", exact: true })
    .click();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(store.get("bots", reviewer.id).avatarStyle, "star");
  assert.equal(store.get("bots", reviewer.id).color, "#2884f5");
  assert.equal(
    store.get("bots", reviewer.id).instructions,
    reviewerInstructions,
  );
  assert.equal(store.all("bots")[0].avatarStyle, "droplet");
  await page
    .locator(
      '.chat-header .avatar[data-avatar-style="star"][data-avatar-color="#2884f5"]',
    )
    .waitFor();
  await connectSharedModel(page, {
    name: "另一条测试 API",
    baseUrl: `http://127.0.0.1:${modelServer.address().port}/other`,
    model: "other-model",
    apiKey: "fixture-second-model-key",
    returnTo: "审阅员",
  });
  assert.equal(
    store.get("bots", reviewer.id).modelConnectionId,
    store.all("bots")[0].modelConnectionId,
  );
  await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("选模方式", { exact: true }).selectOption("fixed");
  await dialog
    .getByLabel("固定使用的共享模型", { exact: true })
    .selectOption({ label: "另一条测试 API · other-model" });
  await dialog.getByRole("button", { name: "保存 Bot", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.notEqual(
    store.get("bots", reviewer.id).modelConnectionId,
    store.all("bots")[0].modelConnectionId,
  );
  await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("固定使用的共享模型", { exact: true })
    .selectOption({ label: "测试共享连接 · local-test-fixture" });
  await dialog
    .getByLabel("固定使用的共享模型", { exact: true })
    .scrollIntoViewIfNeeded();
  await page.screenshot({
    path: "test-output/api-binding.png",
    fullPage: true,
  });
  await dialog.getByRole("button", { name: "保存 Bot", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(
    store.get("bots", reviewer.id).modelConnectionId,
    store.all("bots")[0].modelConnectionId,
  );
  assert.equal(
    store.get("bots", reviewer.id).instructions,
    reviewerInstructions,
  );
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("button", { name: "创建群组", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("群组名称").fill("我的协作组");
  await dialog
    .locator(".member-picker button")
    .filter({ hasText: "小易" })
    .click();
  await dialog
    .locator(".member-picker button")
    .filter({ hasText: "审阅员" })
    .click();
  await dialog.getByLabel("操作审核 Bot").selectOption({ label: "审阅员" });
  await dialog.getByRole("button", { name: "保存群组" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(store.all("groups")[0].members.length, 2);
  await page.getByRole("button", { name: "记忆", exact: true }).click();
  await page.getByRole("button", { name: "添加记忆", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("记忆标题").fill("报告风格");
  await dialog
    .getByLabel("内容类型", { exact: true })
    .selectOption("preference");
  await dialog.getByLabel("可访问范围", { exact: true }).selectOption("global");
  await dialog
    .getByLabel("内容", { exact: true })
    .fill("中文、简洁、带有原始来源链接。");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByText("报告风格", { exact: true }).waitFor();
  await page.getByRole("button", { name: "技能库", exact: true }).click();
  await page.getByRole("button", { name: "添加技能", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("技能名称").fill("资料核对");
  await dialog.getByLabel("技能类型", { exact: true }).selectOption("general");
  await dialog.getByLabel("可访问范围", { exact: true }).selectOption("global");
  await dialog
    .getByLabel("操作说明", { exact: false })
    .fill("先阅读原始来源，逐项核对日期、名称和数字，再输出结论。");
  await dialog.getByRole("checkbox", { name: /我已确认这是通用方法/ }).check();
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "自动化", exact: true }).click();
  await page.getByRole("button", { name: "创建自动任务", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("任务名称").fill("每日资料巡检");
  await dialog.getByLabel("任务目标").fill("检查工作目录中的新增资料并报告。");
  await dialog.getByRole("button", { name: "保存自动任务" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(store.all("schedules").length, 1);
  store.put("schedules", {
    id: "invalid-group-fixture",
    name: "失效计划测试",
    kind: "interval",
    minutes: 1,
    botId: store.all("bots")[0].id,
    conversationId: "group:removed-fixture",
    prompt: "检查计划错误显示",
    enabled: true,
    nextRunAt: Date.now() - 1000,
  });
  runtime.tick();
  const failedSchedule = page
    .locator(".schedule-card")
    .filter({ hasText: "失效计划测试" });
  await failedSchedule.getByText("计划已暂停", { exact: false }).waitFor();
  await failedSchedule
    .getByRole("button", { name: "编辑定时任务", exact: true })
    .click();
  dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("交给谁执行")
    .selectOption(`bot:${store.all("bots")[0].id}`);
  await dialog
    .getByRole("button", { name: "保存自动任务", exact: true })
    .click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await failedSchedule.locator(".schedule-error").count(), 0);
  await failedSchedule.getByRole("switch", { name: /^启用 / }).click();
  await failedSchedule.getByText("已启用", { exact: true }).waitFor();
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  await page.getByRole("button", { name: "更改工作区域", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "更改工作区域", exact: true });
  await dialog
    .getByLabel("未归属 Bot 的默认工作目录", { exact: true })
    .fill("relative/invalid");
  await dialog
    .getByRole("button", { name: "保存工作区域", exact: true })
    .click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(runtime.workspace, selectedWorkspace);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "测试搜索", exact: true }).click();
  await page.getByText("DeepSeek 搜索连接成功", { exact: false }).waitFor();
  await page.locator(".bot-nav").filter({ hasText: "小易" }).click();
  await page.getByText("已生成本地验证报告", { exact: false }).waitFor();
  await page.screenshot({ path: "test-output/workflow.png", fullPage: true });
  await page.getByRole("button", { name: "任务中心", exact: true }).click();
  await page
    .locator(
      '.task-owner .avatar[data-avatar-style="droplet"][data-avatar-color="#f52845"]',
    )
    .waitFor();
  await page
    .getByText("写一份本地验证报告", { exact: false })
    .first()
    .waitFor();
  await page.locator(".table-row").first().click();
  await page.getByRole("dialog", { name: "任务详情" }).waitFor();
  await page.getByText("最近请求文本", { exact: false }).waitFor();
  await page
    .getByText("最近模型实际输入 120 Token", { exact: false })
    .waitFor();
  await page.getByText("file_write", { exact: true }).first().waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "UI smoke passed: avatar selection, reload, independent Bots, cancel → model settings → real tool execution → artifact → group → memory → skill → schedule error and repair → task log.",
  );
  console.log(
    "Screenshots: test-output/first-run.png, test-output/workflow.png",
  );
} finally {
  globalThis.fetch = realFetch;
  await browser?.close();
  await server.close();
  await runtime.close();
  store.close();
  await new Promise((r) => modelServer.close(r));
}
