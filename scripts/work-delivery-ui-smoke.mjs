import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { chromium } from "playwright";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/work-delivery-ui-"));
const store = new Store(path.join(directory, "data"));
let runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "work"),
  complete: async () => ({
    role: "assistant",
    content:
      "阶段成果：已有选题 A 和原文出处，可以开始写作。日期还需补核，当前尚未发布文章。",
  }),
});
const owner = runtime.saveBot({ id: store.all("bots")[0].id, name: "统筹" }),
  worker = runtime.saveBot({ name: "选题助手" });
const group = runtime.saveGroup({
  name: "交付接力测试组",
  members: [owner.id, worker.id],
  leaderId: owner.id,
});
const root = runtime.enqueue({
  botId: owner.id,
  conversationId: `group:${group.id}`,
  goal: "先完成一篇经过核对的文章，再扩大数量。",
});
const work = runtime.enqueue({
  botId: worker.id,
  parentId: root.id,
  source: "delegation",
  goal: "提供第一篇的可用材料",
});
const execute = (task, name, args, id) =>
  runtime
    .executeCall(
      store.get("tasks", task.id),
      runtime.getBot(task.botId),
      { id, function: { name, arguments: JSON.stringify(args) } },
      new AbortController().signal,
    )
    .then(JSON.parse);
await execute(
  root,
  "send_task_message",
  {
    taskId: work.id,
    content: "请先交回选题 A，只补日期这个缺口，不必等待其他候选。",
  },
  "message",
);
store.patch("tasks", work.id, { deliveryFlow: { queries: 24 } });
await runtime.run(work.id, new AbortController().signal);
assert.equal(store.get("tasks", work.id).pauseReason, "handoff");
for (let i = 0; i < 22; i++)
  runtime.issues.report(work, {
    category: "external",
    title: `网页来源异常 ${i + 1}`,
    observed: "返回页面与查询题目不符。",
    expected: "提供相符的原始资料。",
    suggestion: "先交付已核实内容，改用明确的原文地址。",
  });
runtime.issues.report(root, {
  category: "workflow",
  title: "主任务交接建议",
  observed: "可用部分可以先交给写作。",
  suggestion: "不等待全部选题完成。",
});
let server = await serve(runtime, { port: 0 }),
  browser;
const errors = [];
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({
    viewport: { width: 1365, height: 980 },
  });
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(server.url);
  const openGroup = () =>
    page.locator(".conversation-row").filter({ hasText: group.name }).click();
  await openGroup();
  await page.locator('[data-stage="message_read"]').waitFor();
  assert.match(
    await page.locator('[data-stage="message"]').textContent(),
    /统筹 已发消息给 选题助手/,
  );
  assert.match(
    await page.locator('[data-stage="message_read"]').textContent(),
    /选题助手 已读取 统筹 的消息/,
  );
  await page.screenshot({
    path: path.join(directory, "collaboration-receipts.png"),
  });
  await page
    .locator('[data-stage="message"]')
    .getByRole("button", { name: "查看", exact: true })
    .click();
  await page.getByRole("heading", { name: "任务详情", exact: true }).waitFor();
  const modal = page.locator(".modal");
  await modal.getByText("等待主 Bot 安排", { exact: true }).waitFor();
  await modal.locator(".stage-delivery > summary").click();
  await modal
    .locator(".stage-delivery")
    .filter({ hasText: /选题 A.*尚未发布/s })
    .waitFor();
  assert.match(
    await modal.locator(".stage-delivery").textContent(),
    /选题 A.*尚未发布/s,
  );
  await modal.locator(".runtime-issues > summary").click();
  await modal.getByText("共 23 项", { exact: false }).waitFor();
  assert.equal(await modal.locator(".runtime-issue").count(), 20);
  await modal.getByRole("button", { name: "下一页", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll(".modal .runtime-issue").length === 3,
  );
  await modal.getByRole("button", { name: "上一页", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll(".modal .runtime-issue").length === 20,
  );
  const downloadPromise = page.waitForEvent("download");
  await modal.getByRole("button", { name: "导出全部筛选结果" }).click();
  await (
    await downloadPromise
  ).saveAs(path.join(directory, "exported-issues.json"));
  const exported = JSON.parse(
    readFileSync(path.join(directory, "exported-issues.json"), "utf8"),
  );
  assert.equal(exported.total, 23);
  assert.equal(new Set(exported.items.map((i) => i.id)).size, 23);
  await modal
    .locator(".runtime-issues")
    .screenshot({ path: path.join(directory, "runtime-issues.png") });
  const messageCount = store.all("teamMessages").length,
    stageId = store.get("tasks", work.id).stageDelivery.id;
  await page.reload();
  await openGroup();
  await page.locator('[data-stage="message_read"]').waitFor();
  assert.equal(store.all("teamMessages").length, messageCount);
  await server.close();
  await runtime.close();
  runtime = new Runtime(store, new Vault(store.directory), {
    autostart: false,
  });
  server = await serve(runtime, { port: 0 });
  await page.goto(server.url);
  await openGroup();
  await page.locator('[data-stage="message_read"]').waitFor();
  assert.equal(store.get("tasks", work.id).stageDelivery.id, stageId);
  assert.equal(store.get("tasks", work.id).pauseReason, "handoff");
  assert.equal(
    store
      .messages(work.conversationId)
      .filter((m) => m.handoff?.stage === "message_read").length,
    1,
  );
  await page.setViewportSize({ width: 800, height: 980 });
  await page.screenshot({
    path: path.join(directory, "narrow-collaboration.png"),
  });
  assert.deepEqual(errors, []);
  const result = {
    passed: true,
    directory,
    errors,
    sentAndReadReceipts: true,
    exactTargetTask: true,
    stageIsNotCompletion: true,
    issuePaginationAndExport: true,
    refreshAndRestartNoReplay: true,
  };
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} finally {
  await browser?.close();
  await server.close();
  await runtime.close();
  store.close();
}
