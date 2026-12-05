import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import path from "node:path";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { executionConfig } from "../server/execution-config.mjs";
import { executionOrigin } from "../shared/execution.mjs";

const token = randomBytes(32).toString("base64url"),
  masterKey = randomBytes(32).toString("hex");
async function fixture(t, mode = "local") {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/cloud-"));
  const store = new Store(directory),
    vault = new Vault(directory, { masterKey });
  const runtime = new Runtime(store, vault, {
    autostart: false,
    executionMode: mode,
    workspace: path.join(directory, "workspace"),
  });
  const api = await serve(runtime, {
    port: 0,
    ...(mode === "cloud"
      ? { mode, token, publicOrigin: "https://cloud.test" }
      : {}),
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await api.close();
    await runtime.close();
    store.close();
  };
  t.after(close);
  const request = async (
    endpoint,
    body,
    method = body === undefined ? "GET" : "POST",
  ) => {
    const response = await fetch(`${api.url}/api/${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${api.token}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  return {
    directory,
    store,
    vault,
    runtime,
    api,
    request,
    close,
    bot: store.all("bots")[0],
  };
}
test("cloud server requires authentication, never bootstraps its credential, and disables local desktop tools", async (t) => {
  const f = await fixture(t, "cloud");
  for (const endpoint of ["bootstrap", "state", "health"])
    assert.equal((await fetch(`${f.api.url}/api/${endpoint}`)).status, 401);
  const handshake = await f.request("health");
  assert.equal(handshake.body.mode, "cloud");
  assert.equal(handshake.body.protocol, 1);
  assert.equal(JSON.stringify(handshake).includes(token), false);
  assert.equal((await f.request("state")).body.runtime.desktopAvailable, false);
  assert.equal(f.runtime.tools.get("desktop_action").available(f.bot), false);
  assert.equal((await f.request("execution")).status, 404);
  const foreign = await fetch(`${f.api.url}/api/state`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: "https://evil.example",
    },
  });
  assert.equal(foreign.status, 403);
});
test("cloud configuration can remain empty; unsafe origins and absent deployment secrets fail closed", async (t) => {
  const f = await fixture(t);
  assert.equal(
    (await f.request("execution/profile", { name: "以后配置", url: "" }))
      .status,
    200,
  );
  assert.equal((await f.request("execution")).body.mode, "local");
  assert.equal(
    (await f.request("execution/mode", { mode: "cloud" })).status,
    400,
  );
  for (const bad of [
    "http://example.com",
    "https://name:pass@example.com",
    "https://example.com/api",
    "https://example.com?key=hello",
  ])
    assert.throws(() => executionOrigin(bad));
  assert.equal(executionOrigin("https://example.com/"), "https://example.com");
  assert.throws(() => executionConfig({ XIAOYI_EXECUTION_MODE: "cloud" }));
  assert.throws(() =>
    executionConfig({
      XIAOYI_EXECUTION_MODE: "cloud",
      XIAOYI_CLOUD_TOKEN: token,
      XIAOYI_PUBLIC_ORIGIN: "https://example.com",
    }),
  );
  assert.equal(
    executionConfig({
      XIAOYI_EXECUTION_MODE: "cloud",
      XIAOYI_CLOUD_TOKEN: token,
      XIAOYI_VAULT_KEY: masterKey,
      XIAOYI_PUBLIC_ORIGIN: "https://example.com",
    }).host,
    "127.0.0.1",
  );
});
test("switching isolates state and writes, rejects stale forms, proxies attachments and recovers local mode when cloud is offline", async (t) => {
  const local = await fixture(t),
    remote = await fixture(t, "cloud");
  const before = (await local.request("execution")).body;
  assert.equal(
    (
      await local.request("execution/profile", {
        name: "隔离服务器",
        url: remote.api.url,
        key: token,
      })
    ).status,
    200,
  );
  assert.equal((await local.request("execution/test", {})).status, 200);
  const selected = await local.request("execution/mode", { mode: "cloud" });
  assert.equal(selected.status, 200);
  const route = `run/${selected.body.epoch}/`;
  const state = await local.request(`${route}state`);
  assert.equal(state.body.bots[0].id, remote.bot.id);
  assert.notEqual(remote.bot.id, local.bot.id);
  assert.equal(
    (
      await local.request(`run/${before.epoch}/chat`, {
        botId: local.bot.id,
        content: "旧表单不可执行",
      })
    ).status,
    409,
  );
  const queued = await local.request(`${route}chat`, {
    botId: remote.bot.id,
    content: "仅在云端排队",
  });
  assert.equal(queued.status, 200);
  assert.equal(remote.store.all("tasks").length, 1);
  assert.equal(local.store.all("tasks").length, 0);
  writeFileSync(path.join(remote.runtime.workspace, "proof.txt"), "cloud-only");
  remote.store.put("artifacts", {
    id: "cloud-proof",
    path: "proof.txt",
    name: "proof.txt",
    taskId: remote.store.all("tasks")[0].id,
    botId: remote.bot.id,
  });
  const download = await fetch(
    `${local.api.url}/api/${route}artifact/cloud-proof?token=${local.api.token}`,
  );
  assert.equal(download.status, 200);
  assert.equal(await download.text(), "cloud-only");
  const upload = await fetch(
    `${local.api.url}/api/${route}uploads?conversation=${encodeURIComponent(`bot:${remote.bot.id}`)}&name=uploaded.txt`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${local.api.token}`,
        "Content-Type": "application/octet-stream",
      },
      body: "remote upload proof",
    },
  );
  assert.equal(upload.status, 200);
  assert.equal(local.store.all("uploads").length, 0);
  assert.equal(
    JSON.stringify((await local.request("execution")).body).includes(token),
    false,
  );
  assert.equal(
    readFileSync(
      path.join(local.directory, "credentials.json"),
      "utf8",
    ).includes(token),
    false,
  );
  await remote.close();
  assert.equal(
    (
      await local.request(`${route}chat`, {
        botId: remote.bot.id,
        content: "断线不重做",
      })
    ).status,
    502,
  );
  assert.equal(local.store.all("tasks").length, 0);
  assert.equal(
    (await local.request("execution/mode", { mode: "local" })).status,
    200,
  );
  assert.equal((await local.request("state")).body.bots[0].id, local.bot.id);
  assert.equal(
    (
      await local.request(`${route}chat`, {
        botId: remote.bot.id,
        content: "旧云端表单",
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await local.request("execution/profile", {
        url: "https://other.example",
        name: "另一服务器",
      })
    ).body.hasKey,
    false,
  );
});
test("cloud redirects do not forward keys and persisted credentials require the separate master key", async (t) => {
  const f = await fixture(t);
  let forwarded = 0;
  const destination = http.createServer((_req, res) => {
    forwarded++;
    res.end("{}");
  });
  await new Promise((r) => destination.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => destination.close(r)));
  const redirect = http.createServer((_req, res) => {
    res.writeHead(302, {
      Location: `http://127.0.0.1:${destination.address().port}/api/health`,
    });
    res.end();
  });
  await new Promise((r) => redirect.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => redirect.close(r)));
  await f.request("execution/profile", {
    url: `http://127.0.0.1:${redirect.address().port}`,
    key: token,
  });
  assert.equal((await f.request("execution/test", {})).status, 400);
  assert.equal(forwarded, 0);
  assert.equal(
    new Vault(f.directory, { masterKey }).get("execution:cloud"),
    token,
  );
  assert.equal(existsSync(path.join(f.directory, ".vault-key")), false);
  assert.throws(() =>
    new Vault(f.directory, { masterKey: "22".repeat(32) }).get(
      "execution:cloud",
    ),
  );
});
