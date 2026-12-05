import { _electron as electron } from "playwright";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime, hash } from "../server/runtime.mjs";
import { mediaApiFixture } from "../test/media-fixture.mjs";
import { evidenceMessages } from "../test/model-evidence.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(
  path.resolve("test-output/collaboration-desktop-"),
);
const provider = await mediaApiFixture();
provider.state.failDownloads = 20;
const uploads = [],
  posts = [],
  modelCalls = [],
  errors = [];
let imageBot, publisher, connection;
const say = (content) => ({ role: "assistant", content });
const call = (name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: name,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
function respond(body) {
  body = { ...body, messages: evidenceMessages(body.messages) };
  const calls = body.messages.flatMap((m) => m.tool_calls || []);
  const events = body.messages
    .filter((m) => m.role === "tool")
    .map((m) => ({
      name: calls.find((c) => c.id === m.tool_call_id)?.function.name,
      result: JSON.parse(m.content),
    }));
  const find = (name) => events.findLast((e) => e.name === name);
  const last = events.at(-1);
  if (body.model === "image-worker") {
    if (!find("media_generate"))
      return call("media_generate", {
        connectionId: connection.id,
        prompt: "文章封面",
      });
    if (
      !find("wait_for_media") &&
      find("media_generate").result.status !== "completed"
    )
      return say("提前结束，执行器应先等待真实图片");
    if (!find("media_status"))
      return call("media_status", { jobId: find("media_generate").result.id });
    const artifact = find("media_status").result.artifacts[0];
    assert.ok(artifact);
    if (!find("delegate_task"))
      return call("delegate_task", {
        botId: publisher.id,
        task: `用收到的配图在 ${base}/editor 发布文章，核对实际发布结果。`,
        artifactIds: [artifact.id],
      });
    if (!find("wait_for_tasks")) return say("提前结束，执行器应先等待发布助手");
    if (
      find("wait_for_tasks").result.some(
        (task) => !["completed", "failed", "cancelled"].includes(task.status),
      )
    )
      return call("wait_for_tasks", {
        taskIds: find("wait_for_tasks").result.map((task) => task.id),
      });
    assert.equal(find("wait_for_tasks").result[0].status, "completed");
    assert.match(find("wait_for_tasks").result[0].result, /发布成功/);
    return say(
      "图片已交接，文章发布完成。发布地址：" + base + "/articles/verified",
    );
  }
  assert.equal(body.model, "publish-worker");
  const system = body.messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
  const env = JSON.parse(
    system.match(
      /当前执行环境与衔接记录（系统实际状态，不新增授权）：([^\n]+)/,
    )[1],
  );
  assert.equal(env.handoffInputs[0].sha256, hash(provider.png));
  if (!find("browser_open"))
    return call("browser_open", { url: base + "/editor" });
  const pageId = find("browser_open").result.pageId;
  assert.ok(pageId, JSON.stringify(last));
  const actions = events.filter((e) => e.name === "browser_action");
  if (!actions.length)
    return call("browser_action", {
      pageId,
      actions: [
        { kind: "fill", target: "#title", value: "审核后的测试文章" },
        { kind: "upload", target: "#cover", value: env.handoffInputs[0].path },
        { kind: "fill", target: "#seo", value: "已核对 SEO 标题" },
      ],
    });
  if (actions.length === 1) {
    assert.equal(actions[0].result.status, "partial");
    assert.equal(actions[0].result.completedActions, 2);
    assert.equal(actions[0].result.notExecuted[0].target, "#seo");
    return {
      ...call("browser_action", {
        pageId,
        actions: [
          { kind: "click", target: "#seo-settings > summary", value: "" },
          { kind: "fill", target: "#seo", value: "已核对 SEO 标题" },
        ],
      }),
      content:
        "文章标题和封面已填好，SEO 区域折叠，正在展开补齐；未重复上传图片。",
    };
  }
  assert.ok(!last.result.error, JSON.stringify(last));
  if (actions.length === 2) {
    if (!last.result.text?.includes("Image uploaded"))
      return call("browser_read", { pageId });
    return call("browser_action", {
      pageId,
      actions: [{ kind: "click", target: "#publish", value: "" }],
    });
  }
  if (!last.result.text?.includes("Published"))
    return call("browser_read", { pageId });
  return say("发布成功：" + base + "/articles/verified");
}
const web = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  try {
    if (req.url === "/v1/chat/completions") {
      const body = JSON.parse(bytes.toString());
      modelCalls.push({
        model: body.model,
        authorization: req.headers.authorization,
      });
      assert.ok(!JSON.stringify(body.messages).includes("fixture-api-key-"));
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          choices: [{ message: respond(body), finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
    }
    if (req.url === "/upload" && req.method === "POST") {
      uploads.push(bytes);
      return res.end("/media/cover.png");
    }
    if (req.url === "/publish" && req.method === "POST") {
      posts.push(JSON.parse(bytes.toString()));
      return res.end("/articles/verified");
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<input id="title"><input type="file" id="cover"><details id="seo-settings"><summary>SEO</summary><input id="seo"></details><p id="status">No image</p><button id="publish" disabled>Publish</button><script>
    let media;
    document.querySelector('#cover').onchange = async e => { media = await (await fetch('/upload', {method:'POST',body:e.target.files[0]})).text(); document.querySelector('#status').textContent='Image uploaded'; document.querySelector('#publish').disabled=false; };
    document.querySelector('#publish').onclick = async () => { await fetch('/publish',{method:'POST',body:JSON.stringify({title:document.querySelector('#title').value,cover:media,seo:document.querySelector('#seo').value})});document.querySelector('#status').textContent='Published'; };
    </script>`);
  } catch (error) {
    errors.push(error.message);
    res.statusCode = 500;
    res.end(JSON.stringify({ error: error.message }));
  }
});
await new Promise((r) => web.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${web.address().port}`;
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  workspace: path.join(directory, "workspace"),
  autostart: false,
});
runtime.store.patch("settings", "global", { allowLocalNetwork: true });
imageBot = runtime.saveBot({
  id: store.all("bots")[0].id,
  name: "生图助手",
  provider: "custom",
  baseUrl: base + "/v1",
  model: "image-worker",
  apiKey: "fixture-api-key-image",
});
publisher = runtime.saveBot({
  name: "群外文章发布",
  provider: "custom",
  baseUrl: base + "/v1",
  model: "publish-worker",
  apiKey: "fixture-api-key-publish",
  permissions: { browser: "ask" },
  maxSteps: 40,
});
connection = runtime.media.save({
  provider: "ark-image",
  name: "模拟生图 API",
  baseUrl: provider.base + "/api/v3",
  model: "image-fixture",
  apiKey: "media-fixture-only",
  allBots: false,
  botIds: [imageBot.id],
  confirm: false,
});
const group = runtime.saveGroup({
  name: "图片发布协作验收",
  members: [imageBot.id],
  leaderId: imageBot.id,
});
await runtime.close();
store.close();
const executablePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : undefined;
const launch = () =>
  electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: ["."] }),
    env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
    timeout: 45000,
  });
let app, page;
const api = (route, body) =>
  page.evaluate(
    async ({ route, body }) => {
      const { token } = await (await fetch("/api/bootstrap")).json();
      const response = await fetch(`/api/${route}`, {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(result));
      return result;
    },
    { route, body },
  );
try {
  app = await launch();
  page = await app.firstWindow();
  page.on("pageerror", (error) => errors.push(error.message));
  await page
    .locator(".bot-nav")
    .filter({ hasText: group.name })
    .click({ timeout: 45000 });
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .fill(
      "生成文章配图，然后交给群外文章发布助手完成发布，最后把发布地址给我。",
    );
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page
    .locator(".task-card")
    .getByText("等待生成成果", { exact: true })
    .waitFor({ timeout: 45000 });
  let state = await api("state");
  assert.equal(state.tasks[0].status, "waiting_media");
  assert.equal(uploads.length, 0);
  await page.reload();
  await page
    .locator(".bot-nav")
    .filter({ hasText: group.name })
    .click({ timeout: 45000 });
  await page
    .locator(".task-card")
    .getByText("等待生成成果", { exact: true })
    .waitFor();
  await app.close();
  app = null;
  provider.state.failDownloads = 0;
  app = await launch();
  page = await app.firstWindow();
  page.on("pageerror", (error) => errors.push(error.message));
  await page
    .locator(".bot-nav")
    .filter({ hasText: group.name })
    .click({ timeout: 45000 });
  state = await api("state");
  const job = state.mediaJobs[0];
  if (job.status !== "completed")
    await api("media-job-control", { id: job.id, action: "check" });
  await page
    .locator(".approval-card")
    .filter({ hasText: publisher.name })
    .waitFor({ timeout: 45000 });
  assert.equal(uploads.length, 0);
  assert.equal(posts.length, 0);
  await page.getByRole("button", { name: "展开工作进度", exact: true }).click();
  await page
    .getByRole("region", { name: "协作工作进度" })
    .getByText("等待授权", { exact: true })
    .waitFor();
  assert.equal(
    await page
      .locator(".task-card-top")
      .filter({ hasText: publisher.name })
      .count(),
    1,
  );
  await page.screenshot({
    path: path.join(directory, "external-approval.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "允许本次操作", exact: true }).click();
  await page
    .locator(".approval-card")
    .filter({ hasText: '"kind": "click"' })
    .waitFor({ timeout: 45000 });
  assert.equal(uploads.length, 1);
  assert.equal(posts.length, 0);
  await page.getByRole("button", { name: "允许本次操作", exact: true }).click();
  await page
    .locator(".approval-card")
    .filter({ hasText: '"#publish"' })
    .waitFor({ timeout: 45000 });
  assert.equal(posts.length, 0);
  assert.equal(uploads.length, 1);
  await page.getByRole("button", { name: "允许本次操作", exact: true }).click();
  await page
    .locator(".message-scroll")
    .getByText("图片已交接，文章发布完成。", { exact: false })
    .waitFor({ timeout: 45000 });
  state = await api("state");
  assert.ok(state.tasks.every((t) => t.status === "completed"));
  assert.equal(state.tasks.length, 2);
  const workerMessage = page
    .locator(".message.assistant")
    .filter({ hasText: "发布成功：" });
  await workerMessage.waitFor();
  assert.match(
    await workerMessage.locator(".message-author").textContent(),
    /群外文章发布/,
  );
  await page
    .locator('.work-notice[data-stage="collected"]')
    .filter({ hasText: publisher.name })
    .waitFor();
  await page.waitForFunction(
    () =>
      !document.querySelector(
        ".work-progress-row.running, .work-progress-row.waiting_children",
      ),
    null,
    { timeout: 8000 },
  );
  assert.equal(
    state.tasks.find((t) => t.parentId).originConversationId,
    `group:${group.id}`,
  );
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0], provider.png);
  assert.deepEqual(posts, [
    {
      title: "审核后的测试文章",
      cover: "/media/cover.png",
      seo: "已核对 SEO 标题",
    },
  ]);
  assert.equal(provider.requests.filter((r) => r.method === "POST").length, 1);
  assert.ok(modelCalls.some((c) => c.model === "image-worker"));
  assert.ok(modelCalls.some((c) => c.model === "publish-worker"));
  assert.ok(
    modelCalls.every(
      (c) =>
        c.authorization ===
        `Bearer fixture-api-key-${c.model === "image-worker" ? "image" : "publish"}`,
    ),
  );
  await page.getByRole("button", { name: /^成果/ }).click();
  await page
    .locator(".activity-panel")
    .getByRole("link", { name: /生成图片/ })
    .waitFor();
  await page.screenshot({
    path: path.join(directory, "complete.png"),
    fullPage: true,
  });
  const before = modelCalls.length;
  await page.reload();
  await page.locator(".bot-nav").filter({ hasText: group.name }).waitFor();
  assert.equal(modelCalls.length, before);
  assert.deepEqual(errors, []);
  const report = {
    directory,
    packaged: Boolean(executablePath),
    tasks: state.tasks.length,
    modelCalls: modelCalls.length,
    imageSubmissions: 1,
    uploads: uploads.length,
    posts: posts.length,
    imageHash: hash(uploads[0]),
    sameGroupApproval: true,
    refreshAndRestart: true,
    independentModelsAndKeys: true,
    chatProgressAndHandoffReceipt: true,
    hiddenFieldPartialRecovery: true,
    workerReplyVisibleInOriginGroup: true,
    errors,
  };
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} catch (error) {
  if (page && !page.isClosed()) {
    await page
      .screenshot({ path: path.join(directory, "failure.png"), fullPage: true })
      .catch(() => {});
    const state = await api("state").catch(() => null);
    writeFileSync(
      path.join(directory, "failure.json"),
      JSON.stringify(
        {
          error: error.message,
          state,
          errors,
          uploads: uploads.length,
          posts: posts.length,
        },
        null,
        2,
      ),
    );
  }
  throw error;
} finally {
  await app?.close();
  await provider.close();
  await new Promise((r) => {
    web.close(r);
    web.closeAllConnections();
  });
}
