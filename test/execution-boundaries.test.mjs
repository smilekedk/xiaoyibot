import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync, promises as fs } from "node:fs";
import path from "node:path";
import http from "node:http";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime, Suspend, hash } from "../server/runtime.mjs";
import { runProcess } from "../server/tools.mjs";

function fixture(t) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(
    path.resolve("test-output/execution-boundaries-"),
  );
  const store = new Store(directory);
  const runtime = new Runtime(store, new Vault(directory), {
    autostart: false,
    browserHeadless: true,
    workspace: path.join(directory, "workspace"),
  });
  const bot = store.all("bots")[0];
  const task = runtime.enqueue({ botId: bot.id, goal: "核对操作边界" });
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  let n = 0;
  return {
    runtime,
    store,
    bot,
    task,
    execute: async (
      name,
      args,
      signal = new AbortController().signal,
      callId = `boundary_${n++}`,
    ) =>
      JSON.parse(
        await runtime.executeCall(
          store.get("tasks", task.id),
          runtime.getBot(bot.id),
          { id: callId, function: { name, arguments: JSON.stringify(args) } },
          signal,
        ),
      ),
  };
}

test("revoking permission while a tool resolves its resource prevents the pending write", async (t) => {
  const f = fixture(t);
  const tool = f.runtime.tools.get("file_write"),
    original = tool.resource;
  let release, entered;
  const gate = new Promise((r) => {
      release = r;
    }),
    ready = new Promise((r) => {
      entered = r;
    });
  tool.resource = async (...args) => {
    entered();
    await gate;
    return original(...args);
  };
  const pending = f.execute("file_write", {
    path: "revoked.txt",
    content: "不得写入",
    expectedHash: "",
  });
  await ready;
  f.runtime.saveBot({ id: f.bot.id, permissions: { files: false } });
  release();
  const result = await pending;
  assert.ok(
    result.error,
    "the old permission snapshot must not authorize a later write",
  );
  assert.equal(
    existsSync(path.join(f.runtime.workspace, "revoked.txt")),
    false,
  );
  assert.equal(f.store.all("artifacts").length, 0);
});

for (const change of ["pause", "revoke", "steer"])
  test(`${change} after a temporary file is written prevents committing it and removes that temporary file`, async (t) => {
    const f = fixture(t),
      controller = new AbortController();
    const original = fs.writeFile;
    fs.writeFile = async (file, ...args) => {
      const result = await original(file, ...args);
      if (
        String(file).startsWith(path.join(f.runtime.workspace, "paused.txt."))
      ) {
        if (change === "pause") {
          f.runtime.control(f.task.id, "pause");
          controller.abort();
        }
        if (change === "revoke")
          f.runtime.saveBot({ id: f.bot.id, permissions: { files: false } });
        if (change === "steer")
          f.runtime.control(f.task.id, "steer", "不要创建文件，先核对来源。");
      }
      return result;
    };
    t.after(() => {
      fs.writeFile = original;
    });
    await f.execute(
      "file_write",
      { path: "paused.txt", content: "不得提交", expectedHash: "" },
      controller.signal,
    );
    assert.equal(
      existsSync(path.join(f.runtime.workspace, "paused.txt")),
      false,
    );
    assert.deepEqual(await fs.readdir(f.runtime.workspace), []);
    if (change === "pause")
      assert.equal(f.store.get("tasks", f.task.id).status, "paused");
    assert.equal(f.store.all("artifacts").length, 0);
  });

test("a browser approval notices same-length changes beyond the text and input preview limits", async (t) => {
  const f = fixture(t);
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  let posts = 0;
  const website = http.createServer((request, response) => {
    if (request.url === "/publish") {
      posts++;
      response.end("published");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(
      `<html><body><p>${"长内容".repeat(7000)}</p><span id="tail">before</span><button id="change-tail" onclick="document.querySelector('#tail').textContent='after0'">修改末尾</button><form>${Array.from({ length: 65 }, (_, n) => `<input id="f${n}" value="before">`).join("")}<input id="visibility" type="checkbox"><button id="publish" type="button" onclick="fetch('/publish',{method:'POST'})">发布</button></form></body></html>`,
    );
  });
  await new Promise((r) => website.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => website.close(r)));
  const opened = await f.execute("browser_open", {
    url: `http://127.0.0.1:${website.address().port}`,
  });
  const action = {
    pageId: opened.pageId,
    actions: [{ kind: "click", target: "#publish", value: "" }],
  };
  for (const [i, mutation] of [
    { kind: "fill", target: "#f64", value: "after0" },
    { kind: "click", target: "#change-tail", value: "" },
    { kind: "click", target: "#visibility", value: "" },
  ].entries()) {
    const callId = `publish_${i}`;
    await assert.rejects(
      f.execute("browser_action", action, undefined, callId),
      (e) => e instanceof Suspend && e.status === "waiting_approval",
    );
    f.runtime.answer(`approval:${f.task.id}:${callId}`, true);
    await f.runtime.tools.get("browser_action").run(
      { pageId: opened.pageId, actions: [mutation] },
      {
        runtime: f.runtime,
        bot: f.runtime.getBot(f.bot.id),
        task: f.task,
        signal: new AbortController().signal,
      },
    );
    const result = await f.execute("browser_action", action, undefined, callId);
    assert.match(result.error || "", /授权后.*变化/, mutation.target);
    assert.equal(posts, 0);
  }
});

test("an already cancelled command never starts an operating-system process", async (t) => {
  const controller = new AbortController();
  controller.abort();
  const original = childProcess.spawn;
  let spawned = 0;
  childProcess.spawn = (...args) => {
    spawned++;
    return original(...args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = original;
    syncBuiltinESMExports();
  });
  await assert.rejects(
    runProcess(process.execPath, ["-e", "process.exit(0)"], {
      signal: controller.signal,
    }),
  );
  assert.equal(
    spawned,
    0,
    "cancellation must be checked before spawn, not after launch",
  );
});

test("a file edited externally while the replacement is prepared is not overwritten", async (t) => {
  const f = fixture(t);
  const target = path.join(f.runtime.workspace, "shared.txt");
  await fs.writeFile(target, "original");
  const original = fs.writeFile;
  fs.writeFile = async (file, ...args) => {
    const result = await original(file, ...args);
    if (String(file).startsWith(`${target}.`))
      await original(target, "human correction");
    return result;
  };
  t.after(() => {
    fs.writeFile = original;
  });
  const result = await f.execute("file_write", {
    path: "shared.txt",
    content: "stale replacement",
    expectedHash: hash("original"),
  });
  assert.ok(result.error, "the target version must be checked at commit time");
  assert.equal(await fs.readFile(target, "utf8"), "human correction");
  assert.deepEqual(await fs.readdir(f.runtime.workspace), ["shared.txt"]);
});

test("a waiting browser click revalidates approval after actionability changes", async (t) => {
  const f = fixture(t);
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  let posts = 0;
  const website = http.createServer((request, response) => {
    if (request.url === "/publish") {
      posts++;
      response.end("published");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(
      `<html><body><input id="title" value="reviewed"><button id="publish" disabled onclick="fetch('/publish',{method:'POST'})">发布</button><button id="change" onclick="document.querySelector('#title').value='different';document.querySelector('#publish').disabled=false">编辑并启用</button></body></html>`,
    );
  });
  await new Promise((r) => website.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => website.close(r)));
  const page = await f.execute("browser_open", {
    url: `http://127.0.0.1:${website.address().port}`,
  });
  const action = {
    pageId: page.pageId,
    actions: [{ kind: "click", target: "#publish", value: "" }],
  };
  await assert.rejects(
    f.execute("browser_action", action, undefined, "delayed"),
    (error) => error instanceof Suspend,
  );
  f.runtime.answer(`approval:${f.task.id}:delayed`, true);
  const pending = f.execute("browser_action", action, undefined, "delayed");
  for (
    let i = 0;
    i < 150 && f.store.call(`${f.task.id}:delayed`)?.status !== "started";
    i++
  )
    await new Promise((r) => setTimeout(r, 20));
  assert.equal(f.store.call(`${f.task.id}:delayed`)?.status, "started");
  await new Promise((r) => setTimeout(r, 100));
  await f.runtime.tools
    .get("browser_action")
    .run(
      {
        pageId: page.pageId,
        actions: [{ kind: "click", target: "#change", value: "" }],
      },
      {
        runtime: f.runtime,
        bot: f.runtime.getBot(f.bot.id),
        task: f.task,
        signal: new AbortController().signal,
      },
    );
  const result = await pending;
  assert.ok(result.error);
  assert.equal(
    posts,
    0,
    "changed content must never be published using a previous approval",
  );
});
