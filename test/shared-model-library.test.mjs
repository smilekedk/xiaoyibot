import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import { modelKeyId } from "../server/model-connections.mjs";
import { complete } from "../server/model.mjs";
import { serve } from "../server/http.mjs";

function connection(name, model, profile = {}) {
  return {
    name,
    provider: "custom",
    baseUrl: `https://${name}.example/v1`,
    apiKey: `fixture-key-${name}`,
    model,
    profile,
  };
}

test("global connection creation, model addition and credential edits are separate, atomic and survive restart", async (t) => {
  const f = controlFixture(t),
    library = f.runtime.modelConnections;
  const before = f.store.all("bots");
  const a = library.saveConnection(connection("service-a", "writer"));
  const b = library.saveConnection(connection("service-b", "writer"));
  const extra = library.saveAgentModel(
    { connectionId: a.id, model: "reviewer", purpose: "审稿" },
    { createOnly: true },
  );
  assert.notEqual(a.id, b.id);
  assert.throws(
    () =>
      library.saveAgentModel(
        { ...extra, purpose: "覆盖" },
        { createOnly: true },
      ),
    /已接入/,
  );
  assert.throws(
    () => library.saveConnection(connection("service-a", "another")),
    /名称已存在/,
  );
  assert.throws(
    () =>
      library.saveConnection({
        ...connection("invalid", "model"),
        profile: { maxComplexity: 8 },
      }),
    /档位无效/,
  );
  assert.throws(
    () =>
      library.saveConnection(
        { name: "renamed", baseUrl: "https://elsewhere.example/v1" },
        a.id,
      ),
    /新增独立连接/,
  );
  assert.throws(
    () => library.saveConnection({ name: "renamed", model: "new" }, a.id),
    /单独添加/,
  );
  assert.throws(
    () =>
      library.saveConnection({
        ...connection("invalid", "model"),
        baseUrl: "https://example.net/v1?key=secret",
      }),
    /查询参数/,
  );
  assert.throws(
    () => library.saveConnection({ name: "missing" }, "unknown"),
    /不存在/,
  );
  library.saveConnection({ name: "renamed" }, a.id);
  assert.equal(f.vault.get(`model:${a.id}`), "fixture-key-service-a");
  library.saveConnection(
    { name: "renamed", apiKey: "fixture-rotated-key" },
    a.id,
  );
  assert.equal(f.vault.get(`model:${b.id}`), "fixture-key-service-b");
  assert.deepEqual(f.store.all("bots"), before);
  assert(!JSON.stringify(library.publicList()).includes("fixture-key"));
  assert.equal(
    library.agentCatalog().find((p) => p.id === extra.id).purpose,
    "审稿",
  );
  assert(!library.publicList().some((c) => c.name === "invalid"));
  await f.restart();
  assert.equal(f.vault.get(`model:${a.id}`), "fixture-rotated-key");
  assert.deepEqual(f.store.all("bots"), before);
  assert.equal(
    f.runtime.modelConnections
      .agentCatalog()
      .filter((p) => p.connectionId === a.id).length,
    2,
  );
});

test("two automatic Bots share model capabilities; a fixed Bot keeps its key and model", (t) => {
  const f = controlFixture(t),
    library = f.runtime.modelConnections;
  const light = library.saveConnection(
    connection("light", "short", {
      capabilities: ["writing"],
      maxComplexity: 1,
      costTier: 1,
      toolSupport: "supported",
    }),
  );
  const expert = library.saveConnection(
    connection("expert", "long", {
      capabilities: ["writing", "review"],
      maxComplexity: 3,
      costTier: 3,
      toolSupport: "supported",
    }),
  );
  const other = f.runtime.saveBot({ name: "另一个主 Bot" });
  const fixed = f.runtime.saveBot({
    name: "固定模型",
    modelRouting: "fixed",
    modelConnectionId: light.id,
  });
  const route = (bot, goal) => {
    const task = f.runtime.enqueue({ botId: bot.id, goal });
    return f.runtime.modelRouting.resolve(task, f.runtime.getBot(bot.id));
  };
  for (const bot of [f.bot, other]) {
    assert.equal(bot.modelRouting, "auto");
    assert.equal(route(bot, "写一个简短标题").modelConnectionId, light.id);
    const selected = route(bot, "复杂的三语文章写作");
    assert.equal(selected.modelConnectionId, expert.id);
    assert.equal(f.vault.get(modelKeyId(selected)), "fixture-key-expert");
  }
  assert.equal(route(fixed, "复杂的三语文稿审核").model, "short");
  assert.equal(f.store.get("bots", fixed.id).modelRoutingExplicit, true);
  f.store.patch("bots", other.id, {
    modelRouting: "fixed",
    modelRoutingExplicit: false,
  });
  assert.equal(library.enableLegacyAuto().count, 1);
  assert.equal(library.enableLegacyAuto().count, 0);
  assert.equal(f.store.get("bots", fixed.id).modelRouting, "fixed");
});

test("a fresh Bot and its temporary assistant can run from a shared connection before capabilities are filled", async (t) => {
  const f = controlFixture(t);
  const main = f.bot,
    library = f.runtime.modelConnections;
  assert.equal(f.vault.has(modelKeyId(main)), false);
  const conn = library.saveConnection(connection("first", "shared-default"));
  const parent = f.root();
  assert.equal(
    f.runtime.modelRouting.resolve(parent, main).modelConnectionId,
    conn.id,
  );
  const child = await f.exec(parent, "spawn_agent", {
    name: "助手",
    role: "整理",
    task: "整理资料",
  });
  const agent = f.runtime.getBot(child.agentId);
  assert.equal(agent.model, "shared-default");
  assert.equal(f.vault.get(modelKeyId(agent)), "fixture-key-first");
  assert.equal(
    f.store.get("bots", main.id).modelConnectionId,
    main.modelConnectionId,
  );
});

test("removing access to the only shared model stops the actual adapter before any HTTP request", async (t) => {
  const f = controlFixture(t),
    library = f.runtime.modelConnections;
  const connection = library.saveConnection({
    name: "local",
    provider: "custom",
    baseUrl: "http://127.0.0.1:9",
    model: "local-only",
  });
  const task = f.root();
  assert.equal(
    f.runtime.modelRouting.resolve(task, f.bot).modelConnectionId,
    connection.id,
  );
  const profile = library
    .agentCatalog()
    .find((p) => p.connectionId === connection.id);
  library.saveAgentModel({ ...profile, enabled: false });
  const unavailable = f.runtime.modelRouting.resolve(task, f.bot);
  await assert.rejects(
    complete(unavailable, [], [], ""),
    /共享模型库中没有可用于此任务的模型/,
  );
  assert.throws(
    () =>
      f.runtime.saveBot({
        id: f.runtime.saveBot({
          name: "bound",
          modelConnectionId: connection.id,
        }).id,
        apiKey: "fixture-unwanted",
      }),
    /共享模型库/,
  );
});

test("global HTTP setup, connection test and key rotation work with no Bots", async (t) => {
  const f = controlFixture(t);
  f.store.delete("bots", f.bot.id);
  const requests = [];
  const provider = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ key: req.headers.authorization, model: JSON.parse(Buffer.concat(chunks)).model });
    res.end(JSON.stringify({ choices: [{ message: { content: "连接成功" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => provider.close(resolve)));
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const post = (route, body) => fetch(`${server.url}/api/${route}`, {
    method: "POST", headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const saved = await (await post("model-connections", { name: "Global", provider: "custom", baseUrl: `http://127.0.0.1:${provider.address().port}`, model: "first", apiKey: "fixture-first-token" })).json();
  assert(saved.configured);
  const profile = await (await post("agent-models", { operation: "create", connectionId: saved.id, model: "second" })).json();
  assert.equal((await post("agent-models", { operation: "create", connectionId: saved.id, model: "second", purpose: "overwrite" })).status, 400);
  const first = await (await post("model-test", { profileId: profile.id })).json();
  assert.equal(first.ok, true);
  await post(`model-connections/${saved.id}`, { name: "Global", apiKey: "fixture-replacement-token" });
  assert.equal((await post("model-test", { profileId: profile.id })).status, 200);
  assert.deepEqual(requests, [
    { key: "Bearer fixture-first-token", model: "second" },
    { key: "Bearer fixture-replacement-token", model: "second" },
  ]);
  assert.equal(f.store.all("bots").length, 0);
  assert(!JSON.stringify([saved, profile, first]).includes("fixture-first-token"));
});
