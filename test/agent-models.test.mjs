import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { deepSeekWeb } from "../server/web-services.mjs";
import { serve } from "../server/http.mjs";
import { ModelError } from "../server/model.mjs";
import { agentCall } from "./agent-model-fixture.mjs";
import {
  configureRouting,
  routingProvider,
  ROUTING_SUMMARY,
} from "./agent-routing-fixture.mjs";

function fixture(t) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/agent-models-"));
  const store = new Store(directory),
    vault = new Vault(directory);
  const f = {
    directory,
    store,
    vault,
    options: { autostart: false, workspace: path.join(directory, "workspace") },
  };
  f.runtime = new Runtime(store, vault, f.options);
  f.owner = configureRouting(f.runtime, "http://127.0.0.1:9");
  f.root = () =>
    f.runtime.enqueue({
      botId: f.owner.id,
      goal: "根据任务选择临时助手的模型",
    });
  f.spawn = (parent, args = {}) =>
    f.runtime.agents.spawn(
      { name: "测试临时助手", role: "写作", task: "完成本次分工", ...args },
      {
        bot: f.runtime.getBot(parent.botId),
        task: parent,
        callId: `${parent.id}:${store.all("agents").length}`,
        signal: new AbortController().signal,
      },
    );
  t.after(async () => {
    await f.runtime.close();
    f.store.close();
  });
  return f;
}
async function pump(runtime, done) {
  const start = Date.now();
  while (Date.now() - start < 60000) {
    runtime.tick();
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Model routing workflow timed out");
}

test("one permanent Bot routes writing and review to different real HTTP adapters, collects actual work and retains model decisions after recycle", async (t) => {
  const f = fixture(t);
  const provider = await routingProvider();
  t.after(() => provider.close());
  f.owner = configureRouting(f.runtime, provider.base);
  const root = f.root();
  await pump(
    f.runtime,
    () =>
      f.store.get("tasks", root.id).status === "completed" &&
      f.store.all("agents").every((a) => a.status === "released"),
  );
  assert.equal(f.store.get("tasks", root.id).result, ROUTING_SUMMARY);
  assert.equal(f.store.all("bots").length, 1);
  assert.equal(f.store.all("agents").length, 2);
  assert.deepEqual(
    new Set(provider.calls.map((c) => c.kind)),
    new Set(["owner", "writer", "reviewer"]),
  );
  assert.match(
    readFileSync(
      path.join(f.runtime.workspace, f.store.all("artifacts")[0].path),
      "utf8",
    ),
    /A well-sourced article/,
  );
  for (const agent of f.store.all("agents")) {
    assert.equal(agent.modelRoute.mode, "selected");
    assert.ok(agent.modelRoute.reason);
    assert.equal(
      f.store.get("tasks", agent.taskId).agent.modelRoute.model,
      agent.modelRoute.model,
    );
    assert.equal(f.runtime.getBot(agent.id), null);
  }
  assert.ok(!JSON.stringify(f.store.all("agents")).includes("fixture-key"));
  assert.ok(
    !f.store
      .messages(root.conversationId)
      .some((m) => m.content === "不应提前交付"),
  );
});

test("candidate catalog discovers configured models, supports purpose edits and disabling, rejects nonexistent APIs and never exposes keys or request parameters", async (t) => {
  const f = fixture(t);
  f.runtime.saveBot({
    name: "专用编辑",
    modelConnectionId: "routing-writer",
    model: "another-writer-model",
    role: "英文编辑",
    extraBody: { secret_parameter: "private" },
  });
  const catalog = f.runtime.modelConnections.agentCatalog();
  const discovered = catalog.find((m) => m.model === "another-writer-model");
  assert.match(discovered.purpose, /英文编辑/);
  assert.ok(discovered.available);
  assert.ok(!JSON.stringify(catalog).includes("fixture-key"));
  assert.ok(!JSON.stringify(catalog).includes("secret_parameter"));
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const { token } = await (await fetch(`${server.url}/api/bootstrap`)).json();
  const request = (body) =>
    fetch(`${server.url}/api/agent-models`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const saved = await (
    await request({ ...discovered, purpose: "仅作中文编辑", enabled: false })
  ).json();
  assert.equal(saved.available, false);
  assert.equal(saved.purpose, "仅作中文编辑");
  assert.equal(
    (await request({ connectionId: "invented-api", model: "invented-model" }))
      .status,
    400,
  );
  assert.equal(
    (await request({ ...discovered, model: "changed-model" })).status,
    400,
  );
  f.store.put("modelConnections", {
    id: "unconfigured",
    name: "未接入",
    provider: "custom",
    baseUrl: "https://unused.example/v1",
    defaultModel: "unused",
  });
  assert.equal(
    f.runtime.modelConnections.agentCatalog().find((m) => m.model === "unused")
      .available,
    false,
  );
});

test("missing, disabled or unsuitable model choices fall back to the permanent owner including nested agents without inheriting another Bot's privileges", async (t) => {
  const f = fixture(t);
  f.owner = f.runtime.saveBot({
    id: f.owner.id,
    vision: false,
    permissions: { files: false, network: false, shell: "deny" },
    allowedDomains: ["allowed.example"],
  });
  const root = f.root();
  const selected = f.runtime.modelConnections
    .agentCatalog()
    .find((p) => p.model === "routing-writer-model");
  const child = f.spawn(root, { modelProfileId: selected.id });
  const bot = f.runtime.getBot(child.agentId);
  assert.equal(bot.model, "routing-writer-model");
  assert.equal(bot.permissions.files, false);
  assert.equal(bot.permissions.shell, "deny");
  assert.deepEqual(bot.allowedDomains, ["allowed.example"]);
  assert.equal(bot.vision, false);
  const nested = f.spawn(f.store.get("tasks", child.taskId));
  assert.equal(f.runtime.getBot(nested.agentId).model, f.owner.model);
  const invented = f.spawn(root, { modelProfileId: "does-not-exist" });
  assert.equal(invented.modelRoute.mode, "inherited");
  f.runtime.modelConnections.saveAgentModel({ ...selected, enabled: false });
  assert.equal(f.runtime.getBot(child.agentId).model, f.owner.model);
  assert.match(
    f.store.get("agents", child.agentId).modelRoute.reason,
    /回退继承/,
  );
  const disabled = f.spawn(root, { modelProfileId: selected.id });
  assert.equal(disabled.modelRoute.mode, "inherited");
  assert.deepEqual(f.runtime.getBot(disabled.agentId).extraBody, {
    owner_only: true,
  });
});

test("selected model references and purpose metadata survive restart; live credentials update without storing secrets in Agent records", async (t) => {
  const f = fixture(t);
  const root = f.root();
  const selected = f.runtime.modelConnections
    .agentCatalog()
    .find((p) => p.model === "routing-reviewer-model");
  const child = f.spawn(root, {
    modelProfileId: selected.id,
    modelReason: "事实审核",
  });
  await f.runtime.close();
  f.store.close();
  f.store = new Store(f.directory);
  f.vault = new Vault(f.directory);
  f.runtime = new Runtime(f.store, f.vault, f.options);
  assert.equal(f.runtime.getBot(child.agentId).model, selected.model);
  assert.equal(f.runtime.getBot(child.agentId).modelRoute.reason, "事实审核");
  f.vault.set("model:routing-reviewer", "rotated-fixture-key");
  const seen = [];
  f.runtime.complete = async (bot, _messages, _tools, key) => {
    seen.push({ bot, key });
    return { role: "assistant", content: "完成" };
  };
  await f.runtime.run(child.taskId, new AbortController().signal);
  assert.equal(seen[0].key, "rotated-fixture-key");
  assert.ok(
    !JSON.stringify(f.store.all("agents")).includes("rotated-fixture-key"),
  );
});

test("a selected Qwen-style model keeps the owner's original DeepSeek search Key and cannot send its reasoning Key to search", async (t) => {
  const f = fixture(t);
  f.owner = f.runtime.saveBot({
    id: f.owner.id,
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "owner-search-model",
    apiKey: "owner-search-fixture-key",
    webProvider: "deepseek",
    webKeySource: "model",
  });
  const root = f.root();
  const selected = f.runtime.modelConnections
    .agentCatalog()
    .find((p) => p.model === "routing-writer-model");
  const child = f.spawn(root, { modelProfileId: selected.id });
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://api.deepseek.com/v1/tools/search");
    assert.equal(init.headers.Authorization, "Bearer owner-search-fixture-key");
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  };
  await deepSeekWeb(
    "search",
    { query: "research" },
    {
      bot: f.runtime.getBot(child.agentId),
      runtime: f.runtime,
      signal: new AbortController().signal,
    },
  );
});

test("provider authentication failures are reported without silently changing a chosen model or replaying work with another API", async (t) => {
  const f = fixture(t);
  const selected = f.runtime.modelConnections
    .agentCatalog()
    .find((p) => p.model === "routing-writer-model");
  const child = f.spawn(f.root(), { modelProfileId: selected.id });
  let requests = 0;
  f.runtime.complete = async (bot) => {
    requests++;
    assert.equal(bot.model, selected.model);
    throw new ModelError("模型接口返回 HTTP 401");
  };
  await f.runtime.run(child.taskId, new AbortController().signal);
  assert.equal(requests, 1);
  assert.equal(f.store.get("tasks", child.taskId).status, "failed");
  assert.equal(
    f.store.get("agents", child.agentId).modelRoute.mode,
    "selected",
  );
});

test("an API edit during a tool call never sends the new Key to the old model endpoint", async (t) => {
  const f = fixture(t);
  const received = [];
  async function endpoint(label) {
    const server = http.createServer(async (req, res) => {
      for await (const _chunk of req) {
        /* consume model request */
      }
      received.push({ label, authorization: req.headers.authorization });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            { message: { role: "assistant", content: "连接更新后继续完成" } },
          ],
        }),
      );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}/v1`;
  }
  const oldUrl = await endpoint("old"),
    newUrl = await endpoint("new");
  f.store.patch("modelConnections", "routing-writer", { baseUrl: oldUrl });
  const selected = f.runtime.modelConnections
    .agentCatalog()
    .find((p) => p.model === "routing-writer-model");
  const child = f.spawn(f.root(), { modelProfileId: selected.id });
  f.store.patch("tasks", child.taskId, {
    protocol: [
      { role: "user", content: "读取资料后继续" },
      agentCall("file_read", { path: "fixture.md" }, "delayed-read"),
    ],
  });
  f.runtime.tools.get("file_read").run = async () => {
    await Promise.resolve();
    f.store.patch("modelConnections", "routing-writer", { baseUrl: newUrl });
    f.vault.set("model:routing-writer", "updated-endpoint-fixture-key");
    return { content: "准备完成" };
  };
  await f.runtime.run(child.taskId, new AbortController().signal);
  assert.equal(f.store.get("tasks", child.taskId).status, "completed");
  assert.deepEqual(received, [
    { label: "new", authorization: "Bearer updated-endpoint-fixture-key" },
  ]);
});

test("disabling a candidate while preparing images rebuilds the next request using the owner's current model and vision policy", async (t) => {
  const f = fixture(t);
  f.owner = f.runtime.saveBot({ id: f.owner.id, vision: true });
  const selected = f.runtime.modelConnections
    .agentCatalog()
    .find((p) => p.model === "routing-writer-model");
  f.runtime.modelConnections.saveAgentModel({ ...selected, vision: true });
  const child = f.spawn(f.root(), { modelProfileId: selected.id });
  let prepared = 0;
  f.runtime.uploads.images = async (_task, bot) => {
    if (++prepared === 1) {
      await Promise.resolve();
      f.runtime.modelConnections.saveAgentModel({
        ...selected,
        enabled: false,
      });
      f.owner = f.runtime.saveBot({ id: f.owner.id, vision: false });
    }
    return bot.vision
      ? [
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,c2VjcmV0" },
          },
        ]
      : [];
  };
  const requests = [];
  f.runtime.complete = async (bot, messages, _tools, key) => {
    requests.push({ model: bot.model, messages, key });
    return { role: "assistant", content: "回退完成" };
  };
  await f.runtime.run(child.taskId, new AbortController().signal);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, f.owner.model);
  assert.equal(requests[0].key, "routing-owner-fixture-key");
  assert.ok(!JSON.stringify(requests[0].messages).includes("data:image"));
  assert.equal(
    f.store.get("agents", child.agentId).modelRoute.mode,
    "inherited",
  );
});

test("long candidate descriptions page through the real tool protocol without truncating JSON or losing models", async (t) => {
  const f = fixture(t);
  f.store.patch("modelConnections", "routing-writer", {
    name: "写作连接".repeat(20),
  });
  for (let i = 0; i < 24; i++)
    f.runtime.modelConnections.saveAgentModel({
      connectionId: "routing-writer",
      model: `model-${i}-` + "x".repeat(180),
      purpose: '"'.repeat(600),
    });
  const expected = f.runtime.modelConnections
    .agentCatalog()
    .filter((p) => p.available);
  const seen = new Set();
  f.runtime.complete = async (_bot, messages) => {
    const results = messages.filter((m) => m.role === "tool");
    if (!results.length) return agentCall("list_agent_models", {});
    const page = JSON.parse(results.at(-1).content);
    for (const item of page.models) seen.add(item.id);
    return page.nextOffset === null
      ? { role: "assistant", content: "所有候选已读完" }
      : agentCall("list_agent_models", { offset: page.nextOffset });
  };
  const task = f.root();
  await f.runtime.run(task.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  assert.equal(seen.size, expected.length);
  for (const call of f.store
    .calls(task.id)
    .filter((c) => c.name === "list_agent_models"))
    assert.ok(
      call.result.length <= 20000,
      "candidate tool result must fit the protocol limit",
    );
});
