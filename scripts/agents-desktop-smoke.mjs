import { connectSharedModel } from "./model-library-ui.mjs";
import { _electron as electron } from "playwright";
import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
import { agentModelResponse } from "../test/agent-model-fixture.mjs";
import { verifyAgentWorkflow, agentState } from "./agent-ui-checks.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/agents-desktop-"));
let release;
const gate = new Promise((resolve) => {
  release = resolve;
});
const calls = [];
const fixture = http.createServer(async (request, response) => {
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const system = body.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n");
    const agentId = system.match(/你是临时 Agent (agent_[\w-]+)/)?.[1];
    const bot = {
      id: agentId || "owner",
      ephemeral: Boolean(agentId),
      role: system.match(/职责：([^。]+)。/)?.[1] || "统筹",
    };
    calls.push({
      id: bot.id,
      model: body.model,
      authorization: request.headers.authorization,
    });
    assert.ok(
      !JSON.stringify(body.messages).includes("desktop-agent-fixture-key"),
    );
    if (agentId) await gate;
    const message = agentModelResponse(bot, body.messages);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        choices: [{ message }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    );
  } catch (error) {
    response.writeHead(500);
    response.end(JSON.stringify({ error: error.message }));
  }
});
await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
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
  await page
    .getByRole("button", { name: "保存并进入工作台", exact: true })
    .click({ timeout: 45000 });
  await page.getByText("把目标交给小易").waitFor();
  await connectSharedModel(page, {
    name: "助手共享连接",
    baseUrl: `http://127.0.0.1:${fixture.address().port}/v1`,
    model: "desktop-shared-agent-model",
    apiKey: "desktop-agent-fixture-key",
  });
  const before = await verifyAgentWorkflow(page, release, "agents-desktop");
  assert.ok(calls.some((call) => call.id.startsWith("agent_")));
  assert.ok(
    calls.every(
      (call) =>
        call.model === "desktop-shared-agent-model" &&
        call.authorization === "Bearer desktop-agent-fixture-key",
    ),
  );
  const count = calls.length;
  await app.close();
  app = null;
  app = await launch();
  page = await app.firstWindow();
  await page.locator(".bot-nav").waitFor({ timeout: 45000 });
  const after = await agentState(page);
  assert.equal(after.bots.length, 1);
  assert.equal(after.agents.length, 2);
  assert.ok(after.agents.every((agent) => agent.status === "released"));
  assert.equal(after.artifacts.length, 3);
  assert.deepEqual(
    after.tasks.map((task) => task.id),
    before.tasks.map((task) => task.id),
  );
  assert.equal(calls.length, count);
  console.log(
    `Temporary-agent desktop passed: real model HTTP adapter, shared encrypted API, one permanent Bot, auto spawning and aggregation, actual files, recycle state and persistence after full application restart. ${executablePath ? "Packaged build." : "Development build."}`,
  );
} finally {
  release();
  await app?.close();
  await new Promise((resolve) => fixture.close(resolve));
}
