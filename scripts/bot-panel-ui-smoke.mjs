import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { chromium } from "playwright";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/bot-panel-ui-"));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "default"),
});
runtime.pump = () => {};
const a = runtime.saveBot({
  id: store.all("bots")[0].id,
  name: "计划助手 A",
  botKind: "main",
});
await runtime.botWorkspaces.setDirectory(
  a.botWorkspaceId,
  path.join(directory, "A"),
);
const b = runtime.saveBot({ name: "写作助手 B", botKind: "main" });
await runtime.botWorkspaces.setDirectory(
  b.botWorkspaceId,
  path.join(directory, "B"),
);
const group = runtime.saveGroup({
  name: "A 的工作群",
  members: [a.id],
  leaderId: a.id,
});
const jobA = runtime.enqueue({
  botId: a.id,
  goal: "A 的网站检查",
  siteOrigin: "https://a.example",
});
store.patch("tasks", jobA.id, { status: "completed", result: "A 已完成检查" });
const jobB = runtime.enqueue({ botId: b.id, goal: "B 的独立写作" });
store.patch("tasks", jobB.id, { status: "completed", result: "B 已完成写作" });
const longNote = runtime.knowledge.saveBot(
  "memories",
  {
    title: "A 的完整记忆",
    content: "记忆段落。".repeat(1800) + "记忆原文结束",
    source: "用户说明",
    scope: "bot",
  },
  jobA,
  a,
);
runtime.knowledge.saveUser("memories", {
  title: "仅 A 站资料",
  content: "A专属网站要求",
  scope: "site:https://a.example",
  category: "context",
});
runtime.knowledge.saveUser("memories", {
  title: "共享偏好",
  content: "使用简洁文字",
  scope: "global",
  category: "preference",
});
runtime.knowledge.saveUser("skills", {
  name: "A 的任务流程",
  content: "A任务读取和核对",
  scope: `task:${jobA.id}`,
  category: "procedure",
  skillKind: "scoped",
});
const input = Readable.from([Buffer.from("A的历史用户附件")]);
input.headers = {};
const upload = await runtime.uploads.receive(
  input,
  `bot:${a.id}`,
  "A历史附件.txt",
);
runtime.uploads.claim([upload], jobA.id);
for (let i = 0; i < 19; i++) {
  const file = `A-${i}.txt`;
  writeFileSync(path.join(directory, "A", file), `A文件 ${i}`);
  store.put("artifacts", {
    id: `a-file-${i}`,
    taskId: jobA.id,
    name: file,
    path: file,
    workspace: path.join(directory, "A"),
    createdAt: new Date().toISOString(),
  });
}
writeFileSync(path.join(directory, "B", "B私有.txt"), "B ONLY");
store.put("artifacts", {
  id: "b-file",
  taskId: jobB.id,
  name: "B私有.txt",
  path: "B私有.txt",
  workspace: path.join(directory, "B"),
});
const mcp = runtime.mcp.save({
  name: "本地工具示例",
  transport: "http",
  url: "http://127.0.0.1:9/mcp",
  enabled: true,
});
runtime.saveBot({ id: a.id, mcpServerIds: [mcp.id] });
const server = await serve(runtime, { port: 0 });
const headers = {
  Authorization: `Bearer ${server.token}`,
  "Content-Type": "application/json",
};
const post = async (route, data) => {
  const response = await fetch(server.url + "/api/" + route, {
    method: "POST",
    headers,
    body: JSON.stringify(data),
  });
  assert.equal(
    response.status,
    200,
    await (response.ok ? Promise.resolve("") : response.text()),
  );
  return response.json();
};
await post("schedules", {
  name: "A私聊计划",
  prompt: "A 独立任务",
  conversationId: `bot:${a.id}`,
  botId: a.id,
  kind: "daily",
  time: "09:00",
  enabled: false,
});
let browser, page;
const errors = [],
  requests = [];
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  page.setDefaultTimeout(12000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => requests.push(request.url()));
  await page.goto(server.url);
  const choose = async (name) =>
    page.locator(".conversation-row").filter({ hasText: name }).click();
  await choose(b.name);
  let panel = page.getByRole("complementary", {
    name: "Bot 详情",
    exact: true,
  });
  await panel.getByText(b.name, { exact: true }).first().waitFor();
  assert.equal(await panel.getByText("A私聊计划").count(), 0);
  await panel.getByRole("button", { name: "为当前会话添加计划" }).click();
  let dialog = page.getByRole("dialog", { name: "创建自动任务", exact: true });
  assert.equal(
    await dialog.getByLabel("交给谁执行").inputValue(),
    `bot:${b.id}`,
  );
  await dialog.getByLabel("任务名称").fill("B每小时计划");
  await dialog.getByLabel("任务目标").fill("整理我的材料并给出摘要");
  await dialog.getByLabel("执行频率").selectOption("interval");
  await dialog.getByLabel("每天开始（可选）").fill("09:05");
  await dialog.getByLabel("每天结束（可选）").fill("21:05");
  // Two same-frame submits must still create exactly one plan.
  await dialog.locator("form").evaluate((form) => {
    form.requestSubmit();
    form.requestSubmit();
  });
  await dialog.waitFor({ state: "hidden" });
  let s = store.all("schedules").find((x) => x.name === "B每小时计划");
  assert.equal(
    store.all("schedules").filter((x) => x.name === "B每小时计划").length,
    1,
  );
  assert.equal(s.botId, b.id);
  assert.equal(s.conversationId, `bot:${b.id}`);
  assert.equal(s.windowStart, "09:05");
  store.patch("schedules", s.id, { prompt: "另一个客户端的新目标" });
  await panel.getByRole("switch", { name: "暂停计划 B每小时计划" }).click();
  await panel.getByRole("switch", { name: "启用计划 B每小时计划" }).waitFor();
  assert.equal(store.get("schedules", s.id).prompt, "另一个客户端的新目标");
  await panel.getByRole("switch", { name: "启用计划 B每小时计划" }).click();
  await panel.getByRole("switch", { name: "暂停计划 B每小时计划" }).waitFor();
  // An actual scheduler tick creates exactly one job and the panel can open it.
  store.patch("schedules", s.id, {
    windowStart: undefined,
    windowEnd: undefined,
    weekdays: undefined,
    nextRunAt: Date.now() - 1000,
  });
  runtime.tick();
  runtime.changed();
  await panel.getByRole("button", { name: "最近执行", exact: true }).click();
  await page
    .getByRole("dialog", { name: "任务详情" })
    .getByText("另一个客户端的新目标", { exact: true })
    .first()
    .waitFor();
  await page
    .getByRole("dialog", { name: "任务详情" })
    .getByRole("button", { name: "关闭", exact: true })
    .click();
  const spawned = store.get("schedules", s.id).lastTaskId;
  assert.equal(store.get("tasks", spawned).botId, b.id);
  assert.equal(
    store.get("tasks", spawned).workspace,
    path.join(directory, "B"),
  );
  await panel
    .getByRole("button", { name: "删除计划 B每小时计划", exact: true })
    .click();
  await panel.getByRole("button", { name: "确认删除计划" }).click();
  await panel.getByText("还没有计划。", { exact: false }).waitFor();
  assert.equal(store.get("schedules", s.id), null);
  assert.ok(store.get("tasks", spawned));
  await choose(a.name);
  await panel.getByRole("button", { name: "编辑计划 A私聊计划" }).waitFor();
  await panel.getByRole("tab", { name: "资料库", exact: true }).click();
  await panel.getByText("A-18.txt", { exact: true }).waitFor();
  assert.equal(await panel.getByText("B私有.txt").count(), 0);
  await panel.getByRole("button", { name: "加载更多资料" }).click();
  await panel.getByText("A历史附件.txt", { exact: true }).waitFor();
  const href = await panel
    .getByRole("link")
    .filter({ hasText: "A历史附件.txt" })
    .getAttribute("href");
  assert.match(await (await fetch(href)).text(), /A的历史用户附件/);
  await panel.getByLabel("资料类型", { exact: true }).selectOption("memories");
  await panel.getByText("共享偏好", { exact: true }).waitFor();
  assert.equal(
    await panel.getByText("仅 A 站资料", { exact: true }).count(),
    0,
  );
  await panel.getByLabel("资料范围", { exact: true }).selectOption(jobA.id);
  await panel.getByText("仅 A 站资料", { exact: true }).waitFor();
  await panel.getByLabel("资料类型", { exact: true }).selectOption("skills");
  await panel.getByText("A 的任务流程", { exact: true }).waitFor();
  await panel.getByLabel("资料类型", { exact: true }).selectOption("archive");
  const archive = panel.getByRole("region", { name: "Bot 个人档案" });
  assert.equal(await archive.getByLabel("选择档案 Bot").count(), 0);
  await archive.getByText("A 的完整记忆 · 记忆", { exact: false }).click();
  await archive.getByRole("button", { name: "查看完整记忆" }).click();
  await archive.locator("pre").waitFor();
  await archive.getByRole("button", { name: "继续读取原文" }).click();
  await archive.locator("pre").filter({ hasText: "记忆原文结束" }).waitFor();
  assert.ok(longNote.id);
  await panel.getByRole("tab", { name: "动态", exact: true }).click();
  await panel.getByRole("button", { name: "浏览器预览", exact: false }).click();
  await page
    .getByRole("region", { name: "Bot 浏览器" })
    .getByText("暂时没有打开的网页")
    .waitFor();
  await page.getByRole("button", { name: "收起浏览器", exact: true }).click();
  await panel
    .getByRole("button", { name: "管理工作目录", exact: true })
    .click();
  dialog = page.getByRole("dialog", { name: "设置 Bot 工作区目录" });
  assert.equal(
    await dialog.getByLabel("本地工作目录（文件夹）").inputValue(),
    path.join(directory, "A"),
  );
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await panel
    .getByRole("button", { name: "本地 HTML 预览", exact: true })
    .click();
  await page.getByRole("dialog", { name: "本地 HTML 预览" }).waitFor();
  await page
    .getByRole("dialog", { name: "本地 HTML 预览" })
    .getByRole("button", { name: "关闭", exact: true })
    .click();
  await panel
    .getByRole("button", { name: "管理服务连接", exact: true })
    .click();
  dialog = page.getByRole("dialog", { name: "服务连接", exact: true });
  const savedServices = page.waitForResponse(
    (r) => r.url().endsWith("/bots") && r.request().method() === "POST",
  );
  await dialog.getByLabel(mcp.name, { exact: true }).click();
  assert.equal((await savedServices).status(), 200);
  await page.waitForFunction(
    () =>
      !document.querySelector('[role="dialog"] .check-label input')?.checked,
  );
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  assert.deepEqual(store.get("bots", a.id).mcpServerIds, []);
  await panel
    .getByRole("button", { name: "管理服务连接", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "服务连接", exact: true })
    .getByRole("button", { name: "管理应用 API 连接", exact: true })
    .click();
  await page
    .locator("#application-connections")
    .getByRole("button", { name: "添加连接", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "添加应用连接", exact: true })
    .getByRole("button", { name: "关闭", exact: true })
    .click();
  await choose(group.name);
  panel = page.getByRole("complementary", { name: "群聊详情", exact: true });
  assert.equal(await panel.getByText("A私聊计划", { exact: true }).count(), 0);
  await panel.getByRole("button", { name: "为当前会话添加计划" }).click();
  dialog = page.getByRole("dialog", { name: "创建自动任务" });
  assert.equal(
    await dialog.getByLabel("交给谁执行").inputValue(),
    `group:${group.id}`,
  );
  await dialog.getByLabel("任务名称").fill("群事件计划");
  await dialog.getByLabel("任务目标").fill("接到事件后汇总");
  await dialog.getByLabel("执行频率").selectOption("webhook");
  await dialog.getByRole("button", { name: "保存自动任务" }).click();
  await panel.getByText("待配置事件", { exact: true }).waitFor();
  s = store.all("schedules").find((x) => x.name === "群事件计划");
  assert.equal(s.botId, null);
  assert.equal(s.conversationId, `group:${group.id}`);
  await panel.getByRole("button", { name: "连接事件", exact: true }).click();
  const configured = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/schedules/${s.id}/webhook-key`) &&
      r.request().method() === "POST",
  );
  dialog = page.getByRole("dialog");
  await dialog
    .getByRole("button", { name: "生成触发密钥", exact: true })
    .click();
  const config = await (await configured).json();
  await dialog
    .getByRole("button", { name: "关闭", exact: true })
    .last()
    .click();
  await panel.getByText("待首个事件", { exact: true }).waitFor();
  const trigger = async () =>
    fetch(config.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-xiaoyi-trigger-key": config.key,
      },
      body: JSON.stringify({ eventId: "one", data: "测试事件" }),
    });
  assert.equal((await trigger()).status, 202);
  assert.equal((await (await trigger()).json()).duplicate, true);
  await panel.getByText("已收到事件", { exact: true }).waitFor();
  assert.equal(
    store.all("tasks").filter((task) => task.source === `schedule:${s.id}`)
      .length,
    1,
  );
  await page.screenshot({ path: path.join(directory, "desktop.png") });
  await panel.getByRole("button", { name: "收起详情", exact: true }).click();
  await page.setViewportSize({ width: 900, height: 850 });
  await page
    .getByRole("button", { name: "查看 Bot 详情", exact: true })
    .click();
  await panel.waitFor();
  await page.screenshot({ path: path.join(directory, "narrow.png") });
  assert.ok(
    await panel.evaluate(
      (node) => node.getBoundingClientRect().right <= innerWidth,
    ),
  );
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  await page.reload();
  await page
    .getByRole("button", { name: "查看 Bot 详情", exact: true })
    .click();
  await page
    .getByRole("complementary")
    .filter({ hasText: "即将进行" })
    .waitFor();
  assert.deepEqual(errors, []);
  assert.ok(
    requests.every(
      (url) => url.startsWith(server.url) || url.startsWith("data:"),
    ),
  );
  const result = {
    passed: true,
    checks: [
      "current-executor-default",
      "isolated-bots-and-group",
      "atomic-toggle",
      "double-submit-deduplication",
      "real-scheduler-enqueue",
      "delete-keeps-running-task",
      "old-attachment-download",
      "paged-artifacts",
      "scoped-memory-and-skills",
      "complete-personal-memory",
      "browser-and-directory-entry",
      "html-preview-entry",
      "service-allocation",
      "application-connection-entry",
      "webhook-auth-and-dedupe",
      "narrow-panel",
      "refresh",
    ],
    paidModelCalls: 0,
    directory,
    errors,
  };
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} catch (error) {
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
