import { chromium } from "playwright";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(
  path.resolve("test-output/delegation-control-ui-"),
);
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(
  store,
  new Vault(store.directory, { masterKey: "62".repeat(32) }),
  { autostart: false, workspace: path.join(directory, "work") },
);
const owner = runtime.saveBot({
  id: store.all("bots")[0].id,
  name: "任务主管",
});
const worker = runtime.saveBot({ name: "配图成员" });
let cancellationStep = 0,
  callNumber = 0,
  aborted = false;
const call = (name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: `ui-control-${callNumber++}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
runtime.complete = async (bot, messages, _tools, _key, signal) => {
  if (bot.id === worker.id) {
    await new Promise((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          resolve();
        },
        { once: true },
      );
    });
    return { role: "assistant", content: "LATE_REPLY_MUST_NOT_APPEAR" };
  }
  const child = store.all("tasks").find((task) => task.botId === worker.id);
  if (
    messages.some(
      (m) => m.role === "user" && String(m.content).includes("取消配图任务"),
    )
  ) {
    if (cancellationStep++ === 0)
      return call("list_delegated_tasks", { botId: worker.id });
    if (cancellationStep === 2)
      return call("control_delegated_task", {
        taskId: child.id,
        action: "cancel",
      });
    return {
      role: "assistant",
      content: "已取消配图成员的这项工作，其他任务不受影响。",
    };
  }
  if (!child)
    return call("delegate_task", { botId: worker.id, task: "为文章生成配图" });
  return call("wait_for_tasks", { taskIds: [child.id] });
};
const app = await serve(runtime, { port: 0 });
const timer = setInterval(() => runtime.tick(), 30);
let browser, page;
const errors = [];
try {
  try {
    browser = await chromium.launch({ channel: "msedge", headless: true });
  } catch {
    browser = await chromium.launch({ channel: "chrome", headless: true });
  }
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(15000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(app.url);
  const input = page.getByLabel("给 Bot 发消息", { exact: true });
  await input.fill("请给配图成员派活，为文章生成配图");
  await input.press("Enter");
  await page.getByText("等待 配图成员 交回", { exact: true }).first().waitFor();
  await input.fill("取消配图任务，其他工作保留");
  await input.press("Enter");
  await page
    .getByRole("region", { name: "聊天区域" })
    .getByText("已取消配图成员的这项工作，其他任务不受影响。", { exact: true })
    .waitFor();
  const child = store.all("tasks").find((task) => task.botId === worker.id);
  assert.equal(child.status, "cancelled");
  assert.equal(aborted, true);
  assert.ok(
    store
      .messages(`bot:${owner.id}`)
      .some((m) => m.taskId === child.id && m.taskStatus === "cancelled"),
  );
  await page.getByTitle("配图成员", { exact: true }).click();
  await page.getByText("配图成员 已取消", { exact: true }).waitFor();
  await page.reload();
  await page.getByLabel("给 Bot 发消息", { exact: true }).waitFor();
  await page.getByTitle("配图成员", { exact: true }).click();
  await page.getByText("配图成员 已取消", { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(), /LATE_REPLY/);
  assert.deepEqual(errors, []);
  await page.screenshot({ path: path.join(directory, "cancelled-member.png") });
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(
      {
        assignedFromChat: true,
        cancelledByMainBot: true,
        workerAborted: aborted,
        statusInBothChats: true,
        refreshPreserved: true,
        errors,
      },
      null,
      2,
    ),
  );
  console.log(`Delegation control UI passed: ${directory}`);
} catch (error) {
  await page
    ?.screenshot({ path: path.join(directory, "failure.png") })
    .catch(() => {});
  throw error;
} finally {
  clearInterval(timer);
  await runtime.close();
  await browser?.close();
  await app.close();
  store.close();
}
