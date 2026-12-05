import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { modelKeyId } from "../server/model-connections.mjs";

test("API bindings reuse credentials, retain independent models, rebind and survive a source Bot deletion and restart", async (t) => {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/model-connections-"));
  let store = new Store(directory);
  let vault = new Vault(directory);
  const requests = [];
  const options = {
    autostart: false,
    workspace: path.join(directory, "workspace"),
    complete: async (bot, messages, tools, key) => {
      requests.push({ bot, key });
      return { role: "assistant", content: "连接验证完成" };
    },
  };
  let runtime = new Runtime(store, vault, options);
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  const owner = runtime.saveBot({
    id: store.all("bots")[0].id,
    provider: "custom",
    baseUrl: "https://first.example/v1",
    model: "writer-model",
    apiKey: "binding-first-fixture",
  });
  const follower = runtime.saveBot({
    name: "共用 API",
    model: "reviewer-model",
  });
  assert.equal(follower.modelConnectionId, owner.modelConnectionId);
  assert.equal(follower.baseUrl, owner.baseUrl);
  assert.equal(vault.get(modelKeyId(follower)), "binding-first-fixture");
  assert.equal(follower.model, "reviewer-model");
  const other = runtime.saveBot({
    name: "独立 API",
    modelConnectionId: "",
    provider: "custom",
    baseUrl: "https://second.example/v1",
    model: "other-model",
    apiKey: "binding-second-fixture",
  });
  runtime.saveBot({
    id: owner.id,
    apiKey: "binding-first-updated",
    baseUrl: "https://updated.example/v1",
  });
  assert.equal(
    store.get("bots", follower.id).baseUrl,
    "https://updated.example/v1",
  );
  assert.equal(store.get("bots", follower.id).model, "reviewer-model");
  const boundTask = runtime.enqueue({
    botId: follower.id,
    goal: "验证共享 API",
  });
  await runtime.run(boundTask.id, new AbortController().signal);
  assert.equal(requests.at(-1).key, "binding-first-updated");
  runtime.saveBot({
    id: follower.id,
    modelConnectionId: other.modelConnectionId,
  });
  store.delete("bots", other.id);
  const reboundTask = runtime.enqueue({
    botId: follower.id,
    goal: "验证改绑 API",
  });
  await runtime.run(reboundTask.id, new AbortController().signal);
  assert.equal(requests.at(-1).key, "binding-second-fixture");
  assert.equal(requests.at(-1).bot.baseUrl, "https://second.example/v1");
  assert.equal(requests.at(-1).bot.model, "reviewer-model");
  const before = store.get("bots", follower.id);
  assert.throws(
    () => runtime.saveBot({ id: follower.id, modelConnectionId: "missing" }),
    /不存在/,
  );
  assert.deepEqual(store.get("bots", follower.id), before);
  const publicData = JSON.stringify({
    bots: store.all("bots").map((bot) => runtime.publicBot(bot)),
    connections: runtime.modelConnections.publicList(),
  });
  assert.ok(!publicData.includes("binding-second-fixture"));
  assert.ok(
    !readFileSync(path.join(directory, "credentials.json"), "utf8").includes(
      "binding-second-fixture",
    ),
  );
  await runtime.close();
  store.close();
  store = new Store(directory);
  vault = new Vault(directory);
  runtime = new Runtime(store, vault, options);
  assert.equal(
    store.get("bots", follower.id).modelConnectionId,
    other.modelConnectionId,
  );
  assert.equal(
    vault.get(modelKeyId(store.get("bots", follower.id))),
    "binding-second-fixture",
  );
});

test("legacy per-Bot API credentials migrate without entering public records", async (t) => {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/legacy-api-"));
  const store = new Store(directory);
  const vault = new Vault(directory);
  store.put("bots", {
    id: "legacy-bot",
    name: "旧 Bot",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "legacy-model",
    instructions: "保留原有指令",
  });
  vault.set("legacy-bot", "legacy-api-fixture");
  const runtime = new Runtime(store, vault, { autostart: false });
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  const migrated = store.get("bots", "legacy-bot");
  assert.equal(vault.get(modelKeyId(migrated)), "legacy-api-fixture");
  assert.equal(migrated.instructions, "保留原有指令");
  assert.equal(vault.get("legacy-bot"), "");
  assert.equal(runtime.modelConnections.publicList()[0].configured, true);
  assert.ok(
    !JSON.stringify(store.all("modelConnections")).includes(
      "legacy-api-fixture",
    ),
  );
});
