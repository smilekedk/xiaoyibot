import { _electron as electron } from "playwright";
import http from "node:http";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { evidenceMessages } from "../test/model-evidence.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/task-flow-ui-"));
let clicks = 0,
  modelRequests = 0;
const errors = [];
const call = (name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: `flow-${modelRequests}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
const fixture = http.createServer(async (req, res) => {
  if (req.url === "/hit") {
    clicks++;
    return res.end("ok");
  }
  if (!req.url.startsWith("/v1/")) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.end(
      '<h1>任务页面</h1><button id="first" onclick="fetch(\'/hit\')">步骤一</button><button id="second" onclick="fetch(\'/hit\')">步骤二</button>',
    );
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw),
    messages = evidenceMessages(body.messages);
  const calls = messages.flatMap((m) => m.tool_calls || []);
  const events = messages
    .filter((m) => m.role === "tool")
    .map((m) => ({
      name: calls.find((c) => c.id === m.tool_call_id)?.function.name,
      result: JSON.parse(m.content),
    }));
  modelRequests++;
  const reads = events.filter((e) => e.name === "file_read").length;
  const opened = events.find((e) => e.name === "browser_open");
  const actions = events.filter((e) => e.name === "browser_action");
  let message;
  if (reads < 3) message = call("file_read", { path: `part-${reads}.txt` });
  else if (!opened)
    message = call("browser_open", {
      url: `http://127.0.0.1:${fixture.address().port}/page`,
    });
  else if (actions.length < 2)
    message = call("browser_action", {
      pageId: opened.result.pageId,
      actions: [
        {
          kind: "click",
          target: actions.length ? "#second" : "#first",
          value: "",
        },
      ],
    });
  else
    message = {
      role: "assistant",
      content: "资料已读取，两个页面步骤已处理，任务完成。",
    };
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      choices: [
        { message, finish_reason: message.tool_calls ? "tool_calls" : "stop" },
      ],
    }),
  );
});
await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "work"),
});
const bot = runtime.saveBot({
  id: store.all("bots")[0].id,
  name: "连续任务验收",
  provider: "custom",
  baseUrl: `http://127.0.0.1:${fixture.address().port}/v1`,
  model: "flow-fixture",
  reasoningProtocol: "none",
  maxSteps: 2,
  autoContinue: true,
  maxAutoRounds: 5,
  permissions: { browser: "ask" },
});
for (let i = 0; i < 3; i++)
  writeFileSync(path.join(runtime.workspace, `part-${i}.txt`), `资料 ${i}`);
store.patch("settings", "global", {
  allowLocalNetwork: true,
  operationPolicy: "balanced",
});
await runtime.close();
store.close();
const executablePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : undefined;
let app, page;
const attach = async () => {
  app = await electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: ["."] }),
    env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
    timeout: 45000,
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(25000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.getByLabel("给 Bot 发消息", { exact: true }).waitFor();
};
try {
  await attach();
  const input = page.getByLabel("给 Bot 发消息", { exact: true });
  await input.fill("读取三份资料，然后完成页面里的两个步骤。");
  await input.press("Enter");
  const card = page.locator(".approval-card").filter({
    has: page.getByRole("heading", { name: "操作网站页面", exact: true }),
  });
  await card.waitFor();
  await page.getByRole("button", { name: "展开工作进度", exact: true }).click();
  await page.getByRole("button", { name: "执行记录", exact: true }).click();
  await page.locator(".work-progress-log").first().waitFor();
  assert.ok(
    (await page.locator(".work-notice-copy").allTextContents()).some((text) =>
      /自动续接/.test(text),
    ),
  );
  assert.ok(
    (await page.locator(".work-notice-copy").allTextContents()).some((text) =>
      /需要你批准操作网页/.test(text),
    ),
  );
  const scope = card.getByRole("checkbox");
  await page.getByRole("button", { name: "收起工作进度", exact: true }).click();
  assert.equal(await scope.isChecked(), false);
  assert.match(
    await card.innerText(),
    /修改和删除.*不包含文件上传、终端或其他网站/s,
  );
  await card.screenshot({ path: path.join(directory, "site-scope.png") });
  await scope.check();
  assert.match(await card.innerText(), /本次确认还会允许此 Bot/);
  assert.doesNotMatch(await card.innerText(), /仅允许这一次操作/);
  await card.screenshot({
    path: path.join(directory, "site-scope-selected.png"),
  });
  await card
    .getByRole("button", { name: "允许本任务的网站操作", exact: true })
    .click();
  await page
    .getByRole("region", { name: "聊天区域" })
    .getByText("资料已读取，两个页面步骤已处理，任务完成。", { exact: true })
    .waitFor();
  assert.equal(clicks, 2);
  assert.equal(await page.locator(".approval-card").count(), 0);
  await page.screenshot({
    path: path.join(directory, "completed.png"),
    fullPage: true,
  });
  const before = modelRequests;
  await page.reload();
  await page
    .getByRole("region", { name: "聊天区域" })
    .getByText("资料已读取，两个页面步骤已处理，任务完成。", { exact: true })
    .waitFor();
  await app.close();
  app = null;
  await attach();
  await page
    .getByRole("region", { name: "聊天区域" })
    .getByText("资料已读取，两个页面步骤已处理，任务完成。", { exact: true })
    .waitFor();
  assert.equal(modelRequests, before);
  assert.equal(clicks, 2);
  assert.deepEqual(errors, []);
  const report = {
    directory,
    packaged: Boolean(executablePath),
    passed: true,
    automaticRounds: true,
    visibleProgress: true,
    explicitScopeUncheckedByDefault: true,
    oneApprovalForTwoActions: true,
    refreshAndRestartNoReplay: true,
    clicks,
    modelRequests,
    errors,
  };
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} catch (error) {
  await page
    ?.screenshot({ path: path.join(directory, "failure.png"), fullPage: true })
    .catch(() => {});
  throw error;
} finally {
  await app?.close();
  fixture.closeAllConnections();
  await new Promise((resolve) => fixture.close(resolve));
}
