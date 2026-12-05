import { chromium } from "playwright";
import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { agentModelResponse } from "../test/agent-model-fixture.mjs";
import { verifyAgentWorkflow } from "./agent-ui-checks.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/agents-ui-"));
const store = new Store(directory);
let release;
const gate = new Promise((resolve) => {
  release = resolve;
});
const runtime = new Runtime(store, new Vault(directory), {
  workspace: path.join(directory, "workspace"),
  complete: async (bot, messages) => {
    if (bot.ephemeral) await gate;
    return agentModelResponse(bot, messages);
  },
});
const server = await serve(runtime, { port: 0 });
let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({
    viewport: { width: 1500, height: 1000 },
  });
  await page.goto(server.url);
  await page.getByText("把目标交给小易").waitFor();
  await verifyAgentWorkflow(page, release);
  console.log(
    "Temporary-agent UI passed: one fixed Bot, automatic spawning, live task badges, refresh while running, automatic aggregation, recycle state, retained task details and downloadable artifacts.",
  );
} finally {
  release();
  await browser?.close();
  await server.close();
  await runtime.close();
  store.close();
}
