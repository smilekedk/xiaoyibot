import { _electron as electron } from "playwright";
import http from "node:http";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/read-loop-ui-"));
const executablePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : undefined;
let scenario = "corrective",
  requests = 0,
  hits = 0;
const errors = [];
const fixture = http.createServer(async (req, res) => {
  if (!req.url.startsWith("/v1/")) {
    hits++;
    res.writeHead(req.url === "/blocked" ? 403 : 200, {
      "Content-Type": "text/plain",
    });
    return res.end(
      req.url === "/blocked" ? "Forbidden" : "Verified fixture material",
    );
  }
  let raw = "";
  for await (const part of req) raw += part;
  const body = JSON.parse(raw);
  requests++;
  const correction =
    scenario === "corrective" &&
    body.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n")
      .includes("执行器检测到重复读取且内容未变化");
  const message = correction
    ? {
        role: "assistant",
        content: "已根据现有资料整理结论；403 来源未能核实，已停止重复抓取。",
      }
    : {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "lookup",
            type: "function",
            function: {
              name: "http_request",
              arguments: JSON.stringify({
                url: `http://127.0.0.1:${fixture.address().port}/${scenario === "corrective" && requests % 2 === 0 ? "blocked" : "article"}`,
                method: "GET",
                body: "",
                connectionId: "",
              }),
            },
          },
        ],
      };
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      choices: [{ message, finish_reason: correction ? "stop" : "tool_calls" }],
    }),
  );
});
await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "work"),
});
runtime.saveBot({
  id: store.all("bots")[0].id,
  name: "资料核对助手",
  provider: "custom",
  baseUrl: `http://127.0.0.1:${fixture.address().port}/v1`,
  model: "loop-fixture",
  reasoningProtocol: "none",
  maxSteps: 2,
  maxAutoRounds: 50,
});
store.patch("settings", "global", { allowLocalNetwork: true });
await runtime.close();
store.close();
let app, page;
const attach = async () => {
  app = await electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: ["."] }),
    env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
    timeout: 45000,
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByLabel("给 Bot 发消息", { exact: true }).waitFor();
};
const button = (name) => page.getByRole("button", { name, exact: true });
const state = () =>
  page.evaluate(async () => {
    const { token } = await (await fetch("/api/bootstrap")).json();
    return (
      await fetch("/api/state", {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
  });
try {
  await attach();
  const input = page.getByLabel("给 Bot 发消息", { exact: true });
  await input.fill("核对来源后整理选题，无法访问的来源如实标注。");
  await input.press("Enter");
  await page
    .locator(".message-scroll")
    .getByText("已根据现有资料整理结论；403 来源未能核实，已停止重复抓取。", {
      exact: true,
    })
    .waitFor();
  let current = await state();
  assert.equal(current.tasks[0].status, "completed");
  assert.ok(requests <= 10);
  const correctiveRequests = requests;
  await button("展开工作进度").click();
  await button("执行记录").click();
  await page
    .locator(".work-progress-log")
    .filter({ hasText: /重复失败的来源.*HTTP 403/s })
    .waitFor();
  await page.screenshot({ path: path.join(directory, "corrected.png") });
  await button("收起工作进度").click();
  scenario = "stubborn";
  requests = 0;
  const hitsBeforeStall = hits;
  await input.fill("检查这个接口并交付核对结果。");
  await input.press("Enter");
  await page
    .locator(".work-notice.paused")
    .filter({ hasText: /内容没有变化/ })
    .waitFor();
  current = await state();
  const task = current.tasks.find((t) => t.pauseReason === "stalled");
  assert.ok(task);
  assert.ok(
    requests <= 11,
    "two bounded tool-free delivery attempts follow the warning",
  );
  assert.ok(
    hits - hitsBeforeStall <= 8,
    "delivery attempts must not execute returned reads",
  );
  assert.equal(task.flow.reads.stall.repeatedSteps.length, 4);
  const stoppedRequests = requests,
    stoppedHits = hits;
  await page.screenshot({ path: path.join(directory, "stopped-loop.png") });
  await page.reload();
  await page
    .locator(".work-notice.paused")
    .filter({ hasText: /重复读取/ })
    .waitFor();
  await app.close();
  app = null;
  await attach();
  await page
    .locator(".work-notice.paused")
    .filter({ hasText: /重复读取/ })
    .waitFor();
  assert.equal(requests, stoppedRequests);
  assert.equal(hits, stoppedHits);
  current = await state();
  assert.equal(current.tasks.find((t) => t.id === task.id).status, "paused");
  assert.deepEqual(errors, []);
  const report = {
    directory,
    passed: true,
    packaged: Boolean(executablePath),
    correctiveRequests,
    stoppedRequests,
    automaticCorrection: true,
    specificFailureAndTarget: true,
    originalReceiptsPreserved: true,
    boundedNonprogress: true,
    refreshAndRestartNoRequests: true,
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
  fixture.closeAllConnections();
  await new Promise((r) => fixture.close(r));
}
