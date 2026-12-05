import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import http from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  symlinkSync,
  renameSync,
} from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { reviewScope } from "../server/content-reviews.mjs";

const output = path.resolve("test-output");
mkdirSync(output, { recursive: true });
function fixture(t, options = {}) {
  const directory = mkdtempSync(path.join(output, "bot-spaces-"));
  const store = new Store(path.join(directory, "data")),
    vault = new Vault(store.directory);
  const runtime = new Runtime(store, vault, {
    workspace: path.join(directory, "legacy"),
    autostart: false,
    ...options,
  });
  store.patch("settings", "global", { operationPolicy: "workspace_auto" });
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  const main = (name) =>
    runtime.saveBot({ name, botKind: "main", model: "deepseek-flash" });
  const configure = (bot) =>
    runtime.botWorkspaces.setDirectory(
      bot.botWorkspaceId,
      path.join(directory, bot.name),
    );
  const call = (task, bot, name, args, key = name) =>
    runtime
      .executeCall(
        task,
        bot,
        {
          id: key,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
        new AbortController().signal,
      )
      .then(JSON.parse);
  return { directory, store, vault, runtime, main, configure, call };
}

test(
  "concurrent browser downloads retain their task's workspace after asynchronous browser events",
  { timeout: 30000 },
  async (t) => {
    const f = fixture(t, { browserHeadless: true });
    f.store.patch("settings", "global", { allowLocalNetwork: true });
    const website = http.createServer((req, res) => {
      const who = req.url.startsWith("/A") ? "A" : "B";
      if (req.url.endsWith("/download")) {
        res.writeHead(200, {
          "Content-Disposition": 'attachment; filename="result.txt"',
          "Content-Type": "application/octet-stream",
        });
        res.end(`Downloaded by ${who}`);
      } else {
        res.setHeader("Content-Type", "text/html");
        res.end(
          `<p>${who} workspace</p><script>setTimeout(()=>location.href='/${who}/download', 300)</script>`,
        );
      }
    });
    await new Promise((resolve) => website.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
      website.closeAllConnections();
      await new Promise((resolve) => website.close(resolve));
    });
    const bots = [f.main("A"), f.main("B")];
    for (const bot of bots) {
      await f.configure(bot);
      f.runtime.saveBot({ id: bot.id, permissions: { browser: "auto" } });
    }
    const tasks = bots.map((bot) =>
      f.runtime.enqueue({ botId: bot.id, goal: `Download ${bot.name}` }),
    );
    const results = await Promise.all(
      tasks.map((task, i) =>
        f.call(task, f.runtime.getBot(bots[i].id), "browser_open", {
          url: `http://127.0.0.1:${website.address().port}/${bots[i].name}`,
        }),
      ),
    );
    for (const result of results)
      assert.ok(result.pageId, JSON.stringify(result));
    const deadline = Date.now() + 10000;
    while (f.store.all("artifacts").length < 2 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    for (const [i, task] of tasks.entries()) {
      const artifacts = f.store
        .all("artifacts")
        .filter((item) => item.taskId === task.id);
      assert.equal(
        artifacts.length,
        1,
        `Task ${bots[i].name} must receive its download`,
      );
      assert.equal(artifacts[0].workspace, task.workspace);
      assert.equal(
        readFileSync(path.join(task.workspace, artifacts[0].path), "utf8"),
        `Downloaded by ${bots[i].name}`,
      );
    }
    assert.equal(
      existsSync(path.join(f.runtime._workspace, "downloads")),
      false,
    );
  },
);

test("an already running task refuses a workspace directory retargeted to another owner", async (t) => {
  const f = fixture(t),
    a = f.main("A"),
    b = f.main("B");
  await f.configure(a);
  await f.configure(b);
  const task = f.runtime.enqueue({ botId: a.id, goal: "Keep owner directory" });
  await f.runtime.botWorkspaces.runTask(task, async () => {
    renameSync(task.workspace, `${task.workspace}-original`);
    symlinkSync(
      path.join(f.directory, "B"),
      task.workspace,
      process.platform === "win32" ? "junction" : "dir",
    );
    const result = await f.call(task, a, "file_write", {
      path: "wrong-owner.txt",
      content: "Must not reach B",
      expectedHash: "",
    });
    assert.ok(
      result.error,
      "A running task must stop when its canonical root is replaced",
    );
    assert.equal(
      existsSync(path.join(f.directory, "B", "wrong-owner.txt")),
      false,
    );
  });
});

test("an attachment upload stops if its workspace root is retargeted while receiving bytes", async (t) => {
  const f = fixture(t),
    a = f.main("A"),
    b = f.main("B");
  await f.configure(a);
  await f.configure(b);
  const folder = path.join(f.directory, "A");
  const request = {
    headers: { "content-length": "4" },
    async *[Symbol.asyncIterator]() {
      renameSync(folder, `${folder}-original`);
      symlinkSync(
        path.join(f.directory, "B"),
        folder,
        process.platform === "win32" ? "junction" : "dir",
      );
      yield Buffer.from("note");
    },
  };
  await assert.rejects(
    f.runtime.uploads.receive(request, `bot:${a.id}`, "note.txt"),
    /实际位置已改变/,
  );
  assert.equal(existsSync(path.join(f.directory, "B", "attachments")), false);
  assert.equal(f.store.all("uploads").length, 0);
});

test("a new main owns one space; pending directory gates tasks and incoming attachments", async (t) => {
  const f = fixture(t),
    a = f.main("A");
  assert.equal(f.runtime.botWorkspaces.forBot(a.id).ownerBotId, a.id);
  assert.throws(
    () => f.runtime.enqueue({ botId: a.id, goal: "写作" }),
    /先.*目录/,
  );
  assert.equal(f.store.all("tasks").length, 0);
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const headers = {
    Authorization: `Bearer ${server.token}`,
    "Content-Type": "application/json",
  };
  const create = await fetch(`${server.url}/api/bots`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "API 创建" }),
  });
  assert.equal(create.status, 200);
  assert.equal((await create.json()).botKind, "main");
  const upload = await fetch(
    `${server.url}/api/uploads?conversation=bot:${a.id}&name=note.txt`,
    {
      method: "POST",
      headers: {
        Authorization: headers.Authorization,
        "Content-Type": "application/octet-stream",
      },
      body: "pending",
    },
  );
  assert.notEqual(upload.status, 200);
  assert.equal(f.store.all("uploads").length, 0);
  await f.configure(a);
  const root = f.runtime.enqueue({ botId: a.id, goal: "写作" });
  assert.equal(root.workspace, path.join(f.directory, "A"));
  assert.equal(root.botWorkspaceId, a.botWorkspaceId);
  const b = f.runtime.groups.create(
    { name: "作者" },
    { task: root, bot: a, callId: "create-author" },
  );
  assert.equal(f.store.get("bots", b.botId).botWorkspaceId, a.botWorkspaceId);
  assert.equal(
    f.runtime.groups.isManager(f.store.get("bots", b.botId), root),
    false,
  );
});

test("two concurrent roots and their delegates write identical relative filenames into independent directories", async (t) => {
  const f = fixture(t),
    a = f.main("A"),
    b = f.main("B");
  await f.configure(a);
  await f.configure(b);
  const ta = f.runtime.enqueue({ botId: a.id, goal: "A 写作" }),
    tb = f.runtime.enqueue({ botId: b.id, goal: "B 写作" });
  const ma = f.runtime.saveBot({
    name: "A 作者",
    botKind: "member",
    botWorkspaceId: a.botWorkspaceId,
  });
  const mb = f.runtime.botWorkspaces.clone(ma.id, b.botWorkspaceId, "B 作者");
  const ca = f.runtime.enqueue({
    botId: ma.id,
    parentId: ta.id,
    goal: "A 子任务",
  });
  const cb = f.runtime.enqueue({
    botId: mb.id,
    parentId: tb.id,
    goal: "B 子任务",
  });
  await Promise.all([
    f.call(ca, ma, "file_write", {
      path: "article.txt",
      content: "来自 A",
      expectedHash: "",
    }),
    f.call(cb, mb, "file_write", {
      path: "article.txt",
      content: "来自 B",
      expectedHash: "",
    }),
  ]);
  assert.equal(
    readFileSync(path.join(ta.workspace, "article.txt"), "utf8"),
    "来自 A",
  );
  assert.equal(
    readFileSync(path.join(tb.workspace, "article.txt"), "utf8"),
    "来自 B",
  );
  assert.equal(
    existsSync(path.join(f.runtime.workspace, "article.txt")),
    false,
  );
  assert.ok(
    f.store
      .all("artifacts")
      .filter((a) => a.taskId === ca.id)
      .every((a) => a.workspace === ta.workspace),
  );
  assert.ok(
    f.store
      .all("artifacts")
      .filter((a) => a.taskId === cb.id)
      .every((a) => a.workspace === tb.workspace),
  );
  assert.throws(
    () => f.runtime.enqueue({ botId: ma.id, parentId: tb.id, goal: "越区" }),
    /跨 Bot 工作区/,
  );
  assert.throws(
    () => reviewScope(f.runtime, { task: tb, bot: b }, undefined, ma.id),
    /跨 Bot 工作区/,
  );
  assert.throws(
    () =>
      f.runtime.saveGroup({
        name: "混合",
        members: [a.id, mb.id],
        leaderId: a.id,
      }),
    /跨 Bot 工作区/,
  );
  assert.throws(
    () => f.runtime.maintenance.preview("delete_bot", a.id),
    /还有工作区成员/,
  );
  f.runtime.knowledge.saveBot(
    "memories",
    { title: "A 专属", content: "A 网站要求", scope: "site" },
    ca,
    ma,
  );
  const memory = f.store.all("memories").at(-1);
  assert.equal(
    f.runtime.knowledge.visible(
      {
        ...memory,
        scope: "site:https://example.com",
        siteOrigin: "https://example.com",
        status: "confirmed",
      },
      {
        ...tb,
        knowledgeContext: {
          version: 1,
          siteOrigin: "https://example.com",
          groupId: "",
          linkedTaskIds: [],
        },
      },
    ),
    false,
  );
});

test("directory collisions, aliases and busy switches are rejected; historical artifact paths survive a switch", async (t) => {
  const f = fixture(t),
    a = f.main("A"),
    b = f.main("B");
  await f.configure(a);
  const aDir = f.runtime.botWorkspaces.forBot(a.id).directory;
  await assert.rejects(
    f.runtime.botWorkspaces.setDirectory(b.botWorkspaceId, aDir),
    /相同或互为父子/,
  );
  await assert.rejects(
    f.runtime.botWorkspaces.setDirectory(
      b.botWorkspaceId,
      path.join(aDir, "nested"),
    ),
    /相同或互为父子/,
  );
  assert.equal(existsSync(path.join(aDir, "nested")), false);
  await assert.rejects(
    f.runtime.setWorkspace(path.join(aDir, "legacy-nested")),
    /相同或互为父子/,
  );
  assert.equal(existsSync(path.join(aDir, "legacy-nested")), false);
  const alias = path.join(f.directory, "alias-a");
  symlinkSync(aDir, alias, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(
    f.runtime.botWorkspaces.setDirectory(b.botWorkspaceId, alias),
    /相同或互为父子/,
  );
  const task = f.runtime.enqueue({ botId: a.id, goal: "生成成果" });
  const artifact = await f.call(task, a, "file_write", {
    path: "result.txt",
    content: "原成果",
    expectedHash: "",
  });
  f.runtime.control(task.id, "pause");
  await assert.rejects(
    f.runtime.botWorkspaces.setDirectory(
      a.botWorkspaceId,
      path.join(f.directory, "new-a"),
    ),
    /未完成/,
  );
  await f.configure(b); // Another space is independent of A's paused task.
  f.store.patch("tasks", task.id, { status: "completed" });
  await f.runtime.botWorkspaces.setDirectory(
    a.botWorkspaceId,
    path.join(f.directory, "new-a"),
  );
  assert.equal(f.store.get("artifacts", artifact.id).workspace, aDir);
  assert.equal(f.store.get("tasks", task.id).workspace, aDir);
  assert.equal(
    f.runtime.enqueue({ botId: a.id, goal: "新成果" }).workspace,
    path.join(f.directory, "new-a"),
  );
});

test("cloning copies capability configuration with target permissions, but no history, credentials or mutable ownership", async (t) => {
  const f = fixture(t),
    a = f.main("A"),
    b = f.main("B");
  await f.configure(a);
  await f.configure(b);
  const source = f.runtime.saveBot({
    name: "源作者",
    botKind: "member",
    botWorkspaceId: a.botWorkspaceId,
    instructions: "通用写作指令",
    keywords: ["写作"],
    webApiKey: "private-search-secret",
    permissions: { shell: "auto" },
  });
  f.store.put("memories", {
    id: "source-memory",
    scope: `bot:${source.id}`,
    content: "来源的私人背景",
  });
  f.store.message(`bot:${source.id}`, "user", "A 的私人会话");
  const copy = f.runtime.botWorkspaces.clone(
    source.id,
    b.botWorkspaceId,
    "独立作者",
    "bot_clone_idempotent",
  );
  assert.equal(copy.instructions, source.instructions);
  assert.equal(copy.permissions.shell, b.permissions.shell);
  assert.equal(copy.hasWebKey, false);
  assert.equal(copy.reviewerId, undefined);
  assert.equal(f.store.messages(`bot:${copy.id}`).length, 0);
  assert.equal(
    f.store.all("memories").filter((m) => m.scope === `bot:${copy.id}`).length,
    0,
  );
  assert.equal(
    f.runtime.botWorkspaces.clone(
      source.id,
      b.botWorkspaceId,
      "重复",
      "bot_clone_idempotent",
    ).id,
    copy.id,
  );
  assert.throws(
    () => f.runtime.saveBot({ id: copy.id, botWorkspaceId: a.botWorkspaceId }),
    /不能直接更换/,
  );
  assert.equal(
    f.runtime.saveBot({ id: copy.id, teamManagement: "enabled" })
      .teamManagement,
    "disabled",
  );
});

test("attachments follow their conversation directory, remain usable after restart, and cannot cross conversations", async (t) => {
  const f = fixture(t),
    a = f.main("A"),
    b = f.main("B");
  await f.configure(a);
  await f.configure(b);
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const upload = async (bot) => {
    const r = await fetch(
      `${server.url}/api/uploads?conversation=bot:${bot.id}&name=same.txt`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${server.token}`,
          "Content-Type": "application/octet-stream",
        },
        body: bot.name,
      },
    );
    assert.equal(r.status, 200);
    return r.json();
  };
  const [ua, ub] = await Promise.all([upload(a), upload(b)]);
  assert.equal(readFileSync(path.join(f.directory, "A", ua.path), "utf8"), "A");
  assert.equal(readFileSync(path.join(f.directory, "B", ub.path), "utf8"), "B");
  assert.equal(f.runtime.uploads.drafts().length, 2);
  assert.throws(
    () => f.runtime.uploads.resolveDrafts([ua.id], `bot:${b.id}`, b.id),
    /不属于|失效|不可用|无效|已变化/,
  );
  await f.runtime.close();
  const reopened = new Runtime(f.store, f.vault, { autostart: false });
  t.after(() => reopened.close());
  assert.equal(
    reopened.uploads.resolveDrafts([ua.id], `bot:${a.id}`, a.id)[0].id,
    ua.id,
  );
  assert.equal(
    reopened.botWorkspaces.forBot(a.id).directory,
    path.join(f.directory, "A"),
  );
});

test("autonomous clone, task delegation, artifact consumption and return messages stay inside the new owner's workspace", async (t) => {
  const f = fixture(t),
    a = f.main("A"),
    b = f.main("B");
  await f.configure(a);
  await f.configure(b);
  const author = f.runtime.saveBot({
    name: "原作者",
    botKind: "member",
    botWorkspaceId: a.botWorkspaceId,
    instructions: "写作与编辑",
  });
  const root = f.runtime.enqueue({ botId: b.id, goal: "在 B 工作区完成写作" });
  const cloned = await f.call(
    root,
    b,
    "clone_bot",
    { sourceBotId: author.id, name: "B 作者" },
    "clone",
  );
  assert.ok(cloned.botId, JSON.stringify(cloned));
  assert.equal(
    (
      await f.call(
        root,
        b,
        "clone_bot",
        { sourceBotId: author.id, name: "B 作者" },
        "clone",
      )
    ).botId,
    cloned.botId,
  );
  const artifact = await f.call(root, b, "file_write", {
    path: "brief.txt",
    content: "B 的独立写作要求",
    expectedHash: "",
  });
  const assignment = await f.call(root, b, "delegate_task", {
    botId: cloned.botId,
    task: "根据 brief.txt 的要求写作",
    artifactIds: [artifact.id],
  });
  const child = f.store.get("tasks", assignment.taskId);
  assert.ok(child, JSON.stringify(assignment));
  assert.equal(child.botWorkspaceId, b.botWorkspaceId);
  assert.equal(child.workspace, root.workspace);
  const actor = f.runtime.getBot(child.botId);
  assert.equal(
    (await f.call(child, actor, "file_read", { path: "brief.txt" })).content,
    "B 的独立写作要求",
  );
  const reply = await f.call(child, actor, "send_task_message", {
    taskId: root.id,
    content: "已收到本工作区交接资料，开始处理。",
  });
  assert.equal(reply.delivered, true, JSON.stringify(reply));
  assert.equal(f.store.get("tasks", root.id).teamInbox.length, 1);
  assert.equal(f.store.get("bots", author.id).botWorkspaceId, a.botWorkspaceId);
});

test("migration uses explicit creator ownership, preserves old task paths and does not guess ambiguous bots", async (t) => {
  const f = fixture(t);
  const owner = f.runtime.saveBot({ name: "旧主", teamManagement: "enabled" });
  const member = f.runtime.saveBot({ name: "明确成员" }),
    unknown = f.runtime.saveBot({ name: "名字相似但没有归属" });
  f.store.patch("bots", member.id, { createdByBotId: owner.id });
  const old = f.runtime.enqueue({ botId: owner.id, goal: "旧任务" });
  f.store.patch("settings", "global", { botWorkspacesVersion: null });
  f.runtime.botWorkspaces.migrate(true);
  assert.equal(f.runtime.botWorkspaces.forBot(member.id).ownerBotId, owner.id);
  assert.equal(f.runtime.botWorkspaces.forBot(unknown.id), null);
  assert.equal(
    f.store.get("tasks", old.id).workspace,
    path.join(f.directory, "legacy"),
  );
  assert.equal(f.store.get("tasks", old.id).botWorkspaceId, null);
  await f.runtime.botWorkspaces.setDirectory(
    f.runtime.botWorkspaces.forBot(owner.id).id,
    path.join(f.directory, "new-owner"),
  );
  assert.equal(
    f.store.get("tasks", old.id).workspace,
    path.join(f.directory, "legacy"),
  );
  assert.equal(
    f.runtime.enqueue({ botId: owner.id, goal: "新任务" }).workspace,
    path.join(f.directory, "new-owner"),
  );
});

test("the first desktop main requires its own folder and an unavailable folder defers, rather than disables, a schedule", async (t) => {
  const directory = mkdtempSync(path.join(output, "bot-space-start-"));
  const store = new Store(path.join(directory, "data"));
  const runtime = new Runtime(store, new Vault(store.directory), {
    autostart: false,
    seedBotKind: "main",
  });
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  const main = store.all("bots")[0];
  assert.equal(main.botKind, "main");
  assert.equal(runtime.botWorkspaces.list().length, 1);
  assert.throws(
    () => runtime.enqueue({ botId: main.id, goal: "尚未选择目录" }),
    /先.*目录/,
  );
  const folder = path.join(directory, "main");
  await runtime.botWorkspaces.setDirectory(main.botWorkspaceId, folder);
  assert.equal(runtime.workspaceReady, false); // A configured new space works independently of the legacy root.
  const task = runtime.enqueue({ botId: main.id, goal: "已选目录" });
  runtime.control(task.id, "pause");
  assert.equal(runtime.botWorkspaces.canRun(task), true);
  const schedule = store.put("schedules", {
    id: "directory-gated-schedule",
    name: "提醒",
    botId: main.id,
    conversationId: `bot:${main.id}`,
    prompt: "定时检查",
    kind: "interval",
    minutes: 60,
    enabled: true,
    nextRunAt: Date.now() - 1000,
  });
  renameSync(folder, `${folder}-offline`);
  runtime.tick();
  assert.equal(runtime.botWorkspaces.canRun(task), false);
  assert.equal(store.get("schedules", schedule.id).enabled, true);
  assert.equal(store.all("tasks").length, 1);
  renameSync(`${folder}-offline`, folder);
  runtime.run = async () => {}; // Do not request any model; inspect scheduler binding only.
  runtime.tick();
  const scheduled = store
    .all("tasks")
    .find((t) => t.source === `schedule:${schedule.id}`);
  assert.ok(scheduled);
  assert.equal(scheduled.workspace, folder);
  assert.equal(scheduled.botWorkspaceId, main.botWorkspaceId);
});

test("approval policy is stable outside the task scope; cross-space reviewers cannot be configured or requested", async (t) => {
  const f = fixture(t),
    a = f.main("A"),
    b = f.main("B");
  await f.configure(a);
  await f.configure(b);
  assert.throws(
    () => f.runtime.saveBot({ id: a.id, reviewerId: b.id }),
    /同一工作区/,
  );
  const reviewer = f.runtime.saveBot({
    name: "A 审核",
    botKind: "member",
    botWorkspaceId: a.botWorkspaceId,
  });
  const updated = f.runtime.saveBot({
    id: a.id,
    name: "A 更名",
    reviewerId: reviewer.id,
  });
  assert.equal(f.runtime.botWorkspaces.forBot(a.id).name, "A 更名的工作区");
  const task = f.runtime.enqueue({ botId: a.id, goal: "核对授权" });
  const outside = f.runtime.siteApprovals.policy(task);
  assert.equal(
    await f.runtime.botWorkspaces.runTask(task, async () =>
      f.runtime.siteApprovals.policy(task),
    ),
    outside,
  );
  f.store.patch("bots", a.id, { reviewerId: b.id }); // Legacy misconfiguration must not leave a pending orphan review.
  const outcome = await f.call(task, updated, "request_review", {
    action: JSON.stringify({
      name: "http_request",
      args: { url: "https://example.com/", method: "POST", body: "{}" },
    }),
    evidence: "检查归属",
  });
  assert.match(outcome.error, /跨 Bot 工作区/);
  assert.equal(f.store.all("reviews").length, 0);
  assert.equal(f.store.all("tasks").length, 1);
});
