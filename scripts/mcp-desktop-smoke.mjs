import { _electron as electron } from "playwright";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/mcp-desktop-"));
const executablePath = process.argv[2] ? path.resolve(process.argv[2]) : null;
let serviceId,
  calls = 0,
  app,
  page;
const errors = [];
const model = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  calls++;
  const result = body.messages.find((m) => m.role === "tool");
  const message = result
    ? { role: "assistant", content: `MCP 已完成：${result.content}` }
    : {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "mcp-native-once",
            type: "function",
            function: {
              name: "mcp_call",
              arguments: JSON.stringify({
                serverId: serviceId,
                tool: "echo",
                arguments: { text: "NATIVE_MCP_RESULT" },
              }),
            },
          },
        ],
      };
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      choices: [{ finish_reason: result ? "stop" : "tool_calls", message }],
    }),
  );
});
await new Promise((r) => model.listen(0, "127.0.0.1", r));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "work"),
});
const bot = runtime.saveBot({
  id: store.all("bots")[0].id,
  name: "MCP 桌面测试",
  provider: "custom",
  baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
  model: "mcp-fixture",
});
await runtime.close();
store.close();
const api = (route, body) =>
  page.evaluate(
    async ({ route, body }) => {
      const { token } = await (await fetch("/api/bootstrap")).json();
      const response = await fetch(`/api/${route}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(result));
      return result;
    },
    { route, body },
  );
try {
  app = await electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: ["."] }),
    env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
    timeout: 45000,
  });
  page = await app.firstWindow();
  page.on("pageerror", (e) => errors.push(e.message));
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .waitFor({ timeout: 45000 });
  const config = await api("mcp", {
    name: "内置 Node MCP",
    transport: "stdio",
    command: "node",
    args: [path.resolve("test/mcp-server-fixture.mjs")],
    secrets: { TEST_MCP_SECRET: "native-private-test-value" },
  });
  serviceId = config.id;
  assert.equal((await api("mcp-test", { id: serviceId })).toolCount, 1);
  await api("bots", { id: bot.id, mcpServerIds: [serviceId] });
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .fill("运行本地 MCP 测试工具一次");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.locator(".approval-card").waitFor();
  const state = await api("state"),
    approval = state.approvals.find((a) => a.status === "pending");
  assert.equal(approval.name, "mcp_call");
  await api("approval", { id: approval.id, approved: true });
  await page
    .locator(".message.assistant")
    .filter({ hasText: "NATIVE_MCP_RESULT" })
    .waitFor({ timeout: 20000 });
  const after = await api("state");
  assert.equal(after.tasks[0].status, "completed");
  const messages = await api(
    `messages?conversation=${encodeURIComponent(`bot:${bot.id}`)}`,
  );
  assert.ok(
    !JSON.stringify([...messages, after]).includes("native-private-test-value"),
  );
  assert.equal(calls, 2);
  assert.deepEqual(errors, []);
  const report = {
    directory,
    packaged: Boolean(executablePath),
    passed: true,
    builtinNodeStdio: true,
    explicitApproval: true,
    secretRedacted: true,
    modelCalls: calls,
    errors,
  };
  writeFileSync(
    path.join(directory, "report.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} finally {
  await app?.close();
  model.closeAllConnections();
  await new Promise((r) => model.close(r));
}
