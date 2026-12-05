import { _electron as electron } from "playwright";
import { mkdirSync, mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { Store } from "../server/store.mjs";
import { Runtime } from "../server/runtime.mjs";
import { Vault } from "../server/vault.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/desktop-observation-"));
const executablePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : undefined;
let app, runtime, store;
try {
  app = await electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: ["."] }),
    env: { ...process.env, XIAOYI_DESKTOP_DATA: path.join(directory, "app") },
  });
  const page = await app.firstWindow();
  await page
    .getByRole("button", { name: "保存并进入工作台", exact: true })
    .waitFor();
  // The fixture replaces only this test application's own page.
  await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    await win.loadURL(
      `data:text/html,${encodeURIComponent('<!doctype html><title>Desktop observation fixture</title><body><label>Article title <input id="editor" aria-label="Article title" value="Reviewed text"></label><button id="publish" onclick="window.posts++;document.querySelector(\'#result\').textContent=window.posts">Publish fixture</button><p id="result">0</p><script>window.posts=0</script></body>')}`,
    );
    win.show();
    win.focus();
  });
  const processId = await app.evaluate(() => process.pid);
  const open = () => {
    store = new Store(path.join(directory, "engine"));
    runtime = new Runtime(store, new Vault(store.directory), {
      autostart: false,
      workspace: path.join(directory, "workspace"),
    });
  };
  open();
  const bot = runtime.saveBot({
    id: store.all("bots")[0].id,
    permissions: { desktop: "auto" },
  });
  const task = runtime.enqueue({ botId: bot.id, goal: "检查当前窗口后再操作" });
  let n = 0;
  const execute = async (name, args, selectedTask = task) =>
    JSON.parse(
      await runtime.executeCall(
        store.get("tasks", selectedTask.id),
        runtime.getBot(bot.id),
        {
          id: `observation_${n++}`,
          function: { name, arguments: JSON.stringify(args) },
        },
        new AbortController().signal,
      ),
    );
  const click = () =>
    execute("desktop_click", {
      processId,
      automationId: "",
      name: "Publish fixture",
    });
  assert.match((await click()).error, /desktop_inspect/);
  const inspected = await execute("desktop_inspect", { processId });
  assert.ok(inspected.identity?.stateHash, JSON.stringify(inspected));
  assert.ok(inspected.identity.startedAt);
  const captured = await execute("desktop_screenshot", { processId });
  const artifact = store.get("artifacts", captured.artifactId);
  assert.ok(artifact, JSON.stringify(captured));
  assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
  assert.equal(artifact.workspace, runtime.workspace);
  assert.ok(artifact.size > 100);
  assert.deepEqual(readdirSync(path.join(store.directory, "captures")), []);
  const otherTask = runtime.enqueue({ botId: bot.id, goal: "另一个独立任务" });
  const crossTask = await execute(
    "desktop_click",
    { processId, automationId: "", name: "Publish fixture" },
    otherTask,
  );
  assert.match(crossTask.error, /desktop_inspect/);
  assert.equal(await page.evaluate(() => window.posts), 0);
  await page.locator("#editor").fill("Changed after observation");
  assert.match((await click()).error, /窗口.*变化/);
  assert.equal(await page.evaluate(() => window.posts), 0);
  await execute("desktop_inspect", { processId });
  const clicked = await click();
  assert.equal(clicked.clicked, true, JSON.stringify(clicked));
  assert.equal(await page.evaluate(() => window.posts), 1);
  assert.match((await click()).error, /desktop_inspect/);
  await execute("desktop_inspect", { processId });
  await runtime.close();
  store.close();
  open();
  assert.match((await click()).error, /desktop_inspect/);
  assert.equal(await page.evaluate(() => window.posts), 1);
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(
      {
        noObservationBlocked: true,
        sameBotOtherTaskBlocked: true,
        staleControlValueBlocked: true,
        freshObservedClick: true,
        observationConsumed: true,
        restartRequiresInspection: true,
        screenshotHasVersionAndWorkspace: true,
        temporaryCaptureRemoved: true,
      },
      null,
      2,
    ),
  );
  console.log(
    `Desktop observation passed: real Windows control tree, stale input rejection, fresh click, one-use observation and restart invalidation. ${directory}`,
  );
} finally {
  await runtime?.close();
  store?.close();
  await app?.close();
}
