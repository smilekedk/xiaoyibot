import { _electron as electron } from "playwright";
import http from "node:http";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/output-recovery-ui-"));
const requests = [],
  errors = [];
let held,
  resumed = false;
const fixture = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  requests.push(body);
  const tool = (file) => ({
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "write",
        type: "function",
        function: {
          name: "file_write",
          arguments: JSON.stringify({
            path: file,
            content: "完整成果只写一次",
            expectedHash: "",
          }),
        },
      },
    ],
  });
  const send = (message, finish_reason) => {
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [{ message, finish_reason }],
        usage: {
          prompt_tokens: 500,
          completion_tokens: finish_reason === "length" ? 131072 : 40,
        },
      }),
    );
  };
  if (requests.length === 1)
    return send(
      {
        ...tool("incomplete.txt"),
        content: "不完整回复",
        reasoning_content: "截断思考",
        tool_calls: [
          ...tool("incomplete.txt").tool_calls,
          {
            id: "half",
            type: "function",
            function: { name: "file_delete", arguments: '{"path":' },
          },
        ],
      },
      "length",
    );
  if (!resumed) {
    held = res;
    return;
  }
  const done = body.messages.some(
    (m) => m.role === "tool" && m.content.includes("complete.txt"),
  );
  if (!done) return send(tool("complete.txt"), "tool_calls");
  send({ role: "assistant", content: "已自动恢复，完整成果已交付。" }, "stop");
});
await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "work"),
});
runtime.saveBot({
  id: store.all("bots")[0].id,
  name: "输出恢复验收",
  provider: "custom",
  baseUrl: `http://127.0.0.1:${fixture.address().port}/v1`,
  model: "output-fixture",
  maxOutputTokens: 131072,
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
const showLogs = async () => {
  await page.getByRole("button", { name: "展开工作进度", exact: true }).click();
  await page.getByRole("button", { name: "执行记录", exact: true }).click();
};
try {
  await attach();
  const input = page.getByLabel("给 Bot 发消息", { exact: true });
  await input.fill("把完整结果写入文件并汇报。");
  await input.press("Enter");
  const deadline = Date.now() + 10000;
  while (!held) {
    assert.ok(Date.now() < deadline);
    await new Promise((r) => setTimeout(r, 30));
  }
  await showLogs();
  await page.getByText(/回复达到长度限制，正在自动恢复/).waitFor();
  assert.equal(existsSync(path.join(directory, "work/incomplete.txt")), false);
  await page.screenshot({
    path: path.join(directory, "automatic-recovery.png"),
    fullPage: true,
  });
  await page.reload();
  await showLogs();
  await page.getByText(/回复达到长度限制，正在自动恢复/).waitFor();
  await app.close();
  app = null;
  resumed = true;
  held.destroy();
  await attach();
  await page
    .getByRole("region", { name: "聊天区域" })
    .getByText("已自动恢复，完整成果已交付。", { exact: true })
    .waitFor();
  assert.equal(
    readFileSync(path.join(directory, "work/complete.txt"), "utf8"),
    "完整成果只写一次",
  );
  assert.equal(existsSync(path.join(directory, "work/incomplete.txt")), false);
  assert.ok(requests.every((r) => r.max_tokens === 131072));
  await page.screenshot({
    path: path.join(directory, "completed.png"),
    fullPage: true,
  });
  await showLogs();
  await page
    .locator(".work-progress-log")
    .getByRole("button", { name: "查看", exact: true })
    .first()
    .click();
  const details = page.getByRole("dialog", { name: "任务详情", exact: true });
  await details
    .getByText(/最近实际输出 40 Token \/ 输出上限 131,072 Token/)
    .waitFor();
  await details.getByRole("button", { name: "关闭", exact: true }).click();
  await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
  await page.getByText("工具权限与高级设置", { exact: true }).click();
  const mode = page.getByLabel("单次输出长度", { exact: true });
  assert.equal(await mode.inputValue(), "custom");
  assert.equal(
    await page
      .getByLabel("自定义输出上限（Token）", { exact: true })
      .inputValue(),
    "131072",
  );
  await mode.selectOption("model");
  await page.getByText(/此模型或 API 通道的上限尚未核实/).waitFor();
  await mode.selectOption("custom");
  await page
    .getByLabel("自定义输出上限（Token）", { exact: true })
    .fill("262144");
  await page.getByRole("button", { name: "保存 Bot", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await app.close();
  app = null;
  const verified = new Store(path.join(directory, "data"));
  try {
    const task = verified.all("tasks")[0];
    assert.equal(task.status, "completed");
    assert.equal(
      verified.calls(task.id).filter((c) => c.name === "file_write").length,
      1,
    );
    assert.equal(verified.all("bots")[0].maxOutputTokens, 262144);
  } finally {
    verified.close();
  }
  assert.deepEqual(errors, []);
  const report = {
    directory,
    passed: true,
    packaged: Boolean(executablePath),
    automaticRecovery: true,
    visibleProgress: true,
    partialCallsNeverExecuted: true,
    refreshAndRestartNoReplay: true,
    largeOutputSettingSaved: true,
    requests: requests.length,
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
