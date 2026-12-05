import { _electron as electron } from "playwright";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { agentState } from "./agent-ui-checks.mjs";
import { requestCharacters } from "../server/context.mjs";

const say = (content) => ({ role: "assistant", content });
const call = (name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: "context-fixture",
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
const summary =
  "已回读早期证据 CONTEXT_PROOF_318；保留补充要求 CHANGE_91；长任务完成。";
let requests = 0,
  held,
  reached;
const gate = new Promise((resolve) => {
  reached = resolve;
});
const failures = [];
const provider = http.createServer(async (request, response) => {
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    assert.ok(requestCharacters(input.messages, input.tools) <= 60000);
    const step = requests++;
    let message;
    if (step === 0)
      message = call("context_checkpoint", {
        content: "PHASE_6：研究进行中，需要保留所有资料来源，尚未发布。",
      });
    else if (step === 1)
      message = call("file_read", { path: "early.txt", limit: 20000 });
    else if (step === 25) {
      held = response;
      reached();
      return;
    } else if (step === 20 || step === 35)
      message = call("submit_work", {
        content: `阶段 ${step}：已整理当前分页资料，待从早期原始回执核对关键事实；尚未发布。`,
      });
    else if (step === 46)
      message = call("history_search", {
        query: "CONTEXT_PROOF_318",
        scope: "task",
      });
    else if (step === 47) {
      const result = JSON.parse(input.messages.at(-1).content);
      const found = result.entries.find((entry) => entry.role === "tool");
      assert.ok(found);
      message = call("history_read", { ref: found.ref, offset: found.offset });
    } else if (step === 48) {
      assert.match(
        JSON.parse(input.messages.at(-1).content).content,
        /CONTEXT_PROOF_318/,
      );
      message = say(summary);
    } else if (step === 49) {
      message = {
        ...call("file_write", {
          path: "should-never-write.txt",
          content: "不应写入",
          expectedHash: "",
        }),
        content: "本次输出未完成。",
      };
    } else if (step === 50) message = say("截断测试已安全恢复。");
    else
      message = call("file_read", {
        path: "filler.txt",
        offset: step * 15000,
        limit: 15000,
      });
    if (step > 25 && step <= 48) {
      assert.match(
        input.messages
          .filter((m) => m.role === "system")
          .map((m) => m.content)
          .join("\n"),
        /PHASE_6/,
      );
      assert.ok(
        input.messages.some(
          (m) => m.role === "user" && m.content.includes("CHANGE_91"),
        ),
      );
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        choices: [
          {
            message,
            finish_reason:
              step === 49
                ? "length"
                : message.tool_calls
                  ? "tool_calls"
                  : "stop",
          },
        ],
        usage: { prompt_tokens: 12001, completion_tokens: 70 },
      }),
    );
  } catch (error) {
    failures.push(error.message);
    response.writeHead(500);
    response.end("fixture error");
    reached();
  }
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/context-desktop-"));
const data = path.join(directory, "data");
const store = new Store(data),
  vault = new Vault(data);
const runtime = new Runtime(store, vault, {
  autostart: false,
  workspace: path.join(directory, "workspace"),
});
runtime.saveBot({
  id: store.all("bots")[0].id,
  model: "local-context-fixture",
  provider: "custom",
  maxSteps: 100,
  autoContinue: false,
  baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
  contextBudget: 60000,
});
writeFileSync(
  path.join(runtime.workspace, "early.txt"),
  "早期材料。".repeat(3500) + "CONTEXT_PROOF_318：证据位于早期长结果末尾。",
);
writeFileSync(
  path.join(runtime.workspace, "filler.txt"),
  "过程中产生的普通资料。".repeat(100000),
);
await runtime.close();
store.close();
const executablePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : undefined;
const launch = () =>
  electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: ["."] }),
    env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
    timeout: 45000,
  });
let app;
try {
  app = await launch();
  let page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .fill("长期研究上下文测试：保留原始目标和证据，完成后汇总。", {
      timeout: 45000,
    });
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const timeout = setTimeout(() => reached(), 45000);
  await gate;
  clearTimeout(timeout);
  assert.ok(
    held,
    `long task did not reach restart point: ${failures.join(";")}`,
  );
  await page.reload();
  const before = await agentState(page);
  assert.ok(before.tasks[0].contextState.compactions > 5);
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .fill("补充要求 CHANGE_91：使用英文，并保留引用。");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page
    .getByText("补充要求 CHANGE_91：使用英文，并保留引用。", { exact: true })
    .first()
    .waitFor();
  const pending = await agentState(page);
  assert.equal(pending.tasks.length, 1);
  assert.equal(pending.tasks[0].pendingSteering, 1);
  await app.close();
  app = null;
  held.end(
    JSON.stringify({ choices: [{ message: say("已退出，此回复不应采纳") }] }),
  );
  held = null;
  app = await launch();
  page = await app.firstWindow();
  page.on("pageerror", (error) => errors.push(error.message));
  await page
    .locator(".message-scroll")
    .getByText(summary, { exact: true })
    .waitFor({ timeout: 45000 });
  const after = await agentState(page);
  assert.equal(after.tasks.length, 1);
  assert.equal(after.tasks[0].id, before.tasks[0].id);
  assert.equal(after.tasks[0].status, "completed");
  assert.ok(after.tasks[0].contextState.compactions > 20);
  assert.match(after.tasks[0].contextCheckpoint.content, /PHASE_6/);
  assert.equal(after.tasks[0].contextState.lastInputTokens, 12001);
  await page.locator(".task-card .task-title").first().click();
  const dialog = page.getByRole("dialog", { name: "任务详情", exact: true });
  await dialog.getByText("最近请求文本", { exact: false }).waitFor();
  await dialog
    .getByText("最近模型实际输入 12,001 Token", { exact: false })
    .waitFor();
  await page.screenshot({
    path: "test-output/context-desktop-verified.png",
    fullPage: true,
  });
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .fill("测试输出中断保护");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page
    .getByText("模型达到单次输出 Token 上限", { exact: false })
    .first()
    .waitFor();
  const interrupted = (await agentState(page)).tasks.find(
    (task) => task.goal === "测试输出中断保护",
  );
  assert.equal(interrupted.status, "paused");
  assert.equal(interrupted.partialResponse.reason, "length");
  assert.equal(
    existsSync(path.join(directory, "workspace", "should-never-write.txt")),
    false,
  );
  await app.close();
  app = null;
  app = await launch();
  page = await app.firstWindow();
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .waitFor({ timeout: 45000 });
  const restarted = (await agentState(page)).tasks.find(
    (task) => task.id === interrupted.id,
  );
  assert.equal(restarted.status, "paused");
  assert.deepEqual(restarted.partialResponse, interrupted.partialResponse);
  assert.equal(requests, 50);
  await page
    .locator(".task-card")
    .filter({ hasText: "测试输出中断保护" })
    .locator(".task-title")
    .click();
  await page
    .getByRole("dialog", { name: "任务详情", exact: true })
    .getByRole("button", { name: "继续执行", exact: true })
    .click();
  await page
    .locator(".message-scroll")
    .getByText("截断测试已安全恢复。", { exact: true })
    .first()
    .waitFor();
  assert.equal(
    (await agentState(page)).tasks.find((task) => task.id === interrupted.id)
      .status,
    "completed",
  );
  assert.equal(
    existsSync(path.join(directory, "workspace", "should-never-write.txt")),
    false,
  );
  assert.deepEqual(failures, []);
  assert.deepEqual(errors, []);
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(
      {
        version: after.version,
        requests,
        task: after.tasks[0],
        interruptedTask: interrupted.id,
        incompleteToolCallsExecuted: false,
        failures,
        errors,
      },
      null,
      2,
    ),
  );
  console.log(
    `Long context desktop passed: ${requests} local HTTP requests, real files, repeated compaction, refresh, pending correction, restart and early-result recall; output cutoff blocks tools, stays paused across restart and resumes safely; ${executablePath ? "packaged" : "development"} app. ${directory}`,
  );
} finally {
  await app?.close();
  held?.end();
  await new Promise((resolve) => provider.close(resolve));
}
