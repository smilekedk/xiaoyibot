import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { controlFixture } from "./control-fixture.mjs";
import { complete } from "../server/model.mjs";
import { artifactSnapshot } from "../server/artifacts.mjs";
import { runProcess } from "../server/tools.mjs";

const gate = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const pause = (ms = 15) => new Promise((r) => setTimeout(r, ms));
async function until(predicate) {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "condition timed out");
    await pause();
  }
}

for (const mode of ["read_only", "revoke", "cancel"]) {
  test(`long web source respects ${mode} before writing workspace files`, async (t) => {
    const f = controlFixture(t);
    f.runtime.saveBot({
      id: f.bot.id,
      webProvider: "deepseek",
      webKeySource: "separate",
      webApiKey: "audit-web-key-not-real",
      accessMode: mode === "read_only" ? "read_only" : "full",
    });
    const started = gate(),
      release = gate();
    const original = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = original;
      release.resolve();
    });
    globalThis.fetch = async () => {
      started.resolve();
      await release.promise;
      return new Response(
        JSON.stringify({
          title: "Audit source",
          content: "SOURCE ".repeat(5000),
        }),
      );
    };
    const task = f.root();
    const request = f.exec(task, "web_read", {
      url: "https://8.8.8.8/article",
    });
    await started.promise;
    if (mode === "revoke")
      f.runtime.saveBot({ id: f.bot.id, permissions: { files: false } });
    if (mode === "cancel") f.runtime.control(task.id, "cancel");
    release.resolve();
    const result = await request;
    assert.equal(
      f.store.all("artifacts").length,
      0,
      "read-only or revoked operation must not publish an artifact",
    );
    assert.equal(existsSync(path.join(f.runtime.workspace, "research")), false);
    if (mode === "read_only") {
      assert.ok(result.fullTextRef, JSON.stringify(result));
      const archived = await f.exec(task, "history_read", {
        ref: result.fullTextRef,
      });
      assert.match(archived.content, /SOURCE/);
    } else assert.ok(result.error, "a changed or cancelled request must stop");
  });
}

test(
  "a group changed to read-only prevents an in-flight browser download from committing",
  { timeout: 30000 },
  async (t) => {
    const release = gate();
    let downloadStarted = false;
    // Release a blocked test response before fixture cleanup closes its browser.
    t.after(() => release.resolve());
    const f = controlFixture(t, { browserHeadless: true });
    f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
    f.store.patch("settings", "global", { allowLocalNetwork: true });
    const group = f.runtime.saveGroup({
      name: "Download audit",
      members: [f.bot.id],
      leaderId: f.bot.id,
    });
    const website = http.createServer(async (req, res) => {
      if (req.url === "/download") {
        res.writeHead(200, {
          "Content-Disposition": 'attachment; filename="audit.txt"',
          "Content-Length": 8,
        });
        res.write("PART");
        downloadStarted = true;
        await release.promise;
        res.end("DONE");
        return;
      }
      res.setHeader("Content-Type", "text/html");
      res.end('<script>setTimeout(()=>location.href="/download", 50)</script>');
    });
    await new Promise((r) => website.listen(0, "127.0.0.1", r));
    t.after(async () => {
      release.resolve();
      website.closeAllConnections();
      await new Promise((r) => website.close(r));
    });
    const events = [];
    const record = f.runtime.record.bind(f.runtime);
    f.runtime.record = (kind, ...args) => {
      events.push(kind);
      return record(kind, ...args);
    };
    const task = f.runtime.enqueue({
      botId: f.bot.id,
      conversationId: `group:${group.id}`,
      goal: "Download",
    });
    const opening = f.exec(task, "browser_open", {
      url: `http://127.0.0.1:${website.address().port}`,
    });
    // Do not wait for the page observation before releasing the response: a
    // navigation that starts a download can itself delay that observation.
    await until(() => downloadStarted);
    f.runtime.saveGroup({ id: group.id, accessMode: "read_only" });
    release.resolve();
    const opened = await opening;
    assert.ok(opened.pageId, JSON.stringify(opened));
    await until(() =>
      events.some((e) => ["download_complete", "download_failed"].includes(e)),
    );
    assert.equal(
      f.store.all("artifacts").length,
      0,
      "new group restriction must stop the late download",
    );
    const downloads = path.join(f.runtime.workspace, "downloads");
    assert.deepEqual(existsSync(downloads) ? readdirSync(downloads) : [], []);
  },
);

test("a child closing stdin early cannot crash the executor", () => {
  // Isolate the unhandled stream error so a regression cannot kill the test runner.
  const script = `import { runProcess } from './server/tools.mjs';
    try {
      await runProcess(process.execPath, ['-e', 'process.exit(0)'], { input: 'x'.repeat(8 * 1024 * 1024) });
      console.log('finished');
    } catch (error) { console.log('handled:' + error.message); }`;
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { encoding: "utf8", timeout: 15000, windowsHide: true },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /finished|handled:/);
  assert.doesNotMatch(child.stderr, /Unhandled 'error' event/);
});

test(
  "POSIX cancellation stops the command's descendants",
  { skip: process.platform === "win32", timeout: 15000 },
  async (t) => {
    const f = controlFixture(t);
    const marker = path.join(f.directory, "child-active.txt");
    const script = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => fs.appendFileSync(${JSON.stringify(marker)}, '.'), 25);`;
    const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(script)}], {stdio: 'inherit'}); setInterval(() => {}, 1000);`;
    const controller = new AbortController();
    const running = runProcess(process.execPath, ["-e", parent], {
      signal: controller.signal,
    });
    const stopped = assert.rejects(running, /中断/);
    t.after(() => controller.abort());
    await until(() => existsSync(marker));
    controller.abort();
    await stopped;
    const final = readFileSync(marker, "utf8");
    await pause(150);
    assert.equal(
      readFileSync(marker, "utf8"),
      final,
      "no descendant may keep writing after cancellation finishes",
    );
  },
);

test("model redirects cannot forward the conversation to another endpoint", async (t) => {
  let forwarded = 0;
  const destination = http.createServer(async (req, res) => {
    for await (const _ of req) {
      /* drain test request */
    }
    forwarded++;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: "Unexpected redirect accepted",
            },
          },
        ],
      }),
    );
  });
  await new Promise((r) => destination.listen(0, "127.0.0.1", r));
  const provider = http.createServer(async (req, res) => {
    for await (const _ of req) {
      /* drain test request */
    }
    res.writeHead(307, {
      Location: `http://127.0.0.1:${destination.address().port}/unconfigured`,
    });
    res.end();
  });
  await new Promise((r) => provider.listen(0, "127.0.0.1", r));
  t.after(async () => {
    for (const server of [provider, destination]) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
  let error;
  try {
    await complete(
      {
        provider: "custom",
        model: "audit",
        baseUrl: `http://127.0.0.1:${provider.address().port}`,
      },
      [{ role: "user", content: "Private audit conversation" }],
      [],
      "test-key-not-real",
    );
  } catch (caught) {
    error = caught;
  }
  assert.equal(
    forwarded,
    0,
    "307 must not forward the prompt to an unconfigured endpoint",
  );
  assert.ok(error);
  assert.equal(error.retryable, false);
});

test("browser screenshots retain a verified artifact version", async (t) => {
  const f = controlFixture(t, { browserHeadless: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const website = http.createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<h1>Screenshot audit</h1>");
  });
  await new Promise((r) => website.listen(0, "127.0.0.1", r));
  t.after(async () => {
    website.closeAllConnections();
    await new Promise((r) => website.close(r));
  });
  const task = f.root();
  const page = await f.exec(task, "browser_open", {
    url: `http://127.0.0.1:${website.address().port}`,
  });
  const shot = await f.exec(task, "browser_screenshot", {
    pageId: page.pageId,
  });
  assert.ok(shot.artifactId, JSON.stringify(shot));
  const artifact = f.store.get("artifacts", shot.artifactId);
  const source = path.join(f.runtime.workspace, artifact.path);
  const original = readFileSync(source);
  const snapshot = await artifactSnapshot(f.store, artifact, source);
  writeFileSync(source, "Changed after capture");
  assert.deepEqual(
    readFileSync(snapshot),
    original,
    "old screenshot must not silently become changed file content",
  );
  assert.equal(artifact.workspace, f.runtime.workspace);
  assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
  f.runtime.saveBot({ id: f.bot.id, permissions: { files: false } });
  assert.match(
    (await f.exec(task, "browser_screenshot", { pageId: page.pageId })).error,
    /文件权限/,
  );
  f.runtime.saveBot({
    id: f.bot.id,
    permissions: { files: true },
    accessMode: "read_only",
  });
  assert.match(
    (await f.exec(task, "browser_screenshot", { pageId: page.pageId })).error,
    /只读/,
  );
  assert.equal(f.store.all("artifacts").length, 1);
});

test("an edited one-shot plan remains due while its previous run is active", async (t) => {
  const f = controlFixture(t);
  const due = Date.now() - 60000;
  const older = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "Previous interval run",
    source: "schedule:edited-once",
  });
  f.store.patch("tasks", older.id, { status: "paused" });
  f.store.put("schedules", {
    id: "edited-once",
    botId: f.bot.id,
    kind: "once",
    at: new Date(due).toISOString(),
    nextRunAt: due,
    enabled: true,
    prompt: "New one-shot work",
  });
  f.runtime.tick();
  assert.equal(
    f.store.get("schedules", "edited-once").enabled,
    true,
    "busy must not consume one-shot work",
  );
  assert.equal(f.store.get("schedules", "edited-once").nextRunAt, due);
  f.store.patch("tasks", older.id, { status: "completed" });
  f.runtime.complete = async () => ({ role: "assistant", content: "Done" });
  f.runtime.tick();
  await until(() =>
    f.store.all("tasks").some((task) => task.goal === "New one-shot work"),
  );
  assert.equal(f.store.get("schedules", "edited-once").enabled, false);
  f.runtime.tick();
  assert.equal(
    f.store.all("tasks").filter((task) => task.goal === "New one-shot work")
      .length,
    1,
  );
});

test("a one-shot occurrence enqueued before interruption is not duplicated", async (t) => {
  const f = controlFixture(t);
  const due = Date.now() - 60000;
  const schedule = {
    id: "interrupted-once",
    botId: f.bot.id,
    kind: "once",
    at: new Date(due).toISOString(),
    nextRunAt: due,
    enabled: true,
    prompt: "Already enqueued",
  };
  f.store.put("schedules", schedule);
  const existing = f.runtime.enqueue({
    botId: f.bot.id,
    goal: schedule.prompt,
    source: `schedule:${schedule.id}`,
    dedupeKey: `${schedule.id}:${due}`,
  });
  f.store.patch("tasks", existing.id, { status: "paused" });
  await f.restart();
  f.runtime.tick();
  assert.equal(f.store.get("schedules", schedule.id).enabled, false);
  assert.equal(f.store.all("tasks").length, 1);
});
