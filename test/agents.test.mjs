import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import { Store } from "../server/store.mjs";
import { Runtime, Suspend } from "../server/runtime.mjs";
import { Vault } from "../server/vault.mjs";
import { serve } from "../server/http.mjs";
import { agentCall, agentModelResponse } from "./agent-model-fixture.mjs";
import { mediaApiFixture } from "./media-fixture.mjs";

function fixture(t) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/agents-"));
  const store = new Store(directory),
    vault = new Vault(directory);
  const f = {
    directory,
    store,
    vault,
    runtime: new Runtime(store, vault, {
      workspace: path.join(directory, "workspace"),
      autostart: false,
      browserHeadless: true,
    }),
  };
  f.bot = store.all("bots")[0];
  f.root = () =>
    f.runtime.enqueue({
      botId: f.bot.id,
      goal: "自主创建临时助手，收取结果并汇总。",
    });
  f.spawn = (
    parent,
    name = "临时助手",
    callId = `${parent.id}:${name}`,
    bot = f.runtime.getBot(parent.botId),
  ) =>
    f.runtime.agents.spawn(
      { name, role: "独立研究", task: `完成 ${name} 的子任务` },
      {
        runtime: f.runtime,
        bot,
        task: parent,
        callId,
        signal: new AbortController().signal,
      },
    );
  f.execute = (task, name, args, key = "call") =>
    f.runtime.executeCall(
      task,
      f.runtime.getBot(task.botId),
      agentCall(name, args, key).tool_calls[0],
      new AbortController().signal,
    );
  t.after(async () => {
    await f.runtime.close();
    store.close();
  });
  return f;
}
async function pump(runtime, done, timeout = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    runtime.tick();
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Agent workflow did not reach expected state");
}

test("one Bot creates two temporary agents, inherits API, auto-collects results before final reply, then releases actors but keeps artifacts", async (t) => {
  const f = fixture(t);
  f.bot = f.runtime.saveBot({
    id: f.bot.id,
    apiKey: "agent-fixture-private-key",
    model: "agent-shared-model",
  });
  const used = [];
  f.runtime.complete = async (bot, messages, tools, key) => {
    used.push({ id: bot.id, model: bot.model, key });
    assert.ok(!JSON.stringify(messages).includes("agent-fixture-private-key"));
    assert.ok(tools.some((tool) => tool.function.name === "spawn_agent"));
    return agentModelResponse(bot, messages);
  };
  const root = f.root();
  await pump(
    f.runtime,
    () =>
      f.store.get("tasks", root.id).status === "completed" &&
      f.store.all("agents").every((a) => a.status === "released"),
  );
  assert.equal(f.store.all("bots").length, 1);
  assert.equal(f.store.all("tasks").length, 3);
  assert.equal(f.store.all("agents").length, 2);
  assert.equal(f.store.all("artifacts").length, 3);
  assert.ok(used.some((m) => m.id.startsWith("agent_")));
  assert.ok(
    used.every(
      (m) =>
        m.model === "agent-shared-model" &&
        m.key === "agent-fixture-private-key",
    ),
  );
  assert.match(
    readFileSync(
      path.join(f.runtime.workspace, "temporary-agent-summary.md"),
      "utf8",
    ),
    /茶文化.*\n.*primary sources/s,
  );
  assert.ok(
    !f.store
      .messages(root.conversationId)
      .some((m) => m.content.includes("过早回复")),
  );
  for (const agent of f.store.all("agents")) {
    assert.equal(f.runtime.getBot(agent.id), null);
    assert.ok(agent.releasedAt);
  }
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const { token } = await (await fetch(`${server.url}/api/bootstrap`)).json();
  const state = await (
    await fetch(`${server.url}/api/state`, {
      headers: { Authorization: `Bearer ${token}` },
    })
  ).json();
  assert.equal(state.bots.length, 1);
  assert.equal(state.agents.length, 2);
  assert.ok(!JSON.stringify(state).includes("agent-fixture-private-key"));
});

test("large child results remain readable in pages after recycling and cannot be read by an unrelated task", async (t) => {
  const f = fixture(t);
  const root = f.root();
  const child = f.spawn(root);
  const content = "核对完整交付内容。".repeat(5000);
  f.store.patch("tasks", child.taskId, {
    status: "completed",
    result: content,
  });
  await f.runtime.agents.close();
  const summaries = JSON.parse(
    await f.execute(root, "wait_for_tasks", { taskIds: [child.taskId] }),
  );
  assert.equal(summaries[0].resultTruncated, true);
  assert.equal(summaries[0].resultLength, content.length);
  let full = "",
    offset = 0;
  do {
    const part = JSON.parse(
      await f.execute(
        root,
        "read_agent_result",
        { taskId: child.taskId, offset },
        `part-${offset}`,
      ),
    );
    full += part.content;
    offset = part.nextOffset;
  } while (offset !== null);
  assert.equal(full, content);
  const unrelated = f.root();
  assert.match(
    JSON.parse(
      await f.execute(unrelated, "read_agent_result", { taskId: child.taskId }),
    ).error,
    /只能读取/,
  );
});

test("spawn and waiting checkpoints survive restart without duplicating agents or turning them into permanent Bots", async (t) => {
  const f = fixture(t);
  f.runtime.complete = agentModelResponse;
  const root = f.root();
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", root.id).status, "waiting_children");
  const before = f.store.all("agents").map((a) => a.id);
  await f.runtime.close();
  f.runtime = new Runtime(f.store, f.vault, {
    autostart: false,
    complete: agentModelResponse,
  });
  const agent = f.store.all("agents")[0];
  const replay = f.spawn(
    f.store.get("tasks", root.id),
    agent.name,
    agent.spawnCallId,
  );
  assert.equal(replay.agentId, agent.id);
  await pump(
    f.runtime,
    () =>
      f.store.get("tasks", root.id).status === "completed" &&
      f.store.all("agents").every((a) => a.status === "released"),
  );
  assert.deepEqual(
    f.store.all("agents").map((a) => a.id),
    before,
  );
  assert.equal(f.store.all("bots").length, 1);
});

test("pause, steering, resume and cancellation propagate through nested temporary agents; paused agents stay available and cancelled agents retire", async (t) => {
  const f = fixture(t);
  const root = f.root();
  const child = f.spawn(root),
    childTask = f.store.get("tasks", child.taskId);
  const grandchild = f.spawn(childTask, "孙级助手");
  f.runtime.control(root.id, "steer", "请增加中文摘要");
  assert.equal(
    f.store.get("tasks", grandchild.taskId).steering[0].sourceTaskId,
    root.id,
  );
  assert.equal(
    f.store.get("tasks", grandchild.taskId).steering[0].content,
    "请增加中文摘要",
  );
  f.runtime.control(root.id, "pause");
  await f.runtime.agents.close();
  assert.ok(f.store.all("tasks").every((t) => t.status === "paused"));
  assert.ok(f.store.all("agents").every((a) => a.status === "active"));
  f.runtime.control(root.id, "resume");
  assert.ok(f.store.all("tasks").every((t) => t.status === "queued"));
  f.runtime.control(root.id, "cancel");
  await f.runtime.agents.close();
  assert.ok(f.store.all("agents").every((a) => a.status === "released"));
  assert.ok(f.store.all("tasks").every((t) => t.status === "cancelled"));
  assert.throws(() => f.spawn(root, "取消后创建"), /暂停或结束/);
});

test("cancelling a live parent aborts in-flight child model calls and reclaims them without accepting late results", async (t) => {
  const f = fixture(t);
  const root = f.root();
  const child = f.spawn(root);
  let childStarted = false;
  f.runtime.complete = async (bot, _messages, _tools, _key, signal) => {
    if (!bot.ephemeral)
      return agentCall("wait_for_tasks", { taskIds: [child.taskId] });
    childStarted = true;
    await new Promise((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(new Error("aborted")), {
        once: true,
      }),
    );
    return { role: "assistant", content: "不得出现的迟到结果" };
  };
  await pump(f.runtime, () => childStarted);
  f.runtime.control(root.id, "cancel");
  await pump(
    f.runtime,
    () =>
      !f.runtime.active.size &&
      f.store.get("agents", child.agentId).status === "released",
  );
  assert.equal(f.store.get("tasks", child.taskId).status, "cancelled");
  assert.ok(
    !f.store
      .messages(root.conversationId)
      .some((m) => m.content.includes("迟到结果")),
  );
});

test("temporary agents obey live owner permissions, cannot create schedules, read only authorized memories and discard their temporary memory", async (t) => {
  const f = fixture(t);
  const root = f.root();
  const spawned = f.spawn(root);
  const task = f.store.get("tasks", spawned.taskId);
  const ownMemory = f.store.put("memories", {
    id: "memory_owner",
    scopeVersion: 1,
    status: "confirmed",
    category: "preference",
    scope: `bot:${f.bot.id}`,
    title: "主 Bot 偏好",
    content: "中文",
  });
  f.store.put("memories", {
    id: "memory_other",
    scope: "bot:unrelated",
    title: "他人偏好",
    content: "private",
  });
  const visible = JSON.parse(
    await f.execute(task, "memory_search", { query: "" }, "search"),
  );
  assert.deepEqual(
    visible.items.map((m) => m.id),
    [ownMemory.id],
  );
  assert.match(
    JSON.parse(
      await f.execute(task, "memory_forget", { id: ownMemory.id }, "forget"),
    ).error,
    /无权/,
  );
  const save = {
    title: "临时经验",
    content: "第一版",
    scope: "group",
    source: "test",
  };
  await f.execute(task, "memory_save", save, "save-1");
  await f.execute(
    task,
    "memory_save",
    { ...save, content: "第二版" },
    "save-2",
  );
  assert.equal(f.store.all("versions").length, 1);
  f.runtime.saveBot({
    id: f.bot.id,
    permissions: {
      files: false,
      network: false,
      browser: "deny",
      shell: "deny",
    },
  });
  assert.equal(f.runtime.getBot(spawned.agentId).permissions.files, false);
  assert.match(
    JSON.parse(
      await f.execute(
        task,
        "file_write",
        { path: "forbidden.txt", content: "no", expectedHash: "" },
        "write",
      ),
    ).error,
    /文件权限/,
  );
  assert.match(
    JSON.parse(
      await f.execute(
        task,
        "schedule_create",
        {
          name: "长期任务",
          prompt: "运行",
          kind: "interval",
          time: "",
          minutes: 1,
        },
        "schedule",
      ),
    ).error,
    /无权/,
  );
  assert.equal(f.store.all("schedules").length, 0);
  f.store.patch("tasks", task.id, { status: "completed", result: "完成" });
  await f.runtime.agents.close();
  assert.deepEqual(
    f.store
      .all("memories")
      .map((m) => m.id)
      .sort(),
    ["memory_other", "memory_owner"],
  );
  assert.equal(f.store.all("versions").length, 0);
  assert.equal(
    existsSync(path.join(f.runtime.workspace, "forbidden.txt")),
    false,
  );
});

test("the owner cannot self-review its temporary agent; external writes fall back to human approval", async (t) => {
  const f = fixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const group = f.runtime.saveGroup({
    name: "任务组",
    members: [f.bot.id],
    leaderId: f.bot.id,
    reviewerId: f.bot.id,
  });
  const root = f.runtime.enqueue({
    conversationId: `group:${group.id}`,
    goal: "主 Bot 安排子任务",
  });
  const child = f.spawn(root);
  const task = f.store.get("tasks", child.taskId);
  const action = {
    name: "http_request",
    args: {
      url: "http://127.0.0.1:9/posts",
      method: "POST",
      body: "{}",
      connectionId: "",
    },
  };
  const review = JSON.parse(
    await f.execute(
      task,
      "request_review",
      { action: JSON.stringify(action), evidence: "测试" },
      "review",
    ),
  );
  assert.match(review.error, /独立审核/);
  await assert.rejects(
    f.execute(task, action.name, action.args, "write"),
    (error) => error instanceof Suspend && error.status === "waiting_approval",
  );
  assert.equal(
    f.store
      .all("approvals")
      .filter((a) => a.taskId === task.id && a.status === "pending").length,
    1,
  );
  assert.equal(f.store.all("reviews").length, 0);
});

test("six-agent and task-count bounds reject spawning atomically, with slots reusable after release", async (t) => {
  const f = fixture(t);
  const root = f.root();
  for (let i = 0; i < 6; i++) f.spawn(root, `助手 ${i}`);
  assert.throws(() => f.spawn(root, "第七位"), /最多同时/);
  assert.equal(f.store.all("tasks").length, 7);
  assert.equal(f.store.all("agents").length, 6);
  for (const task of f.store.all("tasks").filter((t) => t.agent))
    f.store.patch("tasks", task.id, { status: "completed", result: "完成" });
  await f.runtime.agents.close();
  for (let i = 6; i < 23; i++) {
    const child = f.spawn(root, `助手 ${i}`);
    f.store.patch("tasks", child.taskId, {
      status: "completed",
      result: "完成",
    });
    await f.runtime.agents.close();
  }
  assert.throws(() => f.spawn(root, "超过总数"), /协作任务达到上限/);
  assert.equal(f.store.all("tasks").length, 24);
  assert.equal(f.store.all("agents").length, 23);
});

test("a failed child reports its error, can retry before the parent ends, and cannot revive after the parent ends", async (t) => {
  const f = fixture(t);
  const root = f.root();
  const child = f.spawn(root);
  const task = f.store.get("tasks", child.taskId);
  f.runtime.complete = async () => {
    throw new Error("fixture child failed");
  };
  await f.runtime.run(task.id, new AbortController().signal);
  await f.runtime.agents.close();
  assert.equal(f.store.get("agents", child.agentId).status, "released");
  const results = JSON.parse(
    await f.execute(root, "wait_for_tasks", { taskIds: [task.id] }, "collect"),
  );
  assert.equal(results[0].status, "failed");
  assert.match(results[0].error, /fixture child failed/);
  f.runtime.control(task.id, "retry");
  assert.equal(f.store.get("agents", child.agentId).status, "active");
  f.runtime.complete = async () => ({
    role: "assistant",
    content: "重试已完成",
  });
  await f.runtime.run(task.id, new AbortController().signal);
  await f.runtime.agents.close();
  f.store.patch("tasks", root.id, { status: "completed" });
  assert.throws(
    () => f.runtime.agents.reactivate(f.store.get("tasks", task.id)),
    /主任务已结束/,
  );
});

test("temporary browser is isolated and actually closes on release while the permanent Bot's browser remains", async (t) => {
  const f = fixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const web = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<h1>Temporary agent browser</h1>");
  });
  await new Promise((resolve) => web.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => web.close(resolve)));
  const root = f.root();
  const child = f.spawn(root);
  const task = f.store.get("tasks", child.taskId);
  const url = `http://127.0.0.1:${web.address().port}`;
  const ownerPage = JSON.parse(
    await f.execute(root, "browser_open", { url }, "owner-browser"),
  );
  const childPage = JSON.parse(
    await f.execute(task, "browser_open", { url }, "child-browser"),
  );
  assert.ok(ownerPage.pageId, JSON.stringify(ownerPage));
  assert.ok(childPage.pageId, JSON.stringify(childPage));
  assert.equal(f.runtime.browserTabs().length, 2);
  f.store.patch("tasks", task.id, {
    status: "completed",
    result: "页面已读取",
  });
  await f.runtime.agents.close();
  assert.equal(f.runtime.browserTabs().length, 1);
  assert.equal(f.runtime.browserTabs()[0].botId, f.bot.id);
  assert.equal(
    existsSync(path.join(f.directory, "browsers", child.agentId)),
    false,
  );
});

test("cancelling the main task stops a temporary agent's pending browser click before it can publish", async (t) => {
  const f = fixture(t);
  f.bot = f.runtime.saveBot({
    id: f.bot.id,
    permissions: { ...f.bot.permissions, browser: "auto" },
  });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  let enabled = false,
    published = 0,
    polls = 0;
  const web = http.createServer((req, res) => {
    if (req.url === "/enabled") {
      polls++;
      res.end(String(enabled));
    } else if (req.url === "/publish") {
      published++;
      res.end("published");
    } else {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<button id="publish" disabled onclick="fetch('/publish', {method:'POST'})">Publish</button>
        <script>setInterval(async () => { if (await (await fetch('/enabled')).text() === 'true') document.querySelector('button').disabled = false; }, 50);</script>`);
    }
  });
  await new Promise((resolve) => web.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => web.close(resolve)));
  const root = f.root();
  const child = f.spawn(root);
  const task = f.store.get("tasks", child.taskId);
  const opened = JSON.parse(
    await f.execute(
      task,
      "browser_open",
      {
        url: `http://127.0.0.1:${web.address().port}`,
      },
      "open-before-cancel",
    ),
  );
  assert.ok(opened.pageId, opened.error);
  f.store.patch("tasks", root.id, {
    status: "waiting_children",
    waitingChildren: [child.taskId],
  });
  f.runtime.complete = async () =>
    agentCall(
      "browser_action",
      {
        pageId: opened.pageId,
        actions: [{ kind: "click", target: "#publish", value: "" }],
      },
      "pending-publish",
    );
  await pump(
    f.runtime,
    () =>
      polls >= 2 &&
      f.store
        .calls(task.id)
        .some(
          (call) => call.name === "browser_action" && call.status === "started",
        ),
  );
  f.runtime.control(root.id, "cancel");
  enabled = true;
  await pump(
    f.runtime,
    () => f.store.get("agents", child.agentId).status === "released",
  );
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(
    published,
    0,
    "cancelled click must never reach the publish endpoint",
  );
  assert.equal(f.store.get("tasks", task.id).status, "cancelled");
  assert.equal(f.runtime.browserTabs().length, 0);
});

test("queued media generated by a temporary agent is handed back to the owner and still saves after agent cleanup", async (t) => {
  const f = fixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const provider = await mediaApiFixture();
  t.after(() => provider.close());
  const connection = f.runtime.media.save({
    provider: "ark-video",
    name: "owner-video",
    baseUrl: `${provider.base}/api/v3`,
    model: "fixture-video",
    apiKey: "agent-media-fixture-key",
    allBots: false,
    botIds: [f.bot.id],
  });
  const root = f.root();
  const child = f.spawn(root);
  const task = f.store.get("tasks", child.taskId);
  const result = JSON.parse(
    await f.execute(
      task,
      "media_generate",
      { connectionId: connection.id, prompt: "red robot" },
      "video",
    ),
  );
  assert.equal(result.status, "queued", result.error);
  f.store.patch("tasks", task.id, {
    status: "completed",
    result: `媒体任务 ${result.id} 已提交`,
  });
  await f.runtime.agents.close();
  assert.equal(f.store.get("mediaJobs", result.id).botId, f.bot.id);
  assert.equal(f.runtime.getBot(child.agentId), null);
  provider.state.remoteStatus = "succeeded";
  await f.runtime.media.poll(result.id);
  assert.equal(f.store.get("mediaJobs", result.id).status, "completed");
  assert.equal(f.store.all("artifacts").length, 1);
});

test("a writer can save the manuscript while its image assistant runs and hand both artifacts back to the main Bot", async (t) => {
  const f = fixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const provider = await mediaApiFixture();
  let release;
  provider.state.bodyGate = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => {
    release();
    return provider.close();
  });
  const connection = f.runtime.media.save({
    provider: "ark-image",
    name: "owner-image",
    baseUrl: `${provider.base}/api/v3`,
    model: "fixture-image",
    apiKey: "agent-media-fixture-key",
    allBots: false,
    botIds: [f.bot.id],
    confirm: false,
  });
  const root = f.root();
  const writer = JSON.parse(
    await f.execute(
      root,
      "spawn_agent",
      {
        name: "作者",
        role: "写作",
        task: "写一篇文章并配图",
        waitForResult: false,
      },
      "writer",
    ),
  );
  const writerTask = f.store.get("tasks", writer.taskId);
  const illustrator = JSON.parse(
    await f.execute(
      writerTask,
      "spawn_agent",
      {
        name: "配图助手",
        role: "图像生成",
        task: "只生成本篇封面并交付",
        waitForResult: false,
      },
      "illustrator",
    ),
  );
  const imageTask = f.store.get("tasks", illustrator.taskId);
  const generation = f.execute(
    imageTask,
    "media_generate",
    {
      connectionId: connection.id,
      prompt: "one cover for this manuscript",
    },
    "cover",
  );
  const deadline = Date.now() + 5000;
  while (
    !provider.requests.some((r) => r.method === "POST") &&
    Date.now() < deadline
  )
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(provider.requests.filter((r) => r.method === "POST").length, 1);
  try {
    const written = JSON.parse(
      await f.execute(
        writerTask,
        "file_write",
        {
          path: "parallel-manuscript.md",
          content: "The author continues while the cover is pending.",
          expectedHash: "",
        },
        "manuscript",
      ),
    );
    assert.ok(written.sha256, JSON.stringify(written));
    assert.equal(f.store.all("mediaJobs")[0].status, "submitting");
  } finally {
    release();
  }
  const image = JSON.parse(await generation);
  assert.equal(image.status, "completed", JSON.stringify(image));
  f.store.patch("tasks", imageTask.id, {
    status: "completed",
    result: "本篇封面已生成",
  });
  const received = JSON.parse(
    await f.execute(
      writerTask,
      "wait_for_tasks",
      {
        taskIds: [imageTask.id],
      },
      "collect-cover",
    ),
  );
  assert.equal(received[0].artifacts.length, 1);
  assert.equal(received[0].mediaJobs[0].status, "completed");
  f.store.patch("tasks", writerTask.id, {
    status: "completed",
    result: "正文和本篇封面已交付",
  });
  await f.runtime.agents.close();
  const delivered = JSON.parse(
    await f.execute(
      root,
      "wait_for_tasks",
      {
        taskIds: [writerTask.id],
      },
      "collect-manuscript",
    ),
  );
  assert.equal(delivered[0].artifacts.length, 2);
  assert.ok(delivered[0].artifacts.every((a) => a.sha256));
  assert.equal(delivered[0].mediaJobs[0].status, "completed");
  assert.equal(provider.requests.filter((r) => r.method === "POST").length, 1);
  const unrelated = f.root();
  const denied = JSON.parse(
    await f.execute(
      unrelated,
      "read_agent_result",
      {
        taskId: illustrator.taskId,
      },
      "foreign-cover",
    ),
  );
  assert.match(denied.error, /当前任务|当前工作|本任务|权限|范围/);
});
