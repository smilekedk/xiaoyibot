import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime, hash } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

function fixture(t) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/task-isolation-"));
  const store = new Store(directory),
    vault = new Vault(directory);
  const runtime = new Runtime(store, vault, {
    autostart: false,
    browserHeadless: true,
    workspace: path.join(directory, "workspace"),
  });
  const bot = runtime.saveBot({
    id: store.all("bots")[0].id,
    permissions: { browser: "auto" },
  });
  store.patch("settings", "global", { allowLocalNetwork: true });
  const a = runtime.saveGroup({
    name: "群 A",
    members: [bot.id],
    leaderId: bot.id,
  });
  const b = runtime.saveGroup({
    name: "群 B",
    members: [bot.id],
    leaderId: bot.id,
  });
  const root = (group, goal) =>
    runtime.enqueue({
      botId: bot.id,
      conversationId: group ? `group:${group.id}` : `bot:${bot.id}`,
      goal,
    });
  const execute = async (task, name, args = {}, key = name) =>
    JSON.parse(
      await runtime.executeCall(
        store.get("tasks", task.id),
        runtime.getBot(task.botId),
        { id: key, function: { name, arguments: JSON.stringify(args) } },
        new AbortController().signal,
      ),
    );
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  return { store, vault, runtime, bot, a, b, root, execute, directory };
}
const gate = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
async function until(predicate, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "condition timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

test("same-Bot work index is shared while each task keeps its own protocol and serialized execution", async (t) => {
  const f = fixture(t),
    release = gate(),
    requests = [];
  const old = f.root(f.a, "PREVIOUS_COMPLETED_BACKGROUND");
  f.store.patch("tasks", old.id, { status: "completed" });
  f.store.message(old.conversationId, "assistant", "PREVIOUS_COMPLETED_REPLY", {
    taskId: old.id,
    botId: f.bot.id,
  });
  const first = f.runtime.enqueue({
    botId: f.bot.id,
    conversationId: old.conversationId,
    goal: "TASK_A_GOAL",
    contextTaskId: old.id,
  });
  const second = f.root(f.a, "TASK_B_NEW_GOAL");
  const otherGroup = f.root(f.b, "TASK_C_OTHER_GROUP");
  f.runtime.complete = async (_bot, messages) => {
    requests.push(JSON.stringify(messages));
    if (requests.length === 1) await release.promise;
    return { role: "assistant", content: `RESULT_${requests.length}` };
  };
  t.after(() => release.resolve());
  f.runtime.tick();
  await until(() => requests.length === 1);
  try {
    f.runtime.tick();
    assert.equal(f.runtime.active.size, 1);
    assert.equal(f.store.get("tasks", second.id).status, "queued");
    assert.ok(requests[0].includes("PREVIOUS_COMPLETED_REPLY"));
    assert.ok(requests[0].includes("TASK_B_NEW_GOAL"));
    assert.ok(
      !JSON.stringify(
        JSON.parse(requests[0]).filter((m) => m.role !== "system"),
      ).includes("TASK_B_NEW_GOAL"),
    );
    assert.ok(!requests[0].includes("TASK_C_OTHER_GROUP"));
  } finally {
    release.resolve();
  }
  await until(() => !f.runtime.active.size);
  f.runtime.tick();
  await until(() => f.store.get("tasks", second.id).status === "completed");
  assert.ok(requests[1].includes("TASK_A_GOAL"));
  const protocol = JSON.stringify(
    JSON.parse(requests[1]).filter((m) => m.role !== "system"),
  );
  assert.ok(!protocol.includes("TASK_A_GOAL"));
  assert.ok(!protocol.includes("RESULT_1"));
  await until(() => !f.runtime.active.size);
  f.runtime.tick();
  await until(() => f.store.get("tasks", otherGroup.id).status === "completed");
  assert.ok(!requests[2].includes("TASK_A_GOAL"));
});

test("delegated work cannot read another root's private history even on the same receiving Bot", async (t) => {
  const f = fixture(t),
    worker = f.runtime.saveBot({ name: "共用执行者" });
  const a = f.root(f.a, "A"),
    b = f.root(f.b, "B");
  const x = f.runtime.enqueue({
    botId: worker.id,
    parentId: a.id,
    source: "delegation",
    goal: "A 的工作",
  });
  const y = f.runtime.enqueue({
    botId: worker.id,
    parentId: b.id,
    source: "delegation",
    goal: "B 的工作",
  });
  f.runtime.contexts.append(y.id, [
    { role: "assistant", content: "PRIVATE_B_RESULT" },
  ]);
  const message = f.store.message(
    y.conversationId,
    "assistant",
    "PRIVATE_B_RESULT",
    { taskId: y.id, botId: worker.id },
  );
  assert.equal(f.runtime.contexts.canRead(y, x), false);
  assert.throws(
    () => f.runtime.contexts.search({ query: "", scope: "conversation" }, x),
    /委派|本轮|任务/,
  );
  assert.throws(
    () => f.runtime.contexts.read({ ref: `message:${message.id}` }, x),
    /无权/,
  );
  assert.equal(f.runtime.contexts.canRead(a, x), true);
});

test("media queries, refinement and schedules cannot cross task or group boundaries", async (t) => {
  const f = fixture(t),
    a = f.root(f.a, "A"),
    b = f.root(f.b, "B");
  const job = f.store.put("mediaJobs", {
    id: "foreign-job",
    taskId: a.id,
    botId: f.bot.id,
    provider: "meshy-3d",
    status: "completed",
    stage: "preview",
    artifactIds: [],
  });
  assert.match(
    (await f.execute(b, "media_status", { jobId: job.id })).error || "",
    /任务|本轮/,
  );
  await assert.rejects(
    f.runtime.media.authorize({ jobId: job.id }, { bot: f.bot, task: b }, true),
    /任务|本轮/,
  );
  const schedule = f.store.put("schedules", {
    id: "schedule-a",
    botId: f.bot.id,
    conversationId: a.conversationId,
    enabled: true,
  });
  assert.deepEqual(await f.execute(b, "schedule_list"), []);
  assert.match(
    (await f.execute(b, "schedule_toggle", { id: schedule.id, enabled: false }))
      .error || "",
    /群组|会话/,
  );
  assert.equal(f.store.get("schedules", schedule.id).enabled, true);
});

test("ambiguous chat steering requires a task selection and controls affect only its descendant tree", async (t) => {
  const f = fixture(t),
    a = f.root(f.a, "任务 A"),
    b = f.root(f.a, "任务 B"),
    c = f.root(f.b, "其他群任务");
  const worker = f.runtime.saveBot({ name: "共用子 Bot" });
  const childA = f.runtime.enqueue({
    botId: worker.id,
    parentId: a.id,
    source: "delegation",
    goal: "A 子任务",
  });
  const childB = f.runtime.enqueue({
    botId: worker.id,
    parentId: b.id,
    source: "delegation",
    goal: "B 子任务",
  });
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const { token } = await (await fetch(`${server.url}/api/bootstrap`)).json();
  const post = (extra = {}) =>
    fetch(`${server.url}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        botId: f.bot.id,
        conversationId: a.conversationId,
        mode: "steer",
        content: "仅修改 A",
        ...extra,
      }),
    });
  assert.equal((await post()).status, 400);
  assert.equal((await post({ taskId: c.id })).status, 400);
  assert.equal((await post({ taskId: a.id })).status, 200);
  assert.equal(f.store.get("tasks", a.id).steering.length, 1);
  assert.equal(f.store.get("tasks", childA.id).steering.length, 1);
  for (const task of [b, childB, c])
    assert.equal(f.store.get("tasks", task.id).steering.length, 0);
  f.runtime.control(a.id, "pause");
  assert.equal(f.store.get("tasks", childA.id).status, "paused");
  for (const task of [b, childB, c])
    assert.equal(f.store.get("tasks", task.id).status, "queued");
  f.runtime.control(a.id, "cancel");
  assert.equal(f.store.get("tasks", childA.id).status, "cancelled");
  for (const task of [b, childB, c])
    assert.equal(f.store.get("tasks", task.id).status, "queued");
});

test("browser tabs, sessions and delayed download ownership stay with their task", async (t) => {
  const f = fixture(t),
    trigger = gate();
  const website = http.createServer(async (req, res) => {
    if (req.url === "/trigger") {
      await trigger.promise;
      res.end("go");
      return;
    }
    if (req.url === "/download") {
      res.writeHead(200, {
        "Content-Disposition": 'attachment; filename="task-a.txt"',
      });
      res.end("A_DOWNLOAD_ONLY");
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/a")
      res.setHeader(
        "Set-Cookie",
        "identity=ACCOUNT_A; Max-Age=3600; SameSite=Lax",
      );
    if (req.url === "/set-b")
      res.setHeader(
        "Set-Cookie",
        "identity=ACCOUNT_B; Max-Age=3600; SameSite=Lax",
      );
    res.end(
      `<p>${req.headers.cookie || "NO_COOKIE"}</p><script>${req.url === "/a" ? "fetch('/trigger').then(()=>location.href='/download')" : ""}</script>`,
    );
  });
  await new Promise((r) => website.listen(0, "127.0.0.1", r));
  t.after(async () => {
    trigger.resolve();
    website.closeAllConnections();
    await new Promise((r) => website.close(r));
  });
  const url = `http://127.0.0.1:${website.address().port}`;
  const a = f.root(f.a, "A"),
    b = f.root(f.b, "B");
  const pageA = await f.execute(a, "browser_open", { url: `${url}/a` });
  const pageB = await f.execute(b, "browser_open", { url: `${url}/b` });
  assert.ok(pageA.pageId);
  assert.ok(pageB.pageId);
  try {
    assert.ok(!pageB.text.includes("ACCOUNT_A"));
    assert.match(
      (await f.execute(b, "browser_read", { pageId: pageA.pageId })).error ||
        "",
      /当前任务|本任务/,
    );
    assert.deepEqual(
      (await f.execute(b, "browser_tabs")).map((p) => p.id),
      [pageB.pageId],
    );
    assert.ok(!f.runtime.executionContext(f.bot, b).includes(pageA.pageId));
    const sameGroup = f.root(f.a, "同群的另一个任务");
    const inherited = await f.execute(
      sameGroup,
      "browser_open",
      { url: `${url}/check` },
      "inherit",
    );
    assert.match(inherited.text, /ACCOUNT_A/);
    await f.execute(
      sameGroup,
      "browser_open",
      { url: `${url}/set-b` },
      "switch-login",
    );
    const ownCheck = await f.execute(
      a,
      "browser_open",
      { url: `${url}/check` },
      "own-check",
    );
    assert.match(ownCheck.text, /ACCOUNT_A/);
    f.store.patch("tasks", a.id, { status: "waiting_user" });
    f.store.patch("tasks", sameGroup.id, { status: "paused" });
    const working = gate();
    f.runtime.complete = async () => {
      await working.promise;
      return { role: "assistant", content: "B 完成" };
    };
    try {
      f.runtime.tick();
      await until(() => f.runtime.active.has(b.id));
      trigger.resolve();
      await until(() =>
        f.store.all("artifacts").some((a) => a.name === "task-a.txt"),
      );
    } finally {
      working.resolve();
    }
    await until(() => !f.runtime.active.size);
  } finally {
    trigger.resolve();
  }
  await until(() =>
    f.store.all("artifacts").some((a) => a.name === "task-a.txt"),
  );
  assert.equal(
    f.store.all("artifacts").find((a) => a.name === "task-a.txt").taskId,
    a.id,
  );
  await f.runtime.closeBrowsers();
  const reopened = await f.execute(
    a,
    "browser_open",
    { url: `${url}/check` },
    "reopen",
  );
  assert.match(reopened.text, /ACCOUNT_A/);
  await f.runtime.close();
  const restored = new Runtime(f.store, new Vault(f.directory), {
    autostart: false,
    browserHeadless: true,
    workspace: f.runtime.workspace,
  });
  try {
    const fresh = JSON.parse(
      await restored.executeCall(
        f.store.get("tasks", a.id),
        restored.getBot(f.bot.id),
        {
          id: "full-restart",
          function: {
            name: "browser_open",
            arguments: JSON.stringify({ url: `${url}/check` }),
          },
        },
        new AbortController().signal,
      ),
    );
    assert.match(fresh.text, /ACCOUNT_A/);
    assert.ok(
      !(await f.vault.get(`browser-task:${a.id}`)).includes("ACCOUNT_B"),
    );
  } finally {
    await restored.close();
  }
});

test("receivers reject changed delivery bytes and old artifact links never return another task's bytes", async (t) => {
  const f = fixture(t),
    a = f.root(f.a, "A"),
    b = f.root(f.b, "B");
  const file = path.join(f.runtime.workspace, "delivery.txt");
  writeFileSync(file, "A_BYTES");
  const artifact = f.store.put("artifacts", {
    id: "delivery-a",
    taskId: a.id,
    botId: f.bot.id,
    path: "delivery.txt",
    name: "delivery.txt",
    sha256: hash("A_BYTES"),
  });
  f.store.patch("tasks", a.id, { status: "completed" });
  const receiver = f.runtime.saveBot({ name: "接收者" });
  const parent = f.root(f.a, "接收已完成的子任务");
  f.store.patch("tasks", a.id, { parentId: parent.id, rootId: parent.id });
  const inputs = await f.runtime.handoffArtifacts(parent, [artifact.id]);
  const child = f.runtime.enqueue({
    botId: receiver.id,
    parentId: parent.id,
    goal: "读取交付文件",
    source: "delegation",
    inputArtifacts: inputs,
  });
  writeFileSync(file, "B_REPLACED_BYTES");
  const read = await f.execute(child, "file_read", { path: "delivery.txt" });
  assert.match(read.error || "", /成果.*变化|交付.*版本/);
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const { token } = await (await fetch(`${server.url}/api/bootstrap`)).json();
  const response = await fetch(
    `${server.url}/api/artifact/${artifact.id}?token=${token}`,
  );
  assert.equal(response.status, 409);
  assert.ok(!(await response.text()).includes("B_REPLACED_BYTES"));
  writeFileSync(file, "A_BYTES");
  assert.equal(
    await (
      await fetch(`${server.url}/api/artifact/${artifact.id}?token=${token}`)
    ).text(),
    "A_BYTES",
  );
  writeFileSync(file, "B_REPLACED_BYTES");
  assert.equal(
    await (
      await fetch(`${server.url}/api/artifact/${artifact.id}?token=${token}`)
    ).text(),
    "A_BYTES",
  );
  assert.equal(f.runtime.taskDeliveries(b.id).artifacts.length, 0);
});

test("cancelling a waiting download never assigns its late bytes to another task", async (t) => {
  const f = fixture(t),
    startDownload = gate(),
    started = gate(),
    release = gate();
  let downloading = false;
  const website = http.createServer(async (req, res) => {
    if (req.url === "/start-download") {
      await startDownload.promise;
      res.end("start");
      return;
    }
    if (req.url === "/download") {
      res.writeHead(200, {
        "Content-Disposition": 'attachment; filename="cancelled.txt"',
        "Content-Length": 8,
      });
      res.write("PART");
      downloading = true;
      started.resolve();
      await release.promise;
      res.end("DONE");
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(
      '<script>fetch("/start-download").then(()=>location.href="/download")</script>',
    );
  });
  await new Promise((r) => website.listen(0, "127.0.0.1", r));
  t.after(async () => {
    startDownload.resolve();
    release.resolve();
    website.closeAllConnections();
    await new Promise((r) => website.close(r));
  });
  const a = f.root(f.a, "下载 A"),
    b = f.root(f.b, "B 保持工作");
  await f.execute(a, "browser_open", {
    url: `http://127.0.0.1:${website.address().port}`,
  });
  // Start the partial download only after the initial observation is returned.
  // A navigation during that observation can await its download, deadlocking
  // this fixture before it reaches the cancellation being tested.
  startDownload.resolve();
  await until(() => downloading);
  f.runtime.control(a.id, "cancel");
  release.resolve();
  await f.runtime.releaseTaskBrowser(a.id);
  assert.equal(
    f.runtime.browserTabs().filter((page) => page.taskId === a.id).length,
    0,
  );
  assert.equal(f.store.all("artifacts").length, 0);
  assert.equal(f.store.get("tasks", b.id).status, "queued");
});
