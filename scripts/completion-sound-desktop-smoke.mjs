import { _electron as electron } from "playwright";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Store, now } from "../server/store.mjs";

fs.mkdirSync("test-output", { recursive: true });
const directory = fs.mkdtempSync(path.resolve("test-output/completion-sound-"));
const env = { ...process.env, XIAOYI_DESKTOP_DATA: directory };
delete env.ELECTRON_RUN_AS_NODE;
let app, store;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  app = await electron.launch({ args: ["."], env, timeout: 45000 });
  const page = await app.firstWindow();
  await page.locator(".app-shell").waitFor({ timeout: 45000 });
  const base = new URL(page.url()).origin;
  const { token } = await (await fetch(base + "/api/bootstrap")).json();
  const api = async (route, body) => {
    const response = await fetch(base + "/api/" + route, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.ok(response.ok, `${route}: ${response.status}`);
    return response.json();
  };
  const state = await api("state");
  store = new Store(path.join(directory, "data"));
  const task = (id, parentId) =>
    store.put("tasks", {
      id,
      rootId: parentId || id,
      parentId,
      botId: state.bots[0].id,
      conversationId: "bot:" + state.bots[0].id,
      goal: "Isolated notification fixture",
      source: "chat",
      status: "paused",
      createdAt: now(),
    });
  const finish = async (id) => {
    store.patch("tasks", id, { status: "completed", completedAt: now() });
    // Notify the isolated app's normal SSE consumers; no real-model call.
    await api("settings", {});
  };
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.__soundEvents = [];
    const win = BrowserWindow.getAllWindows()[0];
    win.webContents.on("audio-state-changed", (event) => {
      globalThis.__soundEvents.push({
        audible: event.audible,
        visible: win.isVisible(),
      });
    });
    win.close();
  });
  assert.equal(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].isVisible(),
    ),
    false,
  );
  const sounds = () =>
    app.evaluate(() => globalThis.__soundEvents.filter((e) => e.audible));
  task("sound-root");
  task("sound-child", "sound-root");
  await finish("sound-child");
  await pause(900);
  assert.equal((await sounds()).length, 0, "child handoff must not ring");
  await finish("sound-root");
  const deadline = Date.now() + 8000;
  while (!(await sounds()).length && Date.now() < deadline) await pause(100);
  assert.deepEqual(
    await sounds(),
    [{ audible: true, visible: false }],
    "root completion rings in the tray",
  );
  await pause(1800);
  await page.reload();
  await page.locator(".app-shell").waitFor();
  await pause(1000);
  assert.equal(
    (await sounds()).length,
    1,
    "reload must not replay a consumed cue",
  );
  await api("settings", { completionSound: false });
  task("sound-muted");
  await finish("sound-muted");
  await pause(900);
  await api("settings", { completionSound: true });
  await pause(900);
  assert.equal(
    (await sounds()).length,
    1,
    "muting does not defer a bell until unmute",
  );
  await api("settings", { completionVolume: 0 });
  task("sound-zero-volume");
  await finish("sound-zero-volume");
  await pause(1000);
  assert.equal((await sounds()).length, 1, "zero volume must produce no audio");
  await api("settings", { completionVolume: 0.35 });
  await pause(800);
  assert.equal((await sounds()).length, 1, "raising volume cannot replay the silent completion");
  fs.writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(
      {
        version: state.version,
        trayCompletion: true,
        childSilent: true,
        reloadSilent: true,
        muteSilent: true,
        sounds: await sounds(),
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({ passed: true, directory, sounds: await sounds() }),
  );
} finally {
  store?.close();
  if (app) {
    const closed = app.waitForEvent("close", { timeout: 15000 });
    await app.evaluate(({ app }) => setTimeout(() => app.quit(), 0));
    await closed;
    assert.equal(
      fs.existsSync(path.join(directory, "data/executor.lock")),
      false,
    );
  }
}
