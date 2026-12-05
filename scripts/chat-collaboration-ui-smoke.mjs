import { chromium } from "playwright";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(
  path.resolve("test-output/chat-collaboration-ui-"),
);
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "workspace"),
});
const gate = () => {
  let release;
  const promise = new Promise((r) => {
    release = r;
  });
  return { promise, release };
};
const writerGate = gate(),
  readerGate = gate(),
  externalGate = gate(),
  agentGate = gate();
const source = http.createServer(async (_request, response) => {
  await readerGate.promise;
  response.end("<h1>本地资料核对完成</h1>");
});
await new Promise((r) => source.listen(0, "127.0.0.1", r));
const fixtureUrl = `http://127.0.0.1:${source.address().port}/article`;
store.patch("settings", "global", { allowLocalNetwork: true });
const owner = runtime.saveBot({ id: store.all("bots")[0].id, name: "统筹" });
const writer = runtime.saveBot({ name: "写作助手", color: "#13bf78" });
const reader = runtime.saveBot({ name: "资料核对", color: "#2884f5" });
const external = runtime.saveBot({ name: "群外发布助手", color: "#ff7518" });
const failure = runtime.saveBot({ name: "失败测试助手" });
const group = runtime.saveGroup({
  name: "内容协作测试",
  members: [owner.id, writer.id, reader.id],
  leaderId: owner.id,
});
const conversation = `group:${group.id}`;
store.message(`bot:${external.id}`, "user", "PRIVATE unrelated history");
const root = runtime.enqueue({
  botId: owner.id,
  conversationId: conversation,
  goal: "并行写作、核对和发布，完成后汇总",
});
const call = (name, args, content = null) => ({
  role: "assistant",
  content,
  tool_calls: [
    {
      id: name,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
const say = (content) => ({ role: "assistant", content });
const execute = async (name, args, key) => {
  const tool = call(name, args).tool_calls[0];
  tool.id = key;
  return JSON.parse(
    await runtime.executeCall(
      store.get("tasks", root.id),
      runtime.getBot(owner.id),
      tool,
      new AbortController().signal,
    ),
  );
};
const writing = await execute(
  "delegate_task",
  { botId: writer.id, task: "撰写文章并交付草稿文件" },
  "writing",
);
const reading = await execute(
  "delegate_task",
  { botId: reader.id, task: "核对参考网页的事实" },
  "reading",
);
const publishing = await execute(
  "delegate_task",
  { botId: external.id, task: "汇报发布检查结果" },
  "publishing",
);
const agent = await execute(
  "spawn_agent",
  { name: "临时校对", role: "文字校对", task: "独立检查文字表达" },
  "proofreader",
);
runtime.complete = async (bot, messages) => {
  const hasTool = messages.some((m) => m.role === "tool");
  if (bot.id === writer.id) {
    if (!hasTool)
      return call(
        "file_write",
        {
          path: "article.md",
          content: "# 本地测试文章\n资料和文章均来自隔离测试。",
          expectedHash: "",
        },
        "正在撰写文章，草稿将保存为文件。",
      );
    await writerGate.promise;
    return say("文章草稿已保存，请统筹收取。");
  }
  if (bot.id === reader.id) {
    if (!hasTool)
      return call("web_read", { url: fixtureUrl }, "正在核对参考网页。");
    return say("参考网页核对完成。");
  }
  if (bot.id === external.id) {
    await externalGate.promise;
    return say("发布检查完成，交付给统筹。");
  }
  if (bot.ephemeral) {
    await agentGate.promise;
    return say("临时校对完成。");
  }
  if (bot.id === failure.id) throw new Error("本地测试：搜索服务不可用");
  return say("已收取各位 Bot 的结果，全部汇总完成。");
};
const runs = [];
const run = (id) => {
  const promise = runtime.run(id, new AbortController().signal);
  runs.push(promise);
  return promise;
};
await run(root.id);
for (const id of [
  writing.taskId,
  reading.taskId,
  publishing.taskId,
  agent.taskId,
])
  run(id);
const server = await serve(runtime, { port: 0 });
let browser, page;
const errors = [];
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  page = await browser.newPage({
    viewport: { width: 1440, height: 980 },
    deviceScaleFactor: 1.25,
  });
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(server.url);
  // Exact row text is not needed; only the group is named this way.
  const groupRow = () =>
    page.locator(".conversation-row").filter({ hasText: group.name });
  await groupRow().click();
  const expandProgress = () =>
    page.getByRole("button", { name: "展开工作进度", exact: true }).click();
  await expandProgress();
  const progress = page.getByRole("region", { name: "协作工作进度" });
  await progress.getByText("正在读取网页", { exact: true }).waitFor();
  assert.equal(await progress.locator(".work-progress-row").count(), 5);
  assert.equal(
    await page
      .locator(".conversation-row")
      .filter({ has: page.getByText(writer.name, { exact: true }) })
      .locator(".avatar-working")
      .count(),
    1,
  );
  for (const name of [
    owner.name,
    writer.name,
    reader.name,
    external.name,
    "临时校对",
  ])
    assert.ok((await progress.textContent()).includes(name));
  await page.locator('.work-notice[data-stage="assigned"]').nth(3).waitFor();
  assert.equal(
    await page.locator('.work-notice[data-stage="assigned"]').count(),
    4,
  );
  assert.ok(
    !(await page.locator(".message-scroll").textContent()).includes(
      "PRIVATE unrelated history",
    ),
  );
  assert.match(
    await page
      .locator(".message.assistant")
      .filter({ hasText: "正在撰写文章" })
      .textContent(),
    /写作助手.*进展/s,
  );
  await progress.locator(".work-progress-row").last().scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(directory, "group-working.png") });

  await page
    .locator(".conversation-row")
    .filter({ has: page.getByText(writer.name, { exact: true }) })
    .click();
  await expandProgress();
  await page.getByRole("button", { name: /在「内容协作测试」工作/ }).waitFor();
  assert.equal(await page.locator(".message.assistant").count(), 0);
  await page.getByRole("button", { name: /在「内容协作测试」工作/ }).click();
  await expandProgress();
  await progress.getByText("正在读取网页", { exact: true }).waitFor();

  await page.setViewportSize({ width: 800, height: 1050 });
  const failed = await execute(
    "delegate_task",
    { botId: failure.id, task: "验证失败提示" },
    "failed-task",
  );
  await run(failed.taskId);
  await page
    .locator(".work-notice.failed")
    .getByText(/搜索服务不可用/)
    .waitFor();
  await page
    .getByRole("button", { name: `查看 ${failure.name} 的任务详情` })
    .click();
  await page.getByRole("heading", { name: "任务详情", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "取消任务", exact: true }).count(),
    0,
  );
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  const cancelled = await execute(
    "delegate_task",
    { botId: failure.id, task: "验证取消提示" },
    "cancelled-task",
  );
  runtime.control(cancelled.taskId, "cancel");
  await page.locator(".work-notice.cancelled").waitFor();
  await progress.locator(".work-progress-row").last().scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(directory, "narrow-working.png") });

  // Freeze an already-fetched /state reply, then complete work while that
  // reload is in flight. The next SSE event must trigger a follow-up reload.
  const responseGate = gate(),
    captured = gate();
  let intercepted = false;
  await page.route(/\/api\/(?:run\/[^/]+\/)?state$/, async (route) => {
    if (intercepted) return route.continue();
    intercepted = true;
    const response = await route.fetch();
    captured.release();
    await responseGate.promise;
    await route.fulfill({ response });
  });
  runtime.changed();
  await captured.promise;
  writerGate.release();
  readerGate.release();
  externalGate.release();
  agentGate.release();
  await Promise.all(runs);
  await run(root.id);
  responseGate.release();
  await page
    .locator(".message.assistant")
    .filter({ hasText: "全部汇总完成" })
    .waitFor({ timeout: 8000 });
  await page.waitForFunction(
    () =>
      !document.querySelector(
        ".work-progress-row.running, .work-progress-row.waiting_children",
      ),
    null,
    { timeout: 8000 },
  );
  assert.equal(store.get("tasks", root.id).status, "completed");
  assert.equal(
    await page.locator('.work-notice[data-stage="collected"]').count(),
    6,
  );
  const writerReceipt = page
    .locator('.work-notice[data-stage="collected"]')
    .filter({ hasText: "写作助手" });
  assert.match(await writerReceipt.textContent(), /1 个交付文件/);
  await writerReceipt
    .getByRole("button", { name: "查看", exact: true })
    .click();
  await page.getByRole("heading", { name: "交付文件", exact: true }).waitFor();
  const file = page
    .locator(".task-deliveries")
    .getByRole("link", { name: /article.md/ });
  const download = await page.request.get(await file.getAttribute("href"));
  assert.equal(download.status(), 200);
  assert.match(await download.text(), /本地测试文章/);
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 980 });
  await page.screenshot({ path: path.join(directory, "group-completed.png") });
  await page
    .locator(".conversation-row")
    .filter({ has: page.getByText(external.name, { exact: true }) })
    .click();
  await page
    .locator(".message.assistant")
    .filter({ hasText: "发布检查完成" })
    .waitFor();
  assert.equal(
    await page.locator('.work-notice[data-stage="collected"]').count(),
    1,
  );
  await page.reload();
  await groupRow().click();
  await expandProgress();
  await page
    .locator(".message.assistant")
    .filter({ hasText: "全部汇总完成" })
    .waitFor();
  assert.equal(
    await page.locator('.work-notice[data-stage="collected"]').count(),
    6,
  );
  assert.equal(await page.locator(".work-progress-row.running").count(), 0);

  // Pause/resume update an already-open detail dialog, and approval remains
  // actionable when the right-hand task panel is hidden.
  await page.setViewportSize({ width: 650, height: 1050 });
  const controlled = runtime.enqueue({
    botId: owner.id,
    conversationId: conversation,
    goal: "暂停与恢复显示测试",
  });
  await page
    .getByRole("button", { name: `查看 ${owner.name} 的任务详情` })
    .click();
  await page.getByRole("button", { name: "暂停", exact: true }).click();
  await page
    .locator(".task-detail-goal")
    .getByText("已暂停", { exact: true })
    .waitFor();
  await page.getByRole("button", { name: "继续执行", exact: true }).click();
  await page
    .locator(".task-detail-goal")
    .getByText("排队中", { exact: true })
    .waitFor();
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  runtime.control(controlled.id, "cancel");
  const approvalBot = runtime.saveBot({ name: "授权测试助手" });
  const originalModel = runtime.complete;
  runtime.complete = async (bot, messages, ...rest) =>
    bot.id === approvalBot.id
      ? messages.some((m) => m.role === "tool")
        ? say("获得授权后保存完成。")
        : call("file_write", {
            path: "approved.md",
            content: "批准后的测试文件",
            expectedHash: "",
          })
      : originalModel(bot, messages, ...rest);
  store.patch("settings", "global", { operationPolicy: "ask_all" });
  const approvalRoot = runtime.enqueue({
    botId: owner.id,
    conversationId: conversation,
    goal: "确认授权操作的聊天展示",
  });
  const approvalTask = runtime.enqueue({
    botId: approvalBot.id,
    conversationId: `bot:${approvalBot.id}`,
    parentId: approvalRoot.id,
    source: "delegation",
    goal: "等待用户授权再保存",
  });
  await run(approvalTask.id);
  await progress.getByText("等待授权", { exact: true }).waitFor();
  const approved = page.waitForResponse(
    (r) => r.url().endsWith("/approval") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "允许本次操作", exact: true }).click();
  assert.equal((await approved).status(), 200);
  await run(approvalTask.id);
  await run(approvalRoot.id);
  await page
    .locator('.work-notice[data-stage="collected"]')
    .filter({ hasText: approvalBot.name })
    .waitFor();
  assert.equal(store.get("tasks", approvalTask.id).status, "completed");
  assert.equal(
    await progress.getByText("等待授权", { exact: true }).count(),
    0,
  );
  assert.deepEqual(errors, []);
  const multiA = runtime.enqueue({
    botId: owner.id,
    conversationId: conversation,
    goal: "多任务 A：只补充这一项",
  });
  const multiB = runtime.enqueue({
    botId: owner.id,
    conversationId: conversation,
    goal: "多任务 B：保持原要求",
  });
  await page.getByLabel("接收者与发送方式", { exact: true }).click();
  const picker = page.getByRole("combobox", {
    name: "选择要补充的任务",
    exact: true,
  });
  await page
    .getByRole("combobox", { name: "发送方式", exact: true })
    .selectOption("steer");
  await picker.waitFor();
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .fill("仅为 A 补充新的要求");
  assert.equal(
    await page
      .getByRole("button", { name: "发送消息", exact: true })
      .isDisabled(),
    true,
  );
  await picker.selectOption(multiA.id);
  const steered = page.waitForResponse(
    (r) => r.url().endsWith("/chat") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  assert.equal((await steered).status(), 200);
  assert.equal(store.get("tasks", multiA.id).steering.length, 1);
  assert.equal(store.get("tasks", multiB.id).steering.length, 0);
  await page.screenshot({
    path: path.join(directory, "same-bot-task-picker.png"),
  });
  writeFileSync(
    path.join(directory, "report.json"),
    JSON.stringify(
      {
        parallelActors: 5,
        inGroup: true,
        crossConversation: true,
        temporaryAgent: true,
        interimReplyIdentity: true,
        failureAndCancelAt800px: true,
        finalEventDuringReload: true,
        artifactDownload: true,
        persistedAfterRefresh: true,
        livePauseResumeAndApprovalAt650px: true,
        sameBotExplicitTaskSelection: true,
        errors,
      },
      null,
      2,
    ),
  );
  console.log(`Chat collaboration UI passed: ${directory}`);
} catch (error) {
  if (page)
    await page
      .screenshot({ path: path.join(directory, "failure.png") })
      .catch(() => {});
  writeFileSync(
    path.join(directory, "failure.json"),
    JSON.stringify(
      {
        message: error.stack,
        tasks: store.all("tasks").map(({ id, botId, status, error }) => ({
          id,
          botId,
          status,
          error,
        })),
        errors,
      },
      null,
      2,
    ),
  );
  throw error;
} finally {
  for (const item of [writerGate, readerGate, externalGate, agentGate])
    item.release();
  await Promise.allSettled(runs);
  await browser?.close();
  await server.close();
  await runtime.close();
  store.close();
  source.closeAllConnections();
  await new Promise((r) => source.close(r));
}
