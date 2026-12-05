import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmdirSync,
} from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

const output = path.resolve("test-output");
mkdirSync(output, { recursive: true });
const complete = async () => ({ role: "assistant", content: "本机验证完成" });
function fixture(t) {
  const directory = mkdtempSync(path.join(output, "workspace-"));
  const store = new Store(path.join(directory, "data"));
  const vault = new Vault(store.directory);
  const runtime = new Runtime(store, vault, { autostart: false, complete });
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  return { directory, store, vault, runtime, bot: store.all("bots")[0] };
}

test("workspace onboarding gates execution, switches real file tools and preserves old artifact links after restart", async (t) => {
  const f = fixture(t);
  assert.equal(f.runtime.workspaceReady, false);
  assert.throws(
    () => f.runtime.enqueue({ botId: f.bot.id, goal: "尚未设置" }),
    /先设置/,
  );
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, apiKey: "workspace-fixture-secret" });
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const request = async (endpoint, body) => {
    const response = await fetch(`${server.url}/api/${endpoint}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${server.token}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { response, data: await response.json() };
  };
  const first = path.join(f.directory, "工作区 A");
  assert.equal(
    (await request("workspace", { path: first })).response.status,
    200,
  );
  assert.equal(f.runtime.workspace, first);
  assert.equal(f.store.get("settings", "global").allowLocalNetwork, true);
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "保存原成果" });
  const result = JSON.parse(
    await f.runtime.executeCall(
      task,
      f.bot,
      {
        id: "save-old",
        type: "function",
        function: {
          name: "file_write",
          arguments: JSON.stringify({
            path: "report.md",
            content: "原工作区的成果",
            expectedHash: "",
          }),
        },
      },
      new AbortController().signal,
    ),
  );
  assert.equal(
    readFileSync(path.join(first, "report.md"), "utf8"),
    "原工作区的成果",
  );
  f.store.patch("tasks", task.id, { status: "completed" });
  const second = path.join(f.directory, "工作区 B");
  assert.equal(
    (await request("workspace", { path: second })).response.status,
    200,
  );
  writeFileSync(path.join(second, "report.md"), "新目录中的同名文件");
  const oldArtifact = await fetch(`${server.url}/api/artifact/${result.id}`, {
    headers: { Authorization: `Bearer ${server.token}` },
  });
  assert.equal(await oldArtifact.text(), "原工作区的成果");
  assert.equal(
    f.vault.get(`model:${f.store.get("bots", f.bot.id).modelConnectionId}`),
    "workspace-fixture-secret",
  );
  const nextTask = f.runtime.enqueue({ botId: f.bot.id, goal: "保存新成果" });
  await f.runtime.executeCall(
    nextTask,
    f.bot,
    {
      id: "save-new",
      type: "function",
      function: {
        name: "file_write",
        arguments: JSON.stringify({
          path: "new.md",
          content: "新成果",
          expectedHash: "",
        }),
      },
    },
    new AbortController().signal,
  );
  assert.equal(readFileSync(path.join(second, "new.md"), "utf8"), "新成果");
  assert.equal(existsSync(path.join(first, "new.md")), false);
  await f.runtime.close();
  const reopened = new Runtime(f.store, f.vault, {
    autostart: false,
    complete,
  });
  t.after(() => reopened.close());
  assert.equal(reopened.workspace, second);
  assert.equal(reopened.workspaceReady, true);
  assert.equal(f.store.get("artifacts", result.id).workspace, first);
});

test("invalid or busy workspace changes leave the previous directory and configuration intact", async (t) => {
  const f = fixture(t);
  const first = path.join(f.directory, "first");
  await f.runtime.setWorkspace(first);
  await assert.rejects(f.runtime.setWorkspace("relative/folder"), /完整/);
  await assert.rejects(f.runtime.setWorkspace(f.store.directory), /应用数据/);
  await assert.rejects(f.runtime.setWorkspace(f.directory), /应用数据/);
  const file = path.join(f.directory, "not-a-directory.txt");
  writeFileSync(file, "keep");
  await assert.rejects(f.runtime.setWorkspace(file), /无法使用/);
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "未完成任务" });
  const second = path.join(f.directory, "second");
  await assert.rejects(f.runtime.setWorkspace(second), /未完成/);
  assert.equal(existsSync(second), false);
  f.runtime.control(task.id, "pause");
  await assert.rejects(f.runtime.setWorkspace(second), /未完成/);
  assert.equal(f.runtime.workspace, first);
  assert.equal(f.store.get("settings", "global").workspace, first);
  assert.equal(f.runtime.workspaceChanging, false);
  assert.equal(readFileSync(file, "utf8"), "keep");
  f.runtime.control(task.id, "cancel");
  await f.runtime.setWorkspace(second);
  assert.equal(f.runtime.workspace, second);
});

test("a missing saved workspace prompts selection and does not silently fall back or start schedules", async (t) => {
  const f = fixture(t);
  const selected = path.join(f.directory, "removable-folder");
  await f.runtime.setWorkspace(selected);
  await f.runtime.close();
  // Remove only this empty fixture folder; no recursive cleanup is needed.
  rmdirSync(selected);
  f.store.put("schedules", {
    id: "waiting-for-workspace",
    name: "等待工作区",
    botId: f.bot.id,
    kind: "interval",
    minutes: 1,
    prompt: "检查",
    enabled: true,
    nextRunAt: Date.now() - 1000,
  });
  const reopened = new Runtime(f.store, f.vault, {
    autostart: false,
    complete,
  });
  t.after(() => reopened.close());
  assert.equal(reopened.workspaceReady, false);
  assert.match(reopened.workspaceError, /无法访问/);
  assert.equal(existsSync(selected), false);
  reopened.tick();
  assert.equal(f.store.all("tasks").length, 0);
  assert.equal(f.store.get("schedules", "waiting-for-workspace").enabled, true);
  await reopened.setWorkspace(selected);
  assert.equal(reopened.workspaceReady, true);
  reopened.tick();
  assert.equal(f.store.all("tasks").length, 1);
});

test("browser profile directories cannot become a workspace and unsafe saved choices are blocked after restart", async (t) => {
  const f = fixture(t);
  const profile = path.join(f.store.directory, "browsers", "legacy-bot");
  mkdirSync(profile, { recursive: true });
  writeFileSync(
    path.join(profile, "private-profile.txt"),
    "private login data",
  );
  await assert.rejects(f.runtime.setWorkspace(profile), /浏览器资料|内部数据/);
  const allowed = path.join(f.store.directory, "workspace");
  await f.runtime.setWorkspace(allowed);
  assert.equal(f.runtime.workspaceReady, true);
  await f.runtime.close();
  f.store.patch("settings", "global", {
    workspace: profile,
    workspaceConfigured: true,
  });
  const restarted = new Runtime(f.store, f.vault, { autostart: false });
  try {
    assert.equal(restarted.workspaceReady, false);
    assert.match(restarted.workspaceError, /浏览器资料|内部数据/);
    assert.throws(
      () => restarted.enqueue({ botId: f.bot.id, goal: "不应启动" }),
      /工作区域/,
    );
    assert.equal(
      readFileSync(path.join(profile, "private-profile.txt"), "utf8"),
      "private login data",
    );
    await restarted.setWorkspace(allowed);
    assert.equal(restarted.workspaceReady, true);
  } finally {
    await restarted.close();
  }
});
