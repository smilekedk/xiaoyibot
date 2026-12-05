import { chromium, _electron as electron } from "playwright";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { Readable } from "node:stream";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime, hash } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/progress-panel-ui-"));
const executablePath = process.argv[2] ? path.resolve(process.argv[2]) : null;
let store = new Store(path.join(directory, "data"));
let runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "work"),
});
const owner = runtime.saveBot({ id: store.all("bots")[0].id, name: "小易" });
const researcher = runtime.saveBot({
  name: "选题助手",
  color: "#2884f5",
  avatar: "square",
});
const group = runtime.saveGroup({
  name: "另一网站团队",
  members: [owner.id, researcher.id],
  leaderId: owner.id,
});
const conversation = `bot:${owner.id}`,
  groupConversation = `group:${group.id}`;
const input = Readable.from([Buffer.from("ORIGINAL_ATTACHMENT")]);
input.headers = {};
const attachment = await runtime.uploads.receive(
  input,
  conversation,
  "原始资料.txt",
);
store.patch("uploads", attachment.id, { status: "attached" });
const task = runtime.enqueue({
  botId: researcher.id,
  conversationId: conversation,
  goal: "核对资料后交付文章与配图",
});
runtime.control(task.id, "pause");
for (let n = 0; n < 170; n++) {
  store.message(
    conversation,
    "user",
    `文章要求 ${n}`,
    n === 0 ? { attachments: [attachment] } : {},
  );
  for (let k = 0; k < 2; k++)
    runtime.flow.notify(
      task,
      `记录 ${n}-${k}：正在读取网页、核对资料。`,
      `log-${n}-${k}`,
    );
}
const foreign = runtime.enqueue({
  botId: owner.id,
  conversationId: groupConversation,
  goal: "另一个网站的专属任务",
});
runtime.control(foreign.id, "pause");
runtime.flow.notify(foreign, "GROUP_ONLY：另一网站的执行记录", "foreign");
store.message(
  conversation,
  "assistant",
  "文章已完成，结果会正常出现在聊天中。",
  { botId: owner.id },
);
store.message(conversation, "assistant", "请确认文章的目标读者。", {
  botId: researcher.id,
  interim: true,
});
store.message(conversation, "task_status", "失败提醒仍需处理", {
  taskStatus: "failed",
  actor: owner,
});
const keep = path.join(runtime.workspace, "keep.txt");
writeFileSync(keep, "KEEP");
store.patch("settings", "global", { operationPolicy: "ask_all" });
const approvalTask = runtime.enqueue({
  botId: owner.id,
  conversationId: conversation,
  goal: "待确认的文件操作",
});
runtime.complete = async () => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: "pending-delete",
      type: "function",
      function: {
        name: "file_delete",
        arguments: JSON.stringify({
          path: "keep.txt",
          expectedHash: hash("KEEP"),
        }),
      },
    },
  ],
});
await runtime.run(approvalTask.id, new AbortController().signal);
assert.equal(store.get("tasks", approvalTask.id).status, "waiting_approval");
const logCount = store
  .messages(conversation, 1000)
  .filter((m) => m.role === "task_progress").length;
let browser, app, server, page;
const errors = [];
const attach = async () => {
  if (executablePath) {
    if (runtime) {
      await runtime.close();
      store.close();
      runtime = null;
      store = null;
    }
    app = await electron.launch({
      executablePath,
      env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
      timeout: 45000,
    });
    page = await app.firstWindow();
  } else {
    server = await serve(runtime, { port: 0 });
    browser ||= await chromium.launch({ channel: "msedge", headless: true });
    page = await browser.newPage();
    await page.goto(server.url);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  page.setDefaultTimeout(15000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByLabel("给 Bot 发消息", { exact: true }).waitFor();
};
const row = (name) => page.locator(`.conversation-row[title="${name}"]`);
const button = (name) => page.getByRole("button", { name, exact: true });
const showLogs = async () => {
  await button("展开工作进度").click();
  await button("执行记录").click();
  await page.locator(".work-progress-log").first().waitFor();
};
const count = async (n) =>
  page.waitForFunction(
    (n) => document.querySelectorAll(".work-progress-log").length === n,
    n,
  );
const savePreference = async (label) => {
  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/settings") && r.request().method() === "POST",
  );
  await button(label).click();
  assert.equal((await saved).status(), 200);
};
try {
  await attach();
  await button("展开工作进度").waitFor();
  const panel = () => page.getByRole("region", { name: "协作工作进度" });
  const collapsedHeight = (await panel().boundingBox()).height;
  assert.ok(collapsedHeight <= 42, `collapsed: ${collapsedHeight}`);
  assert.equal(
    await page.locator(".work-progress-row, .work-progress-log").count(),
    0,
  );
  assert.equal(
    await page
      .locator(".message-scroll .work-notice-copy")
      .filter({ hasText: /正在读取网页/ })
      .count(),
    0,
  );
  await page
    .getByText("文章已完成，结果会正常出现在聊天中。", { exact: true })
    .waitFor();
  await page.getByText("请确认文章的目标读者。", { exact: true }).waitFor();
  await page.getByText("失败提醒仍需处理", { exact: true }).waitFor();
  await page.locator(".approval-card").waitFor();
  await page.screenshot({ path: path.join(directory, "compact.png") });

  await button("加载更早消息").click();
  const download = page.getByRole("link", {
    name: "下载附件 原始资料.txt",
    exact: true,
  });
  await download.waitFor();
  // Use the actual renderer request path. Playwright's separate Node HTTP
  // client cannot serialize Electron's Chinese product name in User-Agent.
  const file = await page.evaluate(
    async (url) => {
      const response = await fetch(url);
      return { status: response.status, text: await response.text() };
    },
    await download.getAttribute("href"),
  );
  assert.equal(file.status, 200);
  assert.equal(file.text, "ORIGINAL_ATTACHMENT");
  await showLogs();
  await count(40);
  const body = page.locator(".work-progress-body");
  assert.ok((await body.boundingBox()).height <= 281);
  assert.ok(await body.evaluate((e) => e.scrollHeight > e.clientHeight));
  assert.doesNotMatch(await panel().innerText(), /GROUP_ONLY/);
  const seen = new Set();
  for (let i = 0; i < 20; i++) {
    for (const text of await page
      .locator(".work-progress-log .work-notice-copy > span")
      .allTextContents())
      seen.add(text);
    if (!(await button("加载更早进展").count())) break;
    const previous = await page.locator(".work-progress-log").count();
    await button("加载更早进展").click();
    await page.waitForFunction(
      (n) => document.querySelectorAll(".work-progress-log").length > n,
      previous,
    );
  }
  assert.equal(await page.locator(".work-progress-log").count(), logCount);
  assert.equal(seen.size, logCount);
  await page.screenshot({ path: path.join(directory, "expanded.png") });
  if (!executablePath) {
    await body.evaluate((e) => {
      e.scrollTop = 120;
    });
    const oldTop = await body.evaluate((e) => e.scrollTop);
    for (let n = 0; n < 50; n++)
      runtime.flow.notify(task, `新增进展 ${n}`, `new-${n}`);
    await button("有新进展 · 更新记录").waitFor();
    assert.equal(await page.locator(".work-progress-log").count(), logCount);
    assert.equal(await body.evaluate((e) => e.scrollTop), oldTop);
    await button("有新进展 · 更新记录").click();
    await count(40);
    await page.getByText("新增进展 49", { exact: true }).waitFor();
    await button("加载更早进展").click();
    await count(80);
    assert.equal(
      new Set(
        await page
          .locator(".work-progress-log .work-notice-copy > span")
          .allTextContents(),
      ).size,
      80,
    );
  }
  await button("当前任务 3").click();
  assert.equal(await panel().locator(".work-progress-row").count(), 3);
  await button("查看 选题助手 的任务详情").click();
  await page.getByRole("dialog", { name: "任务详情", exact: true }).waitFor();
  await button("关闭").click();
  await button("执行记录").click();
  await button("执行记录").press("Escape");
  await button("展开工作进度").waitFor();

  // A delayed history request must never populate a different chat.
  let captured, release;
  const capturedPromise = new Promise((r) => {
    captured = r;
  });
  const releasePromise = new Promise((r) => {
    release = r;
  });
  let intercepted = false;
  const matcher = /\/messages\?.*channel=progress/;
  await page.route(matcher, async (route) => {
    if (intercepted) return route.continue();
    intercepted = true;
    const response = await route.fetch();
    captured();
    await releasePromise;
    await route.fulfill({ response });
  });
  await button("展开工作进度").click();
  await capturedPromise;
  await row(group.name).click();
  release();
  await showLogs();
  await page
    .getByText("GROUP_ONLY：另一网站的执行记录", { exact: true })
    .waitFor();
  assert.doesNotMatch(await panel().innerText(), /记录 169|新增进展/);
  await page.unroute(matcher);
  await row(owner.name).click();

  await savePreference("隐藏工作进度");
  await panel().waitFor({ state: "hidden" });
  await button("显示工作进度").waitFor();
  await page.locator(".approval-card").waitFor();
  await page.getByText("请确认文章的目标读者。", { exact: true }).waitFor();
  await page.setViewportSize({ width: 650, height: 850 });
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await page.screenshot({ path: path.join(directory, "hidden-narrow.png") });
  await page.reload();
  await button("显示工作进度").waitFor();
  assert.equal(await panel().count(), 0);
  if (app) {
    await app.close();
    app = null;
  } else {
    await page.close();
    await server.close();
    await runtime.close();
    runtime = new Runtime(store, new Vault(store.directory), {
      autostart: false,
    });
  }
  await attach();
  await button("显示工作进度").waitFor();
  assert.equal(await panel().count(), 0);
  await savePreference("显示工作进度");
  await button("展开工作进度").waitFor();
  await page.setViewportSize({ width: 650, height: 850 });
  await showLogs();
  assert.ok((await panel().boundingBox()).height < 370);
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  assert.equal(
    await page.getByLabel("给 Bot 发消息", { exact: true }).isVisible(),
    true,
  );
  await page.screenshot({ path: path.join(directory, "expanded-narrow.png") });
  await savePreference("隐藏工作进度");
  const approval = page.waitForResponse(
    (r) => r.url().endsWith("/approval") && r.request().method() === "POST",
  );
  await button("拒绝").click();
  assert.equal((await approval).status(), 200);
  await page.locator(".approval-card").waitFor({ state: "hidden" });
  assert.equal(readFileSync(keep, "utf8"), "KEEP");
  assert.deepEqual(errors, []);
  const report = {
    directory,
    passed: true,
    packaged: Boolean(executablePath),
    collapsedHeight,
    allLogs: logCount,
    chatAndAttachmentPagination: true,
    finalQuestionFailureAndApprovalVisible: true,
    boundedScrollablePanel: true,
    noCrossConversationLogs: true,
    delayedRequestIsolated: true,
    liveSnapshotStable: !executablePath,
    hiddenAcrossRefreshAndRestart: true,
    restoredFromComposer: true,
    deniedActionPreservesFile: true,
    narrowLayout: true,
    errors,
  };
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} catch (error) {
  await page
    ?.screenshot({ path: path.join(directory, "failure.png") })
    .catch(() => {});
  throw error;
} finally {
  await app?.close();
  await browser?.close();
  await server?.close();
  await runtime?.close();
  store?.close();
}
