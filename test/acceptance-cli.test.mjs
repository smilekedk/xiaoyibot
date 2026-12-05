import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { sourceManifest } from "../scripts/lib/source-manifest.mjs";
import { acquireInstance } from "../server/instance.mjs";

async function rehearsal(
  t,
  {
    wallSeconds = 3,
    lease = false,
    preload = "",
    parentPreload = "",
    reason = "wall_time_limit",
    postsExpected = 1,
    hasRoot = true,
  },
) {
  fs.mkdirSync("test-output", { recursive: true });
  const folder = fs.mkdtempSync(path.resolve("test-output/acceptance-cli-")),
    dataDirectory = path.join(folder, "data"),
    outputDirectory = path.join(folder, "out");
  let posts = 0;
  const server = http.createServer(async (req) => {
    for await (const chunk of req) {
    }
    posts++;
    fs.writeFileSync(path.join(folder, "http-arrived"), "received");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  let store = new Store(dataDirectory);
  const vault = new Vault(dataDirectory),
    runtime = new Runtime(store, vault, {
      autostart: false,
      workspace: path.join(folder, "work"),
    });
  const bot = runtime.saveBot({
    id: store.all("bots")[0].id,
    provider: "custom",
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    model: "offline-only",
    apiKey: "offline-fixture-key",
    outputMode: "custom",
    maxOutputTokens: 1000,
  });
  await runtime.close();
  store.close();
  const manifest = sourceManifest(),
    manifestFile = path.join(folder, "manifest.json");
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const spec = {
    id: "offline-cli-single-grant",
    botId: bot.id,
    goal: "Perform the offline fault rehearsal.",
    siteOrigin: "https://cms.test",
    version: manifest.version,
    manifestHash: manifest.manifestHash,
    authorization: "Offline local HTTP rehearsal only",
    limits: { wallSeconds, tokens: 200000, publicArticles: 1 },
  };
  const configFile = path.join(folder, "config.json");
  fs.writeFileSync(
    configFile,
    JSON.stringify({ spec, dataDirectory, outputDirectory, manifestFile }),
  );
  const preloader = path.join(folder, "preload.mjs");
  const moduleURL = (name) =>
    JSON.stringify(pathToFileURL(path.resolve(name)).href);
  fs.writeFileSync(
    preloader,
    `import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {Runtime} from ${moduleURL("server/runtime.mjs")};
import {Vault} from ${moduleURL("server/vault.mjs")};
const block = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (process.send) { ${preload} } else { ${parentPreload} }
`,
  );
  const execute = () =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--import",
          pathToFileURL(preloader).href,
          "scripts/acceptance.mjs",
          configFile,
        ],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      let output = "";
      child.stdout.on("data", (b) => (output += b));
      child.stderr.on("data", (b) => (output += b));
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, output }));
      t.after(() => child.kill());
    });
  if (lease) {
    const releaseLease = acquireInstance(dataDirectory),
      timer = setTimeout(releaseLease, 11500);
    t.after(() => {
      clearTimeout(timer);
      releaseLease();
    });
  }
  const result = await execute();
  assert.equal(result.code, 1, result.output);
  assert.equal(posts, postsExpected, result.output);
  store = new Store(dataDirectory);
  t.after(() => store.close());
  const run = store.get("acceptanceRuns", spec.id),
    budget = store.get("modelBudgets", spec.id);
  assert.equal(run.state, "stopped", result.output);
  assert.equal(run.reason, reason, result.output);
  assert.equal(run.deadline - run.startedAt, wallSeconds * 1000);
  if (reason === "wall_time_limit")
    assert.ok(
      run.elapsedMs >= wallSeconds * 1000 &&
        run.elapsedMs < wallSeconds * 1000 + 1500,
      run.elapsedMs,
    );
  assert.equal(store.all("tasks").length, hasRoot ? 1 : 0);
  if (hasRoot) assert.equal(store.get("tasks", run.rootId).status, "paused");
  if (postsExpected)
    assert.equal(
      budget.budget.pending.length,
      1,
      "a canceled POST has unknown usage, not zero",
    );
  else assert.equal(budget, null);
  assert.ok(fs.existsSync(path.join(outputDirectory, "reconciliation.json")));
  const release = acquireInstance(dataDirectory);
  release();
  const again = await execute();
  assert.equal(again.code, 1);
  assert.equal(posts, postsExpected);
  assert.equal(store.get("acceptanceRuns", spec.id).startedAt, run.startedAt);
}

test(
  "CLI waits for an old lease, runs one local request, stops at its deadline and refuses reset",
  { timeout: 45000 },
  (t) => rehearsal(t, { lease: true }),
);

test(
  "slow credential startup and slow submission do not trigger the execution heartbeat or extend the deadline",
  { timeout: 55000 },
  (t) =>
    rehearsal(t, {
      wallSeconds: 16,
      preload: `
    const redact = Vault.prototype.redact; let warm = false;
    Vault.prototype.redact = function(value, ...args) {
      if (!warm) { if (value !== '') throw Error('Credentials were not warmed before submission'); block(11000); warm = true; }
      return redact.call(this, value, ...args);
    };
    const enqueue = Runtime.prototype.enqueue;
    Runtime.prototype.enqueue = function(...args) { if (!warm) throw Error('Cold enqueue'); block(11000); return enqueue.apply(this, args); };
  `,
    }),
);

test(
  "a wedged submission stops at the durable original deadline before creating a task or calling a model",
  { timeout: 20000 },
  (t) =>
    rehearsal(t, {
      postsExpected: 0,
      hasRoot: false,
      preload: `Runtime.prototype.enqueue = function() { block(60000); throw Error('The parent must stop this worker'); };`,
    }),
);

test(
  "a forced worker exit reconciles its running task without dropping the in-flight budget reservation",
  { timeout: 40000 },
  (t) =>
    rehearsal(t, {
      wallSeconds: 20,
      reason: "executor_unresponsive",
      parentPreload: `
      const write = fs.writeFileSync;
      fs.writeFileSync = function(file, ...args) {
        if (String(file).endsWith('watchdog-stop.json')) throw Object.assign(Error('Stop latch denied'), {code:'EACCES'});
        return write(file, ...args);
      };
      syncBuiltinESMExports();
    `,
      preload: `
    const start = Runtime.prototype.start;
    Runtime.prototype.start = function(...args) {
      const result = start.apply(this, args);
      setInterval(() => { if (fs.existsSync(new URL('./http-arrived', import.meta.url))) block(60000); }, 100);
      return result;
    };
  `,
    }),
);

test(
  "a busy worker observes the parent's durable stop before its queued IPC or first HTTP dispatch",
  { timeout: 20000 },
  (t) =>
    rehearsal(t, {
      wallSeconds: 10,
      reason: "executor_unresponsive",
      postsExpected: 0,
      parentPreload: `
      const poll = setInterval(() => {
        if (!fs.existsSync(new URL('./ready-to-dispatch', import.meta.url))) return;
        clearInterval(poll);
        fs.writeFileSync(new URL('./out/watchdog-stop.json', import.meta.url), JSON.stringify({
          runId:'offline-cli-single-grant', reason:'executor_unresponsive', at:new Date().toISOString()
        }), {flag:'wx'});
        fs.writeFileSync(new URL('./stop-recorded', import.meta.url), '1');
      }, 10); poll.unref();
    `,
      preload: `
      const start = Runtime.prototype.start;
      Runtime.prototype.start = function(...args) {
        const prepare = this.contexts.prepare.bind(this.contexts);
        this.contexts.prepare = (...args) => {
          const result = prepare(...args);
          fs.writeFileSync(new URL('./ready-to-dispatch', import.meta.url), '1');
          const deadline=Date.now()+5000;
          while (!fs.existsSync(new URL('./stop-recorded', import.meta.url)) && Date.now()<deadline) block(20);
          return result;
        };
        return start.apply(this,args);
      };
    `,
    }),
);
