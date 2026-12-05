import { _electron as electron } from "playwright";
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/workspace-desktop-"));
const first = path.join(directory, "工作区域 A");
const second = path.join(directory, "工作区域 B");
const executablePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : undefined;
const report = {
  directory,
  executable: executablePath || "development",
  checks: [],
  startedAt: new Date().toISOString(),
};
let app, page, baseUrl, token;
const modelServer = http.createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString());
  const goal = input.messages
    .find((message) => message.role === "user")
    .content.split("当前目标：\n")
    .at(-1);
  const message = input.messages.some((entry) => entry.role === "tool")
    ? { role: "assistant", content: "文件已完成" }
    : {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "workspace-write",
            type: "function",
            function: {
              name: "file_write",
              arguments: JSON.stringify({
                path: `${goal}.md`,
                content: `成果 ${goal}`,
                expectedHash: "",
              }),
            },
          },
        ],
      };
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ choices: [{ message }] }));
});
await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
async function launch() {
  app = await electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: ["."] }),
    env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
    timeout: 45000,
  });
  page = await app.firstWindow();
  await page
    .locator(".workspace-onboarding, .app-shell")
    .waitFor({ timeout: 45000 });
  baseUrl = new URL(page.url()).origin;
  const bootstrap = await (await fetch(`${baseUrl}/api/bootstrap`)).json();
  token = bootstrap.token;
  report.version = bootstrap.version;
}
async function api(endpoint, body) {
  const response = await fetch(`${baseUrl}/api/${endpoint}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = await response.json();
  assert.ok(response.ok, JSON.stringify(value));
  return value;
}
const record = (check) => {
  report.checks.push(check);
  console.log(`PASS ${check}`);
};
// Keep Windows dialogs deterministic while exercising the real renderer →
// preload → trusted main-process IPC → backend persistence chain.
async function dialogResult(selected) {
  await app.evaluate(({ dialog }, selected) => {
    globalThis.workspaceDialogCalls ||= [];
    dialog.showOpenDialog = async (_window, options) => {
      globalThis.workspaceDialogCalls.push(options);
      return { canceled: !selected, filePaths: selected ? [selected] : [] };
    };
  }, selected);
}
async function writeThroughBot(bot, name) {
  const task = await api("chat", {
    botId: bot.id,
    conversationId: `bot:${bot.id}`,
    content: name,
  });
  for (let attempt = 0; attempt < 80; attempt++) {
    const detail = await api(`tasks/${task.id}`);
    if (detail.task.status === "completed") {
      for (const call of detail.calls)
        assert.equal(
          Boolean(JSON.parse(call.result).error),
          false,
          call.result,
        );
      return (await api("state")).artifacts.find(
        (artifact) => artifact.taskId === task.id,
      );
    }
    if (detail.task.status === "failed") throw new Error(detail.task.error);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("Workspace write did not finish");
}
try {
  await launch();
  await page
    .getByRole("heading", { name: "让 Bot 在这里开始工作", exact: true })
    .waitFor();
  const initialPath = await page
    .getByLabel("Bot 工作区域", { exact: true })
    .inputValue();
  await dialogResult(null);
  await page.getByRole("button", { name: "选择文件夹", exact: true }).click();
  await page
    .getByRole("button", { name: "保存并进入工作台", exact: true })
    .waitFor();
  assert.equal(
    await page.getByLabel("Bot 工作区域", { exact: true }).inputValue(),
    initialPath,
  );
  await dialogResult(first);
  await page.getByRole("button", { name: "选择文件夹", exact: true }).click();
  await page.waitForFunction(
    (expected) =>
      document.querySelector("#workspace-directory")?.value === expected,
    first,
  );
  await page.screenshot({
    path: "test-output/workspace-desktop-onboarding.png",
    fullPage: true,
  });
  const nativeCalls = await app.evaluate(() => globalThis.workspaceDialogCalls);
  assert.equal(nativeCalls.length, 2);
  assert.ok(nativeCalls[1].properties.includes("openDirectory"));
  await page
    .getByRole("button", { name: "保存并进入工作台", exact: true })
    .click();
  await page.getByText("把目标交给小易").waitFor();
  assert.ok(existsSync(first));
  assert.equal((await api("state")).settings.workspace, first);
  record(
    "first launch requires workspace selection; native picker IPC and cancel work",
  );
  const original = (await api("state")).bots[0];
  const bot = await api("bots", {
    id: original.id,
    provider: "custom",
    model: "workspace-fixture",
    baseUrl: `http://127.0.0.1:${modelServer.address().port}/v1`,
  });
  const oldArtifact = await writeThroughBot(bot, "first");
  assert.equal(
    readFileSync(path.join(first, "first.md"), "utf8"),
    "成果 first",
  );
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  await app.evaluate(({ shell }) => {
    shell.openPath = async (directory) => {
      globalThis.openedWorkspace = directory;
      return "";
    };
  });
  await page.getByRole("button", { name: "打开文件夹", exact: true }).click();
  for (
    let attempt = 0;
    attempt < 100 && !(await app.evaluate(() => globalThis.openedWorkspace));
    attempt++
  )
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await app.evaluate(() => globalThis.openedWorkspace), first);
  await page.getByRole("button", { name: "更改工作区域", exact: true }).click();
  await dialogResult(second);
  let dialog = page.getByRole("dialog", { name: "更改工作区域", exact: true });
  await dialog.getByRole("button", { name: "选择文件夹", exact: true }).click();
  await page.waitForFunction(
    (expected) =>
      document.querySelector("#workspace-directory")?.value === expected,
    second,
  );
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal((await api("state")).settings.workspace, first);
  await page.getByRole("button", { name: "更改工作区域", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "更改工作区域", exact: true });
  await dialog.getByRole("button", { name: "选择文件夹", exact: true }).click();
  await page.waitForFunction(
    (expected) =>
      document.querySelector("#workspace-directory")?.value === expected,
    second,
  );
  await page.screenshot({
    path: "test-output/workspace-change.png",
    fullPage: true,
  });
  await dialog
    .getByRole("button", { name: "保存工作区域", exact: true })
    .click();
  await dialog.waitFor({ state: "hidden" });
  await writeThroughBot(bot, "second");
  assert.equal(
    readFileSync(path.join(second, "second.md"), "utf8"),
    "成果 second",
  );
  assert.equal(existsSync(path.join(first, "second.md")), false);
  const oldResponse = await fetch(`${baseUrl}/api/artifact/${oldArtifact.id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(await oldResponse.text(), "成果 first");
  record(
    "settings can open/change workspace; cancel preserves old choice; files switch and old results remain readable",
  );
  await app.close();
  app = null;
  await launch();
  await page.locator(".app-shell").waitFor();
  assert.equal(await page.locator(".workspace-onboarding").count(), 0);
  assert.equal((await api("state")).settings.workspace, second);
  await writeThroughBot(bot, "after-restart");
  assert.ok(existsSync(path.join(second, "after-restart.md")));
  record(
    "restart restores selected workspace without repeating onboarding and writes into the saved location",
  );
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.error = String(error.stack || error);
  throw error;
} finally {
  await app?.close();
  modelServer.closeAllConnections();
  await new Promise((resolve) => modelServer.close(resolve));
  report.finishedAt = new Date().toISOString();
  writeFileSync(
    "test-output/workspace-desktop-report.json",
    JSON.stringify(report, null, 2),
  );
}
