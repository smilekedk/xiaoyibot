import { _electron as electron } from "playwright";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Store } from "../server/store.mjs";
import { Runtime } from "../server/runtime.mjs";
import { Vault } from "../server/vault.mjs";
import { serve } from "../server/http.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/cloud-desktop-"));
const remoteDirectory = path.join(directory, "remote");
const localStore = new Store(path.join(directory, "data"));
const localRuntime = new Runtime(localStore, new Vault(localStore.directory), {
  autostart: false,
  workspace: path.join(directory, "local-workspace"),
});
const localBot = localStore.all("bots")[0];
await localRuntime.close();
localStore.close();
const remoteStore = new Store(remoteDirectory);
const token = randomBytes(32).toString("base64url");
let release,
  reached,
  modelCalls = 0;
const gate = new Promise((r) => {
  release = r;
});
const ready = new Promise((r) => {
  reached = r;
});
const remoteRuntime = new Runtime(
  remoteStore,
  new Vault(remoteDirectory, { masterKey: randomBytes(32).toString("hex") }),
  {
    executionMode: "cloud",
    workspace: path.join(remoteDirectory, "workspace"),
    complete: async () => {
      modelCalls++;
      if (modelCalls === 1) {
        reached();
        await gate;
        return {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "cloud-file",
              type: "function",
              function: {
                name: "file_write",
                arguments: JSON.stringify({
                  path: "cloud-result.txt",
                  content: "CLIENT_CLOSED_SERVER_CONTINUED",
                  expectedHash: "",
                }),
              },
            },
          ],
        };
      }
      return {
        role: "assistant",
        content: "云端任务在客户端退出后完成，成果已保存。",
      };
    },
  },
);
remoteRuntime.saveBot({
  id: remoteStore.all("bots")[0].id,
  name: "云端验证 Bot",
});
const remote = await serve(remoteRuntime, {
  port: 0,
  mode: "cloud",
  token,
  publicOrigin: "https://cloud.test",
});
const executablePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : undefined;
const launch = () =>
  electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: ["."] }),
    env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
    timeout: 45000,
  });
let app,
  serverClosed = false;
const errors = [];
try {
  app = await launch();
  let page = await app.firstWindow();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  await page
    .getByRole("button", { name: "保存服务器配置", exact: true })
    .click();
  await page
    .getByText("配置已保存。未切换运行环境，稍后可测试并连接。", {
      exact: true,
    })
    .waitFor();
  await page.getByLabel("服务器地址", { exact: true }).fill(remote.url);
  await page.getByLabel("服务器连接密钥", { exact: true }).fill(token);
  await page
    .getByRole("button", { name: "保存服务器配置", exact: true })
    .click();
  await page.getByLabel("服务器连接密钥", { exact: true }).waitFor();
  await page.getByRole("button", { name: /云端运行/ }).click();
  await page.getByText("云端执行器在线", { exact: false }).waitFor();
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  assert.equal(
    await page.getByRole("button", { name: "打开文件夹", exact: true }).count(),
    0,
  );
  await page
    .getByLabel("统一授权模式", { exact: true })
    .selectOption("workspace_auto");
  for (
    let i = 0;
    i < 40 &&
    remoteStore.get("settings", "global").operationPolicy !== "workspace_auto";
    i++
  )
    await new Promise((r) => setTimeout(r, 50));
  assert.equal(
    remoteStore.get("settings", "global").operationPolicy,
    "workspace_auto",
  );
  await page.getByRole("button", { name: "更改工作区域", exact: true }).click();
  assert.equal(
    await page.getByRole("button", { name: "选择文件夹", exact: true }).count(),
    0,
  );
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "取消", exact: true })
    .click();
  await page.locator(".bot-list .bot-nav").first().click();
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .fill("客户端退出后继续云端任务");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await ready;
  await app.close();
  app = null;
  release();
  for (
    let i = 0;
    i < 200 && remoteStore.all("tasks")[0]?.status !== "completed";
    i++
  )
    await new Promise((r) => setTimeout(r, 50));
  assert.equal(remoteStore.all("tasks")[0]?.status, "completed");
  assert.equal(
    readFileSync(
      path.join(remoteRuntime.workspace, "cloud-result.txt"),
      "utf8",
    ),
    "CLIENT_CLOSED_SERVER_CONTINUED",
  );
  assert.equal(
    existsSync(path.join(directory, "local-workspace", "cloud-result.txt")),
    false,
  );
  app = await launch();
  page = await app.firstWindow();
  await page
    .locator(".message-scroll")
    .getByText("云端任务在客户端退出后完成，成果已保存。", { exact: true })
    .waitFor();
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  await page.screenshot({
    path: path.join(directory, "cloud-mode.png"),
    fullPage: true,
  });
  await remote.close();
  await remoteRuntime.close();
  remoteStore.close();
  serverClosed = true;
  await page.route("**/api/bootstrap", async (route) => {
    await new Promise((r) => setTimeout(r, 500));
    await route.continue();
  });
  await page.reload();
  await page.getByRole("button", { name: "运行模式", exact: true }).click();
  await page.getByRole("button", { name: /本地运行.*使用这台电脑/ }).click();
  await page.getByText("本地执行器在线", { exact: false }).waitFor();
  const localState = await page.evaluate(async () => {
    const b = await (await fetch("/api/bootstrap")).json();
    return (
      await fetch("/api/state", {
        headers: { Authorization: `Bearer ${b.token}` },
      })
    ).json();
  });
  assert.equal(localState.bots[0].id, localBot.id);
  assert.equal(localState.tasks.length, 0);
  assert.equal(localState.settings.operationPolicy, undefined);
  assert.deepEqual(errors, []);
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(
      {
        localBotPreserved: true,
        remoteFinishedWhileClientClosed: true,
        offlineReturnToLocal: true,
        localTaskCount: 0,
        modelCalls,
        errors,
      },
      null,
      2,
    ),
  );
  console.log(
    `Cloud desktop passed: deferred setup, authenticated mode switch, server-only workspace, work continues after client exit, restart and offline return to unchanged local data. ${directory}`,
  );
} finally {
  release();
  await app?.close().catch(() => {});
  if (!serverClosed) {
    await remote.close();
    await remoteRuntime.close();
    remoteStore.close();
  }
}
