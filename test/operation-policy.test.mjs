import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime, Suspend, hash } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { fileResource } from "../server/file-access.mjs";

function fixture(t, policy) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/operation-policy-"));
  const store = new Store(path.join(directory, "data"));
  const runtime = new Runtime(
    store,
    new Vault(store.directory, { masterKey: "34".repeat(32) }),
    { autostart: false, workspace: path.join(directory, "work") },
  );
  store.patch("settings", "global", { operationPolicy: policy });
  const bot = store.all("bots")[0];
  const task = runtime.enqueue({ botId: bot.id, goal: "验证授权范围" });
  let n = 0;
  const execute = async (
    name,
    args,
    callId = `policy_${n++}`,
    currentTask = task,
  ) =>
    JSON.parse(
      await runtime.executeCall(
        store.get("tasks", currentTask.id),
        runtime.getBot(currentTask.botId),
        { id: callId, function: { name, arguments: JSON.stringify(args) } },
        new AbortController().signal,
      ),
    );
  const allow = (callId, currentTask = task) =>
    runtime.answer(`operation:${currentTask.id}:${callId}`, true);
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  return { runtime, store, bot, task, directory, execute, allow };
}
const waiting = (error) =>
  error instanceof Suspend && error.status === "waiting_approval";
test("all operations asks even for file reads, while context bookkeeping stays available", async (t) => {
  const f = fixture(t, "ask_all");
  writeFileSync(path.join(f.runtime.workspace, "a.txt"), "A");
  await assert.rejects(
    f.execute("file_read", { path: "a.txt" }, "read"),
    waiting,
  );
  f.allow("read");
  assert.equal(
    (await f.execute("file_read", { path: "a.txt" }, "read")).content,
    "A",
  );
  await assert.rejects(
    f.execute(
      "file_write",
      { path: "new.txt", content: "new", expectedHash: "" },
      "new",
    ),
    waiting,
  );
  assert.equal(existsSync(path.join(f.runtime.workspace, "new.txt")), false);
  assert.ok(
    !(
      await f.execute("context_checkpoint", {
        content: "正在等待本次文件操作授权",
      })
    ).error,
  );
});
test("balanced permits reads and new files but requires current approval for overwrite, move and delete", async (t) => {
  const f = fixture(t, "balanced");
  await f.execute("file_write", {
    path: "a.txt",
    content: "A",
    expectedHash: "",
  });
  assert.equal((await f.execute("file_read", { path: "a.txt" })).content, "A");
  const overwrite = { path: "a.txt", content: "B", expectedHash: hash("A") };
  await assert.rejects(f.execute("file_write", overwrite, "replace"), waiting);
  f.allow("replace");
  writeFileSync(path.join(f.runtime.workspace, "a.txt"), "human");
  assert.match(
    (await f.execute("file_write", overwrite, "replace")).error,
    /授权后/,
  );
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, "a.txt"), "utf8"),
    "human",
  );
  const move = {
    source: "a.txt",
    destination: "moved.txt",
    expectedHash: hash("human"),
  };
  await assert.rejects(f.execute("file_move", move, "move"), waiting);
  f.allow("move");
  assert.equal((await f.execute("file_move", move, "move")).operation, "move");
  assert.equal(existsSync(path.join(f.runtime.workspace, "a.txt")), false);
  const remove = { path: "moved.txt", expectedHash: hash("human") };
  await assert.rejects(f.execute("file_delete", remove, "remove"), waiting);
  f.runtime.answer(`operation:${f.task.id}:remove`, false);
  assert.match(
    (await f.execute("file_delete", remove, "remove")).error,
    /拒绝/,
  );
  assert.ok(existsSync(path.join(f.runtime.workspace, "moved.txt")));
});
test("workspace automatic allows multiple internal files and deletions but never grants future outside access", async (t) => {
  const f = fixture(t, "workspace_auto");
  await f.execute("file_write", {
    path: "a.txt",
    content: "A",
    expectedHash: "",
  });
  await f.execute("file_write", {
    path: "b.txt",
    content: "B",
    expectedHash: "",
  });
  await f.execute("file_write", {
    path: "a.txt",
    content: "AA",
    expectedHash: hash("A"),
  });
  assert.equal(
    (
      await f.execute("file_copy", {
        source: "a.txt",
        destination: "copy.txt",
        expectedHash: hash("AA"),
      })
    ).operation,
    "copy",
  );
  assert.equal(
    (
      await f.execute("file_move", {
        source: "b.txt",
        destination: "moved.txt",
        expectedHash: hash("B"),
      })
    ).operation,
    "move",
  );
  assert.equal(
    (
      await f.execute("file_delete", {
        path: "copy.txt",
        expectedHash: hash("AA"),
      })
    ).deleted,
    true,
  );
  const outside = path.join(f.directory, "outside.txt"),
    other = path.join(f.directory, "other.txt");
  writeFileSync(outside, "outside proof");
  writeFileSync(other, "other proof");
  await assert.rejects(
    f.execute("file_read", { path: outside }, "outside"),
    waiting,
  );
  const approval = f.store.get("approvals", `operation:${f.task.id}:outside`);
  assert.deepEqual(approval.resolvedPaths, [outside]);
  f.allow("outside");
  assert.equal(
    (await f.execute("file_read", { path: outside }, "outside")).content,
    "outside proof",
  );
  await assert.rejects(
    f.execute("file_read", { path: other }, "other"),
    waiting,
  );
  await assert.rejects(
    f.execute(
      "file_write",
      {
        path: outside,
        content: "changed",
        expectedHash: hash("outside proof"),
      },
      "outside-write",
    ),
    waiting,
  );
  f.allow("outside-write");
  const written = await f.execute(
    "file_write",
    { path: outside, content: "changed", expectedHash: hash("outside proof") },
    "outside-write",
  );
  assert.equal(written.external, true);
  assert.equal(path.join(written.workspace, written.path), outside);
  assert.equal(
    f.store.all("approvals").filter((a) => a.status === "pending").length,
    1,
  );
});
test("outside symlink retargeting invalidates approval and application data remains blocked", async (t) => {
  const f = fixture(t, "workspace_auto");
  const first = path.join(f.directory, "first"),
    second = path.join(f.directory, "second"),
    link = path.join(f.directory, "alias");
  mkdirSync(first);
  mkdirSync(second);
  writeFileSync(path.join(first, "document.txt"), "first");
  writeFileSync(path.join(second, "document.txt"), "second");
  symlinkSync(first, link, process.platform === "win32" ? "junction" : "dir");
  const args = { path: path.join(link, "document.txt") };
  await assert.rejects(f.execute("file_read", args, "link"), waiting);
  f.allow("link");
  unlinkSync(link);
  symlinkSync(second, link, process.platform === "win32" ? "junction" : "dir");
  assert.match((await f.execute("file_read", args, "link")).error, /授权后/);
  assert.match(
    (
      await f.execute("file_read", {
        path: path.join(f.store.directory, "xiaoyi.sqlite"),
      })
    ).error,
    /数据库和凭据/,
  );
});

test("a task stays bound to its original directory when the default alias is retargeted into private browser profiles", async (t) => {
  const f = fixture(t, "workspace_auto");
  const alias = path.join(f.directory, "workspace-alias");
  const profile = path.join(f.store.directory, "browsers", "legacy");
  mkdirSync(profile, { recursive: true });
  writeFileSync(path.join(f.runtime.workspace, "input.txt"), "allowed work");
  writeFileSync(path.join(profile, "input.txt"), "private profile material");
  symlinkSync(
    f.runtime.workspace,
    alias,
    process.platform === "win32" ? "junction" : "dir",
  );
  f.runtime.workspace = alias;
  assert.equal(
    (await f.execute("file_read", { path: "input.txt" })).content,
    "allowed work",
  );
  unlinkSync(alias);
  symlinkSync(
    profile,
    alias,
    process.platform === "win32" ? "junction" : "dir",
  );
  const result = await f.execute("file_read", { path: "input.txt" });
  assert.equal(result.content, "allowed work");
  assert.ok(!JSON.stringify(result).includes("private profile material"));
  await f.execute("file_write", {
    path: "unexpected.txt",
    content: "not allowed",
    expectedHash: "",
  });
  assert.equal(existsSync(path.join(profile, "unexpected.txt")), false);
  assert.throws(
    () =>
      f.runtime.enqueue({
        botId: f.bot.id,
        goal: "新任务不得使用内部资料目录",
      }),
    /浏览器资料|内部数据/,
  );
});
test("arbitrary terminal commands always require approval under a unified policy and tool denial still wins", async (t) => {
  const f = fixture(t, "workspace_auto");
  f.runtime.saveBot({ id: f.bot.id, permissions: { shell: "auto" } });
  const command = {
    command:
      process.platform === "win32"
        ? "Write-Output 'approved-fixture'"
        : "echo approved-fixture",
    timeoutSeconds: 10,
  };
  await assert.rejects(f.execute("terminal_run", command, "terminal"), waiting);
  f.allow("terminal");
  assert.match(
    (await f.execute("terminal_run", command, "terminal")).stdout,
    /approved-fixture/,
  );
  f.runtime.saveBot({ id: f.bot.id, permissions: { files: false } });
  assert.match(
    (
      await f.execute("file_write", {
        path: "blocked.txt",
        content: "no",
        expectedHash: "",
      })
    ).error,
    /文件权限/,
  );
});
test("move holds both source and destination locks without leaving a partial acquisition", async (t) => {
  const f = fixture(t, "workspace_auto");
  writeFileSync(path.join(f.runtime.workspace, "a.txt"), "A");
  const source = fileResource(path.join(f.runtime.workspace, "a.txt"));
  const destination = fileResource(path.join(f.runtime.workspace, "b.txt"));
  assert.ok(f.store.lock(destination, "other-task"));
  await assert.rejects(
    f.execute("file_move", {
      source: "a.txt",
      destination: "b.txt",
      expectedHash: hash("A"),
    }),
    (e) => e instanceof Suspend && e.status === "waiting_lock",
  );
  assert.ok(f.store.lock(source, "third-task"));
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, "a.txt"), "utf8"),
    "A",
  );
});
test("Bot network tools cannot read the control-plane bootstrap to grant themselves new permissions", async (t) => {
  const f = fixture(t, "workspace_auto");
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const api = await serve(f.runtime, { port: 0 });
  t.after(() => api.close());
  const result = await f.execute("web_read", {
    url: `${api.url}/api/bootstrap`,
  });
  assert.match(result.error, /管理接口/);
  assert.equal(JSON.stringify(result).includes(api.token), false);
});
