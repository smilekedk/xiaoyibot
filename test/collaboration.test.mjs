import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import { Store } from "../server/store.mjs";
import { Runtime, Suspend, hash } from "../server/runtime.mjs";
import { Vault } from "../server/vault.mjs";
import { mediaApiFixture } from "./media-fixture.mjs";
import { serve } from "../server/http.mjs";
import { conversationTasks } from "../shared/collaboration.mjs";

const say = (content) => ({ role: "assistant", content });
const call = (name, args, id = name) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
function fixture(t, model = async () => say("完成")) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/collaboration-"));
  const f = { directory, vault: new Vault(directory), model };
  f.start = () => {
    f.store = new Store(directory);
    f.runtime = new Runtime(f.store, f.vault, {
      workspace: path.join(directory, "workspace"),
      autostart: false,
      browserHeadless: true,
      complete: f.model,
    });
  };
  f.start();
  f.bot = f.store.all("bots")[0];
  f.execute = async (task, name, args, id) =>
    JSON.parse(
      await f.runtime.executeCall(
        f.store.get("tasks", task.id),
        f.runtime.getBot(task.botId),
        call(name, args, id).tool_calls[0],
        new AbortController().signal,
      ),
    );
  f.restart = async () => {
    await f.runtime.close();
    f.store.close();
    f.start();
  };
  t.after(async () => {
    await f.runtime.close();
    f.store.close();
  });
  return f;
}
async function pump(f, predicate, timeout = 15000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    f.runtime.tick();
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(
    JSON.stringify(
      f.store
        .all("tasks")
        .map(({ id, status, error }) => ({ id, status, error })),
    ),
  );
}

test("permanent Bot deliveries include durable artifact metadata, pagination and automatic collection", async (t) => {
  let childId;
  const f = fixture(t, async (bot, messages) => {
    if (bot.id !== f.bot.id) return say("完整交付".repeat(2000));
    const result = messages.at(-1);
    if (result.role === "tool" && Array.isArray(JSON.parse(result.content))) {
      const [delivery] = JSON.parse(result.content);
      assert.equal(delivery.id, childId);
      assert.equal(delivery.artifacts[0].sha256, hash("cover bytes"));
      return say("收到真实成果后汇总完成");
    }
    return say("提前声称完成，应被执行器拦住并等待子任务");
  });
  const other = f.runtime.saveBot({ name: "生图助手" });
  const root = f.runtime.enqueue({ botId: f.bot.id, goal: "生成后汇总" });
  const child = f.runtime.enqueue({
    botId: other.id,
    goal: "生图",
    parentId: root.id,
    source: "delegation",
  });
  childId = child.id;
  for (let i = 0; i < 7; i++) {
    writeFileSync(
      path.join(f.runtime.workspace, `cover-${i}.png`),
      "cover bytes",
    );
    f.store.put("artifacts", {
      id: `cover_${i}`,
      name: `cover-${i}.png`,
      path: `cover-${i}.png`,
      taskId: child.id,
      botId: other.id,
      workspace: f.runtime.workspace,
      sha256: hash("cover bytes"),
      size: 11,
    });
  }
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", root.id).status, "waiting_children");
  await f.restart();
  await pump(f, () => f.store.get("tasks", root.id).status === "completed");
  const delivery = f.runtime.agents.collect(
    f.store.get("tasks", child.id),
    root.id,
  );
  assert.equal(delivery.resultTruncated, true);
  assert.equal(delivery.nextOffset, delivery.result.length);
  const remainder = await f.execute(
    root,
    "read_agent_result",
    { taskId: child.id, offset: delivery.nextOffset },
    "remainder",
  );
  assert.equal(delivery.result + remainder.content, "完整交付".repeat(2000));
  assert.equal(delivery.artifactCount, 7);
  const full = await f.execute(root, "read_agent_result", {
    taskId: child.id,
    artifactOffset: 5,
  });
  assert.equal(full.content, "完整交付".repeat(2000));
  assert.equal(full.artifacts.length, 2);
  assert.equal(f.store.get("tasks", root.id).result, "收到真实成果后汇总完成");
});

test("group Bots discover and delegate to external Bots while keeping the originating reviewer", async (t) => {
  const f = fixture(t);
  const reviewer = f.runtime.saveBot({ name: "审核" });
  const external = f.runtime.saveBot({ name: "群外发布" });
  const group = f.runtime.saveGroup({
    name: "内容组",
    members: [f.bot.id, reviewer.id],
    leaderId: f.bot.id,
    reviewerId: reviewer.id,
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    conversationId: `group:${group.id}`,
    goal: "请群外发布助手处理",
  });
  const bots = await f.execute(root, "list_bots", { scope: "all" });
  assert.ok(Array.isArray(bots), JSON.stringify(bots));
  assert.ok(bots.some((b) => b.id === external.id));
  const delegated = await f.execute(root, "delegate_task", {
    botId: external.id,
    task: "使用本次交付的配图发布",
  });
  assert.ok(delegated.taskId, JSON.stringify(delegated));
  const task = f.store.get("tasks", delegated.taskId);
  assert.equal(task.conversationId, `bot:${external.id}`);
  assert.equal(task.rootId, root.id);
  assert.equal(
    f.runtime.reviewerFor(task, f.runtime.getBot(external.id)),
    reviewer.id,
  );
  assert.deepEqual(f.store.get("groups", group.id).members, [
    f.bot.id,
    reviewer.id,
  ]);
});

function events(messages) {
  const calls = messages.flatMap((m) => m.tool_calls || []);
  return messages
    .filter((m) => m.role === "tool")
    .map((m) => {
      const c = calls.find((c) => c.id === m.tool_call_id);
      return {
        name: c?.function.name,
        args: c && JSON.parse(c.function.arguments),
        result: JSON.parse(m.content),
      };
    });
}

test("a specialist can return its temporary Agent's artifact through the full delegation chain", async (t) => {
  const f = fixture(t);
  const specialist = f.runtime.saveBot({ name: "设计负责人" });
  const publisher = f.runtime.saveBot({ name: "文章发布" });
  const root = f.runtime.enqueue({ botId: f.bot.id, goal: "多级生成并交接" });
  const middle = f.runtime.enqueue({
    botId: specialist.id,
    goal: "安排生成图片",
    parentId: root.id,
    source: "delegation",
  });
  const agent = await f.execute(middle, "spawn_agent", {
    name: "临时绘图",
    role: "整理配图",
    task: "保存封面成果",
  });
  assert.ok(agent.taskId, JSON.stringify(agent));
  const leaf = f.store.get("tasks", agent.taskId);
  const artifact = await f.execute(leaf, "file_write", {
    path: "nested-cover.svg",
    content: '<svg xmlns="http://www.w3.org/2000/svg"/>',
    expectedHash: "",
  });
  f.store.patch("tasks", leaf.id, {
    status: "completed",
    result: "成果已准备好",
  });
  await f.execute(middle, "wait_for_tasks", { taskIds: [leaf.id] });
  f.store.patch("tasks", middle.id, {
    status: "completed",
    result: "设计工作完成",
  });
  await f.runtime.agents.close();
  const [delivery] = await f.execute(root, "wait_for_tasks", {
    taskIds: [middle.id],
  });
  assert.equal(delivery.artifacts[0]?.id, artifact.id);
  const detailed = await f.execute(root, "read_agent_result", {
    taskId: middle.id,
  });
  assert.equal(detailed.artifacts[0]?.id, artifact.id);
  const sent = await f.execute(root, "delegate_task", {
    botId: publisher.id,
    task: "发布配图",
    artifactIds: [delivery.artifacts[0].id],
  });
  assert.equal(sent.artifacts[0].sha256, artifact.sha256);
});

test("long-running collaboration remains visible after newer history exceeds UI limits", async (t) => {
  const f = fixture(t);
  const publisher = f.runtime.saveBot({ name: "群外发布" });
  const group = f.runtime.saveGroup({
    name: "持续工作组",
    members: [f.bot.id],
    leaderId: f.bot.id,
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    conversationId: `group:${group.id}`,
    goal: "等待授权的长任务",
  });
  const delegated = await f.execute(root, "delegate_task", {
    botId: publisher.id,
    task: "发布",
  });
  const child = f.store.get("tasks", delegated.taskId);
  const artifact = await f.execute(root, "file_write", {
    path: "long-task.txt",
    content: "keep this delivery",
    expectedHash: "",
  });
  f.store.patch("tasks", root.id, {
    status: "waiting_children",
    waitingChildren: [child.id],
  });
  f.store.patch("tasks", child.id, { status: "waiting_approval" });
  f.store.put("approvals", {
    id: "long-approval",
    taskId: child.id,
    botId: publisher.id,
    status: "pending",
  });
  for (let i = 0; i < 280; i++) {
    f.store.put("tasks", {
      ...root,
      id: `unrelated-${i}`,
      rootId: `unrelated-${i}`,
      conversationId: `bot:${publisher.id}`,
      status: "completed",
      createdAt: new Date(Date.now() + i + 1).toISOString(),
    });
    f.store.put("artifacts", {
      ...artifact,
      id: `unrelated-artifact-${i}`,
      taskId: `unrelated-${i}`,
    });
  }
  const web = await serve(f.runtime, { port: 0 });
  try {
    const response = await fetch(web.url + "/api/state", {
      headers: { Authorization: `Bearer ${web.token}` },
    });
    const state = await response.json();
    assert.ok(
      state.tasks.some((t) => t.id === root.id),
      "running parent disappeared behind history limit",
    );
    const visible = conversationTasks(state.tasks, `group:${group.id}`);
    assert.equal(
      visible[0].id,
      root.id,
      "the active coordinator stays above newer history in the task panel",
    );
    assert.deepEqual(
      new Set(visible.map((t) => t.id)),
      new Set([root.id, child.id]),
    );
    assert.ok(
      state.artifacts.some((a) => a.id === artifact.id),
      "active chain's old artifact must remain accessible",
    );
    assert.ok(visible.some((t) => state.approvals[0].taskId === t.id));
  } finally {
    await web.close();
  }
});

test("a terminal coordinator failure pauses fixed Bot work, then retry resumes the same child", async (t) => {
  let worker,
    failedOnce = false;
  const f = fixture(t, async (bot, messages) => {
    const es = events(messages);
    if (bot.id === worker.id)
      return es.length
        ? say("子任务完成")
        : call("file_write", {
            path: "resume.txt",
            content: "once",
            expectedHash: "",
          });
    if (!es.length)
      return call("delegate_task", { botId: worker.id, task: "执行写入" });
    if (!failedOnce) {
      failedOnce = true;
      throw new Error("coordinator unavailable");
    }
    return say("恢复后已收齐结果");
  });
  worker = f.runtime.saveBot({ name: "执行助手" });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "先分派，再模拟主 Bot 失败",
  });
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", root.id).status, "failed");
  const child = f.store.all("tasks").find((task) => task.parentId === root.id);
  assert.equal(
    child.status,
    "paused",
    "children must not continue external work after their coordinator fails",
  );
  f.runtime.control(root.id, "retry");
  await pump(f, () => f.store.get("tasks", root.id).status === "completed");
  assert.equal(f.store.all("tasks").length, 2);
  assert.equal(f.store.all("artifacts").length, 1);
  assert.equal(f.store.get("tasks", child.id).status, "completed");
});

test("resuming a coordinator preserves a child that the user had already paused separately", async (t) => {
  const f = fixture(t);
  const a = f.runtime.saveBot({ name: "单独暂停" });
  const b = f.runtime.saveBot({ name: "随主任务暂停" });
  const root = f.runtime.enqueue({ botId: f.bot.id, goal: "并行分工" });
  const first = f.runtime.enqueue({
    botId: a.id,
    goal: "保持暂停",
    parentId: root.id,
    source: "delegation",
  });
  const second = f.runtime.enqueue({
    botId: b.id,
    goal: "随主任务恢复",
    parentId: root.id,
    source: "delegation",
  });
  f.runtime.control(first.id, "pause");
  f.runtime.control(root.id, "pause");
  await f.restart();
  f.runtime.control(root.id, "resume");
  assert.equal(f.store.get("tasks", first.id).status, "paused");
  assert.equal(f.store.get("tasks", second.id).status, "queued");
});

test("revoking a Bot's file permission during background image download prevents the commit", async (t) => {
  const f = fixture(t);
  const provider = await mediaApiFixture();
  t.after(() => provider.close());
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const connection = f.runtime.media.save({
    provider: "ark-image",
    name: "Permission fixture",
    baseUrl: provider.base + "/api/v3",
    model: "fixture",
    apiKey: "fixture-only",
    allBots: true,
    confirm: false,
  });
  const root = f.runtime.enqueue({ botId: f.bot.id, goal: "生成图片" });
  provider.state.failDownloads = 1;
  const job = await f.execute(root, "media_generate", {
    connectionId: connection.id,
    prompt: "cover",
  });
  assert.equal(job.status, "download_error");
  let release;
  provider.state.downloadGate = new Promise((r) => {
    release = r;
  });
  t.after(() => release());
  const polling = f.runtime.media.poll(job.id);
  for (
    let i = 0;
    i < 100 &&
    provider.requests.filter((r) => r.path.startsWith("/download/")).length < 2;
    i++
  )
    await new Promise((r) => setTimeout(r, 10));
  f.runtime.saveBot({ id: f.bot.id, permissions: { files: false } });
  release();
  await polling;
  assert.equal(
    f.store.all("artifacts").length,
    0,
    "revoked file permission must stop late download writes",
  );
  assert.notEqual(f.store.get("mediaJobs", job.id).status, "completed");
});
async function website(t) {
  const uploads = [],
    posts = [];
  const web = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === "/upload" && req.method === "POST") {
      uploads.push(Buffer.concat(chunks));
      return res.end("/media/cover.png");
    }
    if (req.url === "/publish" && req.method === "POST") {
      posts.push(JSON.parse(Buffer.concat(chunks).toString()));
      return res.end("/articles/test-article");
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<label>Title<input id="title"></label><label>Article<textarea id="article"></textarea></label>
      <input type="file" id="cover"><p id="status">No image</p><button id="publish" disabled>Publish</button>
      <script>
      let media;
      document.querySelector('#cover').onchange = async e => {
        media = await (await fetch('/upload', {method:'POST',body:e.target.files[0]})).text();
        document.querySelector('#status').textContent = 'Image uploaded: ' + media;
        document.querySelector('#publish').disabled = false;
      };
      document.querySelector('#publish').onclick = async () => {
        const url = await (await fetch('/publish', {method:'POST',body:JSON.stringify({title:document.querySelector('#title').value,article:document.querySelector('#article').value,cover:media})})).text();
        document.querySelector('#status').textContent = 'Published: ' + url;
      };
      </script>`);
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  t.after(
    () =>
      new Promise((r) => {
        web.close(r);
        web.closeAllConnections();
      }),
  );
  return { uploads, posts, url: `http://127.0.0.1:${web.address().port}` };
}

for (const mode of ["group", "direct", "external-with-restart"]) {
  test(
    `real image bytes reach the publishing Bot and website: ${mode}`,
    { timeout: 60000 },
    async (t) => {
      const provider = await mediaApiFixture();
      t.after(() => provider.close());
      const site = await website(t);
      let imageBot, publisher, connection;
      const f = fixture(t, async (bot, messages) => {
        const es = events(messages);
        const last = es.at(-1);
        const find = (name) => es.findLast((e) => e.name === name);
        if (bot.id === publisher.id) {
          const system = messages
            .filter((m) => m.role === "system")
            .map((m) => m.content)
            .join("\n");
          const env = JSON.parse(
            system.match(
              /当前执行环境与衔接记录（系统实际状态，不新增授权）：([^\n]+)/,
            )[1],
          );
          assert.equal(env.handoffInputs.length, 1);
          assert.equal(env.handoffInputs[0].sha256, hash(provider.png));
          assert.ok(!system.includes("PRIVATE CHAT SHOULD NOT LEAK"));
          if (!find("browser_open"))
            return call("browser_open", { url: site.url });
          const pageId = find("browser_open").result.pageId;
          assert.ok(pageId, JSON.stringify(last));
          const actions = es.filter((e) => e.name === "browser_action");
          if (!actions.length)
            return call("browser_action", {
              pageId,
              actions: [
                {
                  kind: "fill",
                  target: "#title",
                  value: "A real image handoff",
                },
                {
                  kind: "fill",
                  target: "#article",
                  value: "Article body from publishing Bot.",
                },
                {
                  kind: "upload",
                  target: "#cover",
                  value: env.handoffInputs[0].path,
                },
              ],
            });
          if (actions.length === 1) {
            assert.ok(!actions[0].result.error, JSON.stringify(actions[0]));
            if (!last.result.text?.includes("Image uploaded:"))
              return call("browser_read", { pageId });
            return call("browser_action", {
              pageId,
              actions: [{ kind: "click", target: "#publish", value: "" }],
            });
          }
          assert.ok(!actions[1].result.error, JSON.stringify(actions[1]));
          if (!last.result.text?.includes("Published:"))
            return call("browser_read", { pageId });
          return say(`发布成功：${site.url}/articles/test-article`);
        }
        if (bot.id === imageBot.id) {
          if (!find("media_generate"))
            return call("media_generate", {
              connectionId: connection.id,
              prompt: "cover for the article",
            });
          if (mode !== "direct")
            return say("图片工作已完成（不在文字回复中提供文件路径）。");
          if (!find("media_status"))
            return call("media_status", {
              jobId: find("media_generate").result.id,
            });
          const artifacts = find("media_status").result.artifacts;
          assert.equal(artifacts.length, 1);
          if (!find("delegate_task"))
            return call("delegate_task", {
              botId: publisher.id,
              task: "使用交接的配图完成文章并发布到测试网站",
              artifactIds: [artifacts[0].id],
            });
          if (!find("wait_for_tasks")) return say("完成前应自动等待发布助手");
          assert.equal(find("wait_for_tasks").result[0].status, "completed");
          return say("生图并发布完成");
        }
        if (!find("list_bots")) return call("list_bots", { scope: "all" });
        assert.ok(
          find("list_bots")
            .result.find((b) => b.id === imageBot.id)
            .mediaCapabilities.includes("image"),
        );
        const delegated = es.filter((e) => e.name === "delegate_task");
        if (!delegated.length)
          return call("delegate_task", {
            botId: imageBot.id,
            task: "生成文章封面",
          });
        const waited = es.filter((e) => e.name === "wait_for_tasks");
        if (!waited.length)
          return call("wait_for_tasks", {
            taskIds: [delegated[0].result.taskId],
          });
        const image = waited[0].result[0];
        assert.equal(image.status, "completed");
        assert.equal(image.artifacts[0].sha256, hash(provider.png));
        if (delegated.length === 1)
          return call("delegate_task", {
            botId: publisher.id,
            task: "使用真实配图完成文章并发布到测试网站",
            artifactIds: [image.artifacts[0].id],
          });
        if (waited.length === 1) return say("完成前应自动等待发布助手");
        assert.equal(waited[1].result[0].status, "completed");
        assert.match(waited[1].result[0].result, /发布成功/);
        return say("生图并发布完成");
      });
      f.store.patch("settings", "global", { allowLocalNetwork: true });
      imageBot =
        mode === "direct"
          ? f.bot
          : f.runtime.saveBot({ name: "图片助手", role: "生成图片" });
      publisher = f.runtime.saveBot({
        name: "文章发布",
        permissions: { files: true, browser: "auto" },
        maxSteps: 40,
      });
      f.store.message(
        `bot:${publisher.id}`,
        "user",
        "PRIVATE CHAT SHOULD NOT LEAK",
      );
      connection = f.runtime.media.save({
        provider: "ark-image",
        name: "Image fixture",
        baseUrl: `${provider.base}/api/v3`,
        model: "test-image",
        apiKey: "image-test-only",
        allBots: false,
        botIds: [imageBot.id],
        confirm: false,
      });
      const group =
        mode === "direct"
          ? null
          : f.runtime.saveGroup({
              name: "测试内容组",
              members: [
                f.bot.id,
                imageBot.id,
                ...(mode === "group" ? [publisher.id] : []),
              ],
              leaderId: f.bot.id,
            });
      if (mode === "external-with-restart") provider.state.failDownloads = 1;
      const root = f.runtime.enqueue({
        botId: f.bot.id,
        conversationId: group ? `group:${group.id}` : `bot:${f.bot.id}`,
        goal: "生成配图后交给发布助手完成文章发布",
      });
      if (mode === "external-with-restart") {
        await pump(f, () =>
          f.store.all("tasks").some((t) => t.status === "waiting_media"),
        );
        assert.equal(site.posts.length, 0);
        assert.equal(site.uploads.length, 0);
        assert.equal(f.store.get("tasks", root.id).status, "waiting_children");
        await f.restart();
        await f.runtime.media.poll(f.store.all("mediaJobs")[0].id);
      }
      await pump(
        f,
        () =>
          ["completed", "failed"].includes(
            f.store.get("tasks", root.id).status,
          ),
        45000,
      );
      assert.equal(
        f.store.get("tasks", root.id).status,
        "completed",
        f.store.get("tasks", root.id).error,
      );
      assert.equal(f.store.get("tasks", root.id).result, "生图并发布完成");
      assert.equal(site.uploads.length, 1);
      assert.deepEqual(site.uploads[0], provider.png);
      assert.deepEqual(site.posts, [
        {
          title: "A real image handoff",
          article: "Article body from publishing Bot.",
          cover: "/media/cover.png",
        },
      ]);
      assert.equal(
        provider.requests.filter((r) => r.method === "POST").length,
        1,
      );
      const artifact = f.store
        .all("artifacts")
        .find((a) => a.mediaKind === "image");
      assert.deepEqual(
        readFileSync(path.join(f.runtime.workspace, artifact.path)),
        provider.png,
      );
      assert.equal(
        f.store.all("tasks").every((t) => t.status === "completed"),
        true,
      );
    },
  );
}

test("handoff rejects unrelated, unfinished, changed and inaccessible artifacts", async (t) => {
  const f = fixture(t);
  const other = f.runtime.saveBot({ name: "接收者" });
  const root = f.runtime.enqueue({ botId: f.bot.id, goal: "交接" });
  const foreign = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "其他会话的任务",
  });
  const artifact = await f.execute(foreign, "file_write", {
    path: "foreign.txt",
    content: "private",
    expectedHash: "",
  });
  const send = (id, callId) =>
    f.execute(
      root,
      "delegate_task",
      { botId: other.id, task: "处理成果", artifactIds: [id] },
      callId,
    );
  assert.match((await send(artifact.id, "foreign")).error, /其他会话/);
  const child = f.runtime.enqueue({
    botId: other.id,
    goal: "还未完成",
    parentId: root.id,
    source: "delegation",
  });
  const current = await f.execute(child, "file_write", {
    path: "draft.txt",
    content: "draft",
    expectedHash: "",
  });
  assert.match((await send(current.id, "unfinished")).error, /尚未成功完成/);
  f.store.patch("tasks", child.id, { status: "completed" });
  writeFileSync(path.join(f.runtime.workspace, "draft.txt"), "changed");
  assert.match((await send(current.id, "changed")).error, /已变化/);
  writeFileSync(path.join(f.runtime.workspace, "draft.txt"), "draft");
  f.runtime.saveBot({ id: other.id, permissions: { files: false } });
  assert.match((await send(current.id, "denied")).error, /文件权限已关闭/);
  assert.equal(
    f.store.all("tasks").length,
    3,
    "invalid handoffs must never enqueue a receiver",
  );
  f.runtime.saveBot({ id: other.id, permissions: { files: true } });
  const sent = await send(current.id, "valid");
  assert.ok(sent.taskId, JSON.stringify(sent));
  const repeated = await send(current.id, "valid");
  assert.equal(repeated.taskId, sent.taskId);
  assert.equal(f.store.all("tasks").length, 4);
});

test("browser upload binds the approved file bytes and also checks handoff versions", async (t) => {
  const f = fixture(t);
  const site = await website(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const root = f.runtime.enqueue({ botId: f.bot.id, goal: "上传需授权" });
  writeFileSync(path.join(f.runtime.workspace, "upload.txt"), "original");
  const page = await f.execute(root, "browser_open", { url: site.url });
  const args = {
    pageId: page.pageId,
    actions: [{ kind: "upload", target: "#cover", value: "upload.txt" }],
  };
  await assert.rejects(
    f.execute(root, "browser_action", args, "approve-upload"),
    (e) => e instanceof Suspend && e.status === "waiting_approval",
  );
  const approval = f.store.all("approvals").find((a) => a.taskId === root.id);
  f.runtime.answer(approval.id, true);
  writeFileSync(
    path.join(f.runtime.workspace, "upload.txt"),
    "changed after approval",
  );
  assert.match(
    (await f.execute(root, "browser_action", args, "approve-upload")).error,
    /已变化/,
  );
  assert.equal(site.uploads.length, 0);

  const receiver = f.runtime.saveBot({
    name: "发布者",
    permissions: { browser: "auto" },
  });
  const artifact = await f.execute(root, "file_write", {
    path: "input.txt",
    content: "handoff version",
    expectedHash: "",
  });
  const handoff = await f.execute(root, "delegate_task", {
    botId: receiver.id,
    task: "上传",
    artifactIds: [artifact.id],
  });
  const task = f.store.get("tasks", handoff.taskId);
  const receiverPage = await f.execute(task, "browser_open", { url: site.url });
  const ownRevision = await f.execute(task, "file_write", {
    path: "input.txt",
    content: "receiver's verified edit",
    expectedHash: artifact.sha256,
  });
  assert.ok(ownRevision.id, JSON.stringify(ownRevision));
  const ownUpload = await f.execute(task, "browser_action", {
    pageId: receiverPage.pageId,
    actions: [{ kind: "upload", target: "#cover", value: "input.txt" }],
  });
  assert.ok(!ownUpload.error, JSON.stringify(ownUpload));
  for (let attempt = 0; attempt < 100 && !site.uploads.length; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(site.uploads.length, 1);
  assert.equal(site.uploads[0].toString(), "receiver's verified edit");
  writeFileSync(
    path.join(f.runtime.workspace, "input.txt"),
    "changed after handoff",
  );
  const result = await f.execute(
    task,
    "browser_action",
    {
      pageId: receiverPage.pageId,
      actions: [{ kind: "upload", target: "#cover", value: "input.txt" }],
    },
    "upload-changed-handoff",
  );
  assert.match(result.error, /交接的成果文件已变化/);
  assert.equal(site.uploads.length, 1);
});

test("group reviewer remains effective for an external publisher; rejected work never publishes", async (t) => {
  const f = fixture(t);
  const site = await website(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const reviewer = f.runtime.saveBot({ name: "独立审核" });
  const publisher = f.runtime.saveBot({
    name: "群外发布",
    permissions: { browser: "review" },
  });
  const group = f.runtime.saveGroup({
    name: "来源群",
    members: [f.bot.id, reviewer.id],
    leaderId: f.bot.id,
    reviewerId: reviewer.id,
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    conversationId: `group:${group.id}`,
    goal: "委派发布",
  });
  const delegated = await f.execute(root, "delegate_task", {
    botId: publisher.id,
    task: "发布文章",
  });
  const task = f.store.get("tasks", delegated.taskId);
  const action = {
    name: "http_request",
    args: {
      url: site.url + "/publish",
      method: "POST",
      body: JSON.stringify({ title: "Reviewed article" }),
      connectionId: "",
    },
  };
  assert.match(
    (await f.execute(task, action.name, action.args, "before-review")).error,
    /审核/,
  );
  const review = await f.execute(
    task,
    "request_review",
    { action: JSON.stringify(action), evidence: "标题、内容及发布目标已核对" },
    "review-1",
  );
  assert.ok(review.taskId, JSON.stringify(review));
  const reviewTask = f.store.get("tasks", review.taskId);
  assert.equal(reviewTask.botId, reviewer.id);
  await f.execute(reviewTask, "review_decision", {
    approved: false,
    reason: "内容未完成",
  });
  assert.match(
    (await f.execute(task, action.name, action.args, "rejected")).error,
    /审核/,
  );
  assert.equal(site.posts.length, 0);
  const accepted = await f.execute(
    task,
    "request_review",
    { action: JSON.stringify(action), evidence: "已补齐内容" },
    "review-2",
  );
  await f.execute(f.store.get("tasks", accepted.taskId), "review_decision", {
    approved: true,
    reason: "通过",
  });
  const posted = await f.execute(task, action.name, action.args, "approved");
  assert.ok(!posted.error, JSON.stringify(posted));
  assert.equal(site.posts.length, 1);
  await f.execute(task, action.name, action.args, "approved");
  assert.equal(
    site.posts.length,
    1,
    "resuming the same committed call must not republish",
  );
});

test("failed image generation returns failure evidence; cancellation stops pending media and all delegated work", async (t) => {
  const provider = await mediaApiFixture();
  t.after(() => provider.close());
  const f = fixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const imageBot = f.runtime.saveBot({ name: "生图" });
  const connection = f.runtime.media.save({
    provider: "ark-image",
    name: "Failure fixture",
    baseUrl: `${provider.base}/api/v3`,
    model: "fixture",
    apiKey: "fixture-only",
    allBots: false,
    botIds: [imageBot.id],
    confirm: false,
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "必须有真实图片才可发布",
  });
  const child = f.runtime.enqueue({
    botId: imageBot.id,
    goal: "生图",
    parentId: root.id,
    source: "delegation",
  });
  provider.state.submitMode = "failed";
  const failed = await f.execute(child, "media_generate", {
    connectionId: connection.id,
    prompt: "cover",
  });
  assert.equal(failed.status, "failed");
  f.store.patch("tasks", child.id, { status: "failed", error: failed.error });
  const [delivery] = await f.execute(root, "wait_for_tasks", {
    taskIds: [child.id],
  });
  assert.equal(delivery.status, "failed");
  assert.equal(delivery.mediaJobs[0].status, "failed");
  assert.equal(delivery.artifacts.length, 0);
  assert.ok(delivery.error);
  f.runtime.control(child.id, "retry");
  assert.equal(f.store.get("tasks", child.id).agentResultCollected, false);
  provider.state.submitMode = "normal";
  provider.state.failDownloads = 1;
  const pending = await f.execute(
    child,
    "media_generate",
    { connectionId: connection.id, prompt: "revised cover" },
    "second-attempt",
  );
  assert.equal(pending.status, "download_error");
  let release;
  provider.state.downloadGate = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const polling = f.runtime.media.poll(pending.id);
  for (
    let i = 0;
    i < 100 &&
    provider.requests.filter((r) => r.path.startsWith("/download/")).length < 2;
    i++
  )
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    provider.requests.filter((r) => r.path.startsWith("/download/")).length,
    2,
  );
  f.runtime.control(root.id, "cancel");
  release();
  await polling;
  assert.equal(f.store.get("tasks", child.id).status, "cancelled");
  assert.equal(f.store.get("mediaJobs", pending.id).status, "stopped");
  assert.equal(f.store.all("artifacts").length, 0);
});
