import { _electron as electron } from "playwright";
import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import {
  configureRouting,
  routingProvider,
  ROUTING_SUMMARY,
} from "../test/agent-routing-fixture.mjs";
import { agentState } from "./agent-ui-checks.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(
  path.resolve("test-output/agent-models-desktop-"),
);
const provider = await routingProvider();
const data = path.join(directory, "data");
const store = new Store(data),
  vault = new Vault(data);
const runtime = new Runtime(store, vault, {
  autostart: false,
  workspace: path.join(directory, "workspace"),
});
configureRouting(runtime, provider.base);
for (const item of runtime.modelConnections
  .agentCatalog()
  .filter((p) => p.connectionId.startsWith("routing-")))
  runtime.modelConnections.saveAgentModel({ ...item, purpose: "" });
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
  page.on("pageerror", (e) => errors.push(e.message));
  await page
    .getByRole("button", { name: "设置与连接", exact: true })
    .click({ timeout: 45000 });
  const section = page.locator(".agent-model-settings");
  await section
    .getByRole("heading", { name: "共享模型库", exact: true })
    .waitFor();
  assert.equal(await section.locator(".agent-model-row").count(), 3);
  for (const [name, model, purpose] of [
    ["写作 API", "routing-writer-model", "英文写作、长文润色"],
    ["审核 API", "routing-reviewer-model", "事实审核、逻辑核查"],
  ]) {
    await section
      .getByRole("button", {
        name: `编辑模型能力 ${name} ${model}`,
        exact: true,
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "编辑模型能力",
      exact: true,
    });
    await dialog.getByLabel("适合的任务", { exact: true }).fill(purpose);
    await dialog
      .getByRole("button", { name: "保存模型能力", exact: true })
      .click();
    await dialog.waitFor({ state: "hidden" });
  }
  await section
    .getByRole("button", { name: "向已有 API 添加模型", exact: true })
    .click();
  let dialog = page.getByRole("dialog", {
    name: "向已有 API 添加模型",
    exact: true,
  });
  await dialog
    .getByLabel("已接入的 API", { exact: true })
    .selectOption("routing-writer");
  await dialog
    .getByLabel("模型 ID", { exact: true })
    .fill("optional-disabled-model");
  await dialog.getByText("自动选模与思考强度", { exact: true }).click();
  await dialog.getByLabel("适合的任务", { exact: true }).fill("停用的备选模型");
  await dialog
    .getByLabel("允许 Bot 和子 Agent 自动选用", { exact: true })
    .uncheck();
  await dialog
    .getByRole("button", { name: "添加共享模型", exact: true })
    .click();
  await dialog.waitFor({ state: "hidden" });
  await section.getByText(/已停用自动选择/).waitFor();
  await page.reload();
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  await page.locator(".agent-model-row").nth(3).waitFor();
  assert.equal(await page.locator(".agent-model-row").count(), 4);
  await page.screenshot({
    path: "test-output/agent-models-settings.png",
    fullPage: true,
  });
  await page.locator(".bot-nav").click();
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .fill(
      "临时创建写作者和核查员，根据任务分别选择已接入的合适模型；完成后汇总并回收。",
    );
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page
    .locator(".message-scroll")
    .getByText(ROUTING_SUMMARY, { exact: true })
    .waitFor({ timeout: 60000 });
  await page
    .locator(".task-card .agent-badge")
    .filter({ hasText: "已回收" })
    .nth(1)
    .waitFor();
  assert.equal(await page.locator(".bot-nav").count(), 1);
  await page
    .locator(".task-card")
    .filter({ hasText: "临时核查员" })
    .locator(".task-title")
    .click();
  dialog = page.getByRole("dialog", { name: "任务详情", exact: true });
  await dialog.getByText("API：审核 API", { exact: true }).waitFor();
  await dialog
    .getByText("按任务选模 · routing-reviewer-model", { exact: true })
    .waitFor();
  await dialog
    .getByText("采用与写作不同的模型，按事实审核用途核查稿件。", {
      exact: true,
    })
    .waitFor();
  await page.screenshot({
    path: "test-output/agent-models-detail.png",
    fullPage: true,
  });
  const before = await agentState(page);
  const calls = provider.calls.length;
  assert.deepEqual(
    new Set(provider.calls.map((c) => c.kind)),
    new Set(["owner", "writer", "reviewer"]),
  );
  assert.deepEqual(errors, []);
  await app.close();
  app = null;
  app = await launch();
  page = await app.firstWindow();
  await page.locator(".bot-nav").waitFor({ timeout: 45000 });
  const after = await agentState(page);
  assert.equal(after.bots.length, 1);
  assert.deepEqual(after.agents, before.agents);
  assert.deepEqual(after.agentModels, before.agentModels);
  assert.ok(
    after.agents.every(
      (a) => a.status === "released" && a.modelRoute.mode === "selected",
    ),
  );
  assert.equal(provider.calls.length, calls);
  console.log(
    `Agent model selection passed: UI candidate configuration/add/disable, three real local HTTP model endpoints, separate credentials, writer file and reviewer read, automatic collection/recycle, retained model/reason and full restart. ${executablePath ? "Packaged" : "Development"} build.`,
  );
} finally {
  await app?.close();
  await provider.close();
}
