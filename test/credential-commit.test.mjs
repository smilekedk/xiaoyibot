import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { controlFixture } from "./control-fixture.mjs";
import { Vault } from "../server/vault.mjs";
import { ExecutionClient } from "../server/execution-client.mjs";
import { EXECUTION_PROTOCOL } from "../shared/execution.mjs";
import { deepSeekWeb } from "../server/web-services.mjs";

const key = () => randomBytes(32).toString("hex");

test("abrupt process exits on either side of SQLite COMMIT recover the matching endpoint and key", (t) => {
  const f = controlFixture(t),
    options = { masterKey: "38".repeat(32) };
  f.store.transaction(() => {
    f.vault.set("crash-fixture", "old-fixture-value");
    f.store.put("fixtureEndpoint", { id: "worker", route: "old" });
  });
  const child = `
    import {Store} from "./server/store.mjs";
    import {Vault} from "./server/vault.mjs";
    const [,dir,point]=process.argv;
    const db=new Store(dir),v=new Vault(dir,{masterKey:"38".repeat(32)});
    db.vault=v;v.store=db;
    if(point==="before"){
      const prepare=v.prepareCommit.bind(v);
      v.prepareCommit=()=>{prepare();process.exit(71)};
    }else v.finishCommit=()=>process.exit(72);
    db.transaction(()=>{
      v.set("crash-fixture","new-fixture-value");
      db.put("fixtureEndpoint",{id:"worker",route:"new"});
    });`;
  for (const [point, code, route] of [
    ["before", 71, "old"],
    ["after", 72, "new"],
  ]) {
    const p = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", child, f.store.directory, point],
      { windowsHide: true, timeout: 15000, encoding: "utf8" },
    );
    assert.equal(p.status, code, p.stderr);
    assert.equal(f.store.get("fixtureEndpoint", "worker").route, route);
    assert.equal(
      new Vault(f.store.directory, options).get("crash-fixture"),
      route + "-fixture-value",
    );
  }
});

test("an already prepared search cannot expose a newly rebound model key to the previous provider", async (t) => {
  const f = controlFixture(t),
    oldModel = key(),
    otherModel = key(),
    search = key();
  const old = f.runtime.saveBot({
    id: f.bot.id,
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "fixture",
    apiKey: oldModel,
    webProvider: "deepseek",
    webKeySource: "model",
  });
  const rebound = f.runtime.saveBot({
    id: old.id,
    provider: "custom",
    baseUrl: "https://other.example.invalid/v1",
    apiKey: otherModel,
    webProvider: "deepseek",
    webKeySource: "separate",
    webApiKey: search,
  });
  assert.equal(old.modelConnectionId, rebound.modelConnectionId);
  const received = [];
  const fetch = globalThis.fetch;
  globalThis.fetch = async (_url, opts) => {
    received.push(opts.headers.Authorization);
    return Response.json({ results: [] });
  };
  try {
    await deepSeekWeb(
      "search",
      { query: "fixture" },
      { runtime: f.runtime, bot: old, signal: new AbortController().signal },
    );
  } finally {
    globalThis.fetch = fetch;
  }
  assert.ok(
    received.length === 1 && received[0] === "Bearer " + search,
    "the service may receive only its currently bound search credential",
  );
});
function rejectWrite(db, kind) {
  assert.match(kind, /^[a-zA-Z]+$/);
  db.exec(`CREATE TEMP TRIGGER fail_save BEFORE INSERT ON records WHEN NEW.kind='${kind}'
    BEGIN SELECT RAISE(ABORT, 'injected database failure'); END;`);
  return () => db.exec("DROP TRIGGER fail_save");
}

test("a failed SQLite commit discards staged ciphertext; a locked promotion and a restart retain exactly the committed keys", (t) => {
  const f = controlFixture(t),
    a = key(),
    b = key(),
    c = key(),
    options = { masterKey: "38".repeat(32) };
  const { db } = f.store;
  f.vault.set("example", a);
  db.exec(
    "PRAGMA foreign_keys=ON; CREATE TABLE test_parent(id PRIMARY KEY); CREATE TABLE test_child(id REFERENCES test_parent(id) DEFERRABLE INITIALLY DEFERRED)",
  );
  assert.throws(
    () =>
      f.store.transaction(() => {
        f.vault.set("example", b);
        db.exec("INSERT INTO test_child VALUES(1)");
      }),
    /FOREIGN KEY/,
  );
  assert.equal(f.vault.get("example"), a);
  assert.equal(fs.existsSync(f.vault.pendingFile), false);
  assert.equal(new Vault(f.store.directory, options).get("example"), a);
  const rename = fs.renameSync;
  fs.renameSync = (from, to, ...rest) => {
    if (from === f.vault.pendingFile && to === f.vault.file)
      throw new Error("fixture: destination locked");
    return rename(from, to, ...rest);
  };
  syncBuiltinESMExports();
  try {
    f.vault.set("example", b);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.equal(f.vault.get("example"), b);
  assert.ok(fs.existsSync(f.vault.pendingFile));
  const restored = new Vault(f.store.directory, options);
  assert.equal(restored.get("example"), b);
  restored.set("example", c);
  assert.equal(new Vault(f.store.directory, options).get("example"), c);
  assert.throws(() => f.vault.set("example", a), /其他进程更新/);
});

test("failed credential write or replacement preserves the live and reopened key and unrelated keys", (t) => {
  const f = controlFixture(t);
  const directory = fs.mkdtempSync(path.join(f.directory, "atomic-"));
  const options = { masterKey: key() },
    vault = new Vault(directory, options);
  const previous = key(),
    rotated = key(),
    unrelated = key();
  vault.set("model", previous);
  vault.set("search", unrelated);
  for (const operation of ["writeFileSync", "renameSync"]) {
    const original = fs[operation];
    fs[operation] = (source, ...args) => {
      if (typeof source === "string" && path.dirname(source) === directory) {
        if (operation === "writeFileSync") original(source, "{", args[1]);
        throw Object.assign(new Error("injected disk failure"), {
          code: "ENOSPC",
        });
      }
      return original(source, ...args);
    };
    syncBuiltinESMExports();
    try {
      assert.throws(() => vault.set("model", rotated), /injected disk failure/);
    } finally {
      fs[operation] = original;
      syncBuiltinESMExports();
    }
    assert.equal(vault.get("model"), previous);
    const reopened = new Vault(directory, options);
    assert.equal(reopened.get("model"), previous);
    assert.equal(reopened.get("search"), unrelated);
    assert.deepEqual(fs.readdirSync(directory), ["credentials.json"]);
  }
});

test("cloud and media send the old key only to the old endpoint after failed save, and switching media to local clears the remote key", async (t) => {
  const f = controlFixture(t),
    oldKey = key(),
    newKey = key();
  const headers = [];
  const receiver = http.createServer((request, response) => {
    headers.push(request.headers.authorization);
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify({
        kind: "xiaoyi-executor",
        mode: "cloud",
        protocol: EXECUTION_PROTOCOL,
        version: "fixture",
      }),
    );
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => receiver.close(resolve)));
  const url = "http://127.0.0.1:" + receiver.address().port,
    other = "https://other.example.invalid";
  const cloud = new ExecutionClient(f.runtime);
  cloud.save({ url, key: oldKey });
  const reset = rejectWrite(f.store.db, "execution");
  try {
    assert.throws(
      () => cloud.save({ url: other, key: newKey }),
      /injected database/,
    );
  } finally {
    reset();
  }
  assert.equal(cloud.config().url, url);
  await cloud.test();
  assert.deepEqual(headers.splice(0), ["Bearer " + oldKey]);
  const options = {
    provider: "ark-image",
    name: "fixture",
    model: "fixture",
    allBots: true,
  };
  const connection = f.runtime.media.save({
    ...options,
    baseUrl: url,
    apiKey: oldKey,
  });
  const resetMedia = rejectWrite(f.store.db, "mediaConnections");
  try {
    assert.throws(
      () =>
        f.runtime.media.save({ ...connection, baseUrl: other, apiKey: newKey }),
      /injected database/,
    );
  } finally {
    resetMedia();
  }
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const ctx = {
    runtime: f.runtime,
    bot: f.bot,
    signal: new AbortController().signal,
  };
  await f.runtime.media.request(
    f.store.get("mediaConnections", connection.id),
    "/read-only",
    ctx,
  );
  assert.deepEqual(headers.splice(0), ["Bearer " + oldKey]);
  const remote = f.runtime.media.save({
    ...options,
    baseUrl: other,
    apiKey: oldKey,
  });
  const local = f.runtime.media.save({ ...remote, baseUrl: url, apiKey: "" });
  assert.equal(local.hasKey, false);
  await f.runtime.media.request(local, "/read-only", ctx);
  assert.deepEqual(headers.splice(0), [undefined]);
});

test("model and search rotations roll back together when a later workspace write fails", (t) => {
  const f = controlFixture(t),
    oldModel = key(),
    oldSearch = key();
  const bot = f.runtime.saveBot({
    name: "original",
    botKind: "main",
    model: "fixture",
    provider: "custom",
    baseUrl: "https://old.example.invalid/v1",
    apiKey: oldModel,
    webApiKey: oldSearch,
  });
  const reset = rejectWrite(f.store.db, "botWorkspaces");
  try {
    assert.throws(
      () =>
        f.runtime.saveBot({
          id: bot.id,
          name: "changed",
          provider: "custom",
          baseUrl: "https://new.example.invalid/v1",
          apiKey: key(),
          webApiKey: key(),
        }),
      /injected database/,
    );
  } finally {
    reset();
  }
  assert.equal(f.store.get("bots", bot.id).name, "original");
  assert.equal(
    f.store.get("modelConnections", bot.modelConnectionId).baseUrl,
    "https://old.example.invalid/v1",
  );
  for (const vault of [
    f.vault,
    new Vault(f.store.directory, { masterKey: "38".repeat(32) }),
  ]) {
    assert.equal(vault.get("model:" + bot.modelConnectionId), oldModel);
    assert.equal(vault.get("web:" + bot.id), oldSearch);
  }
});
