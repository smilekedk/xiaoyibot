import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
  existsSync,
} from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Runtime } from "../server/runtime.mjs";
import { Vault } from "../server/vault.mjs";
import { serve } from "../server/http.mjs";
import { mediaApiFixture } from "./media-fixture.mjs";

async function fixture(t) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/media-"));
  const store = new Store(directory);
  const runtime = new Runtime(store, new Vault(directory), {
    workspace: path.join(directory, "workspace"),
    autostart: false,
  });
  store.patch("settings", "global", { allowLocalNetwork: true });
  const provider = await mediaApiFixture();
  const f = { directory, store, runtime, provider, bot: store.all("bots")[0] };
  f.connection = (type = "ark-image", extra = {}) =>
    f.runtime.media.save({
      provider: type,
      name: type,
      baseUrl: `${provider.base}/${type === "meshy-3d" ? "openapi/v2" : "api/v3"}`,
      model:
        type === "ark-image"
          ? "doubao-seedream-5-0-pro-260628"
          : "fixture-model",
      apiKey: "media-fixture-secret",
      allBots: true,
      botIds: [],
      confirm: false,
      ...extra,
    });
  f.ctx = (bot = f.bot) => {
    const task = f.runtime.enqueue({ botId: bot.id, goal: "生成测试" });
    return {
      runtime: f.runtime,
      task,
      bot,
      callId: `${task.id}:media-test`,
      signal: new AbortController().signal,
    };
  };
  t.after(async () => {
    await f.runtime.close();
    f.store.close();
    await provider.close();
  });
  return f;
}

test("Ark image ratio becomes actual wire dimensions and conflicting dimensions fail before billing", async (t) => {
  const f = await fixture(t),
    connection = f.connection();
  const result = await f.runtime.media.create(
    {
      connectionId: connection.id,
      prompt: "wide cover",
      size: "2K",
      ratio: "16:9",
    },
    f.ctx(),
  );
  assert.equal(result.status, "completed");
  const posts = () => f.provider.requests.filter((r) => r.method === "POST");
  assert.equal(posts()[0].body.size, "2816x1584");
  assert.equal(posts()[0].body.ratio, undefined);
  await assert.rejects(
    f.runtime.media.create(
      {
        connectionId: connection.id,
        prompt: "conflict",
        size: "1024x1024",
        ratio: "16:9",
      },
      f.ctx(),
    ),
    /不一致/,
  );
  await assert.rejects(
    f.runtime.media.create(
      {
        connectionId: connection.id,
        prompt: "unknown tier",
        size: "unknown",
        ratio: "16:9",
      },
      f.ctx(),
    ),
    /尚未付费/,
  );
  assert.equal(posts().length, 1);
});

test("image creation and background polling share one download and preserve its completion", async (t) => {
  const f = await fixture(t);
  const connection = f.connection(),
    ctx = f.ctx();
  let release;
  f.provider.state.downloadGate = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const created = f.runtime.media.create(
    { connectionId: connection.id, prompt: "one image" },
    ctx,
  );
  const deadline = Date.now() + 5000;
  while (
    !f.provider.requests.some((r) => r.path.startsWith("/download/")) &&
    Date.now() < deadline
  )
    await new Promise((resolve) => setTimeout(resolve, 10));
  try {
    assert.equal(
      f.provider.requests.filter((r) => r.path.startsWith("/download/")).length,
      1,
    );
    for (let i = 0; i < 4; i++) {
      f.runtime.media.tick();
      await new Promise((resolve) => setTimeout(resolve, 35));
    }
    assert.equal(
      f.provider.requests.filter((r) => r.path.startsWith("/download/")).length,
      1,
    );
  } finally {
    release();
  }
  const job = await created;
  assert.equal(job.status, "completed", JSON.stringify(job));
  await f.runtime.media.poll(job.id);
  assert.equal(f.store.get("mediaJobs", job.id).status, "completed");
  assert.equal(
    f.store.all("artifacts").filter((a) => a.taskId === ctx.task.id).length,
    1,
  );
});

test("Ark image follows the supplied request, scopes credentials to API, saves real result and deduplicates repeated calls", async (t) => {
  const f = await fixture(t);
  const connection = f.connection("ark-image", {
    baseUrl: `${f.provider.base}/api/v3/images/generations`,
    defaults: { size: "2K", watermark: true, response_format: "url" },
  });
  assert.equal(connection.baseUrl, `${f.provider.base}/api/v3`);
  const ctx = f.ctx();
  const args = { connectionId: connection.id, prompt: "红色机器人" };
  const job = await f.runtime.media.create(args, ctx);
  assert.equal(job.status, "completed", job.error);
  const post = f.provider.requests.find((r) => r.method === "POST");
  assert.deepEqual(post.body, {
    size: "2K",
    watermark: true,
    model: "doubao-seedream-5-0-pro-260628",
    prompt: "红色机器人",
    stream: false,
    response_format: "url",
  });
  assert.equal(post.authorization, "Bearer media-fixture-secret");
  assert.ok(
    f.provider.requests
      .filter((r) => r.path.startsWith("/download/"))
      .every((r) => !r.authorization),
  );
  const artifact = f.store.get("artifacts", job.artifactIds[0]);
  assert.deepEqual(artifact.image, {
    mime: "image/png",
    width: 1200,
    height: 320,
    aspectRatio: 3.75,
  });
  assert.equal(job.artifacts[0].id, artifact.id);
  assert.equal(job.artifacts[0].path, artifact.path);
  assert.equal(job.artifacts[0].sha256, artifact.sha256);
  assert.deepEqual(job.artifacts[0].image, artifact.image);
  assert.deepEqual(
    readFileSync(path.join(f.runtime.workspace, artifact.path)),
    f.provider.png,
  );
  const duplicate = await f.runtime.media.create(args, {
    ...ctx,
    callId: `${ctx.task.id}:another`,
  });
  assert.equal(duplicate.id, job.id);
  assert.equal(
    f.provider.requests.filter((r) => r.method === "POST").length,
    1,
  );
  assert.ok(
    !JSON.stringify({
      jobs: f.runtime.media.jobs(),
      connections: f.runtime.media.connections(),
      calls: f.store.calls(ctx.task.id),
    }).includes("media-fixture-secret"),
  );
  assert.ok(
    !readFileSync(path.join(f.directory, "credentials.json"), "utf8").includes(
      "media-fixture-secret",
    ),
  );
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const { token } = await (await fetch(`${server.url}/api/bootstrap`)).json();
  const download = await fetch(
    `${server.url}/api/artifact/${artifact.id}?token=${token}&preview=1`,
    { headers: { Range: "bytes=0-7" } },
  );
  assert.equal(download.status, 206);
  assert.equal(download.headers.get("content-type"), "image/png");
  assert.deepEqual(
    Buffer.from(await download.arrayBuffer()),
    f.provider.png.subarray(0, 8),
  );
});

test("Ark saves inline image bytes by default without a separate download or duplicate billed generation", async (t) => {
  const f = await fixture(t);
  f.provider.state.inlineImages = true;
  f.provider.state.alsoReturnUrl = true;
  f.provider.state.failDownloads = 99;
  const connection = f.connection(),
    ctx = f.ctx();
  const args = {
    connectionId: connection.id,
    prompt: "single fresh illustration",
  };
  const job = await f.runtime.media.create(args, ctx);
  assert.equal(job.status, "completed", job.error);
  const post = f.provider.requests.find((r) => r.method === "POST");
  assert.equal(post.body.response_format, "b64_json");
  assert.equal(post.authorization, "Bearer media-fixture-secret");
  assert.equal(
    f.provider.requests.length,
    1,
    "The API response already contains the generated file",
  );
  const artifact = f.store.get("artifacts", job.artifactIds[0]);
  assert.deepEqual(
    readFileSync(path.join(f.runtime.workspace, artifact.path)),
    f.provider.png,
  );
  assert.deepEqual(f.store.get("mediaJobs", job.id).outputs, []);
  assert(
    !JSON.stringify(job).includes(f.provider.png.toString("base64")),
    "Image bytes are not sent as model context",
  );
  const repeated = await f.runtime.media.create(args, ctx);
  assert.equal(repeated.id, job.id);
  assert.equal(f.provider.requests.length, 1);
});

test("invalid image response formats are rejected before any provider call", async (t) => {
  const f = await fixture(t);
  for (const response_format of ["", "invalid", null, true]) {
    assert.throws(
      () => f.connection("ark-image", { defaults: { response_format } }),
      /返回格式/,
    );
  }
  const connection = f.connection();
  f.store.patch("mediaConnections", connection.id, {
    defaults: { response_format: "legacy-invalid" },
  });
  await assert.rejects(
    f.runtime.media.create(
      { connectionId: connection.id, prompt: "reject invalid saved settings" },
      f.ctx(),
    ),
    /返回格式/,
  );
  assert.equal(f.store.all("mediaJobs").length, 0);
  assert.equal(f.provider.requests.length, 0);
});

test("background media collection cannot save into a workspace alias retargeted to browser profiles", async (t) => {
  const f = await fixture(t);
  const alias = path.join(f.directory, "work-alias"),
    profile = path.join(f.store.directory, "browsers", "legacy");
  mkdirSync(profile, { recursive: true });
  symlinkSync(
    f.runtime.workspace,
    alias,
    process.platform === "win32" ? "junction" : "dir",
  );
  f.runtime.workspace = alias;
  const c = f.connection();
  f.provider.state.failDownloads = 1;
  const job = await f.runtime.media.create(
    { connectionId: c.id, prompt: "隔离后台下载" },
    f.ctx(),
  );
  assert.equal(job.status, "download_error");
  unlinkSync(alias);
  symlinkSync(
    profile,
    alias,
    process.platform === "win32" ? "junction" : "dir",
  );
  f.provider.state.failDownloads = 0;
  const result = await f.runtime.media.control(job.id, "check");
  assert.notEqual(result.status, "completed");
  // A task-bound poll can reject the changed job path before reaching the
  // protected-profile check; both must prevent any artifact from being saved.
  assert.match(result.error || "", /浏览器资料|内部数据|工作区已变化/);
  assert.equal(f.store.all("artifacts").length, 0);
  assert.equal(existsSync(path.join(profile, "generated")), false);
});

test("queued video and Meshy jobs resume across restart, download results, and 3D refinement is a separate correct request", async (t) => {
  const f = await fixture(t);
  const video = f.connection("ark-video");
  const mesh = f.connection("meshy-3d");
  const vctx = f.ctx();
  const mctx = f.ctx();
  const v = await f.runtime.media.create(
    { connectionId: video.id, prompt: "山间云雾", duration: 5, ratio: "16:9" },
    vctx,
  );
  const m = await f.runtime.media.create(
    { connectionId: mesh.id, prompt: "A red robot" },
    mctx,
  );
  assert.equal(v.status, "queued");
  assert.equal(m.status, "queued");
  await f.runtime.media.poll(v.id);
  assert.equal(f.store.get("mediaJobs", v.id).status, "running");
  await assert.rejects(
    f.runtime.setWorkspace(path.join(f.directory, "other")),
    /媒体生成任务/,
  );
  await f.runtime.close();
  f.store.close();
  f.store = new Store(f.directory);
  f.runtime = new Runtime(f.store, new Vault(f.directory), {
    autostart: false,
  });
  f.provider.state.remoteStatus = "succeeded";
  await f.runtime.media.poll(v.id);
  await f.runtime.media.poll(m.id);
  assert.equal(f.store.get("mediaJobs", v.id).status, "completed");
  assert.equal(f.store.get("mediaJobs", m.id).status, "completed");
  assert.equal(
    f.provider.requests.filter((r) => r.method === "POST").length,
    2,
  );
  const refined = await f.runtime.media.create(
    { jobId: m.id, prompt: "Red painted metal" },
    { ...mctx, runtime: f.runtime, callId: `${mctx.task.id}:refine` },
    true,
  );
  assert.equal(refined.status, "queued");
  const post = f.provider.requests
    .filter((r) => r.method === "POST")
    .at(-1).body;
  assert.equal(post.mode, "refine");
  assert.equal(post.preview_task_id, "mesh-preview-1");
  await f.runtime.media.poll(refined.id);
  assert.equal(f.store.get("mediaJobs", refined.id).status, "completed");
  assert.equal(f.store.all("artifacts").length, 3);
});

test("download failures retry saving without resubmitting; unknown submissions and redirects never auto-repeat", async (t) => {
  const f = await fixture(t);
  const connection = f.connection();
  const ctx = f.ctx();
  f.provider.state.failDownloads = 1;
  const job = await f.runtime.media.create(
    { connectionId: connection.id, prompt: "下载失败测试" },
    ctx,
  );
  assert.equal(job.status, "download_error");
  await f.runtime.media.control(job.id, "check");
  assert.equal(f.store.get("mediaJobs", job.id).status, "completed");
  assert.equal(
    f.provider.requests.filter((r) => r.method === "POST").length,
    1,
  );
  f.provider.state.submitMode = "unknown";
  const unknownCtx = f.ctx();
  const args = { connectionId: connection.id, prompt: "不确定提交" };
  const uncertain = await f.runtime.media.create(args, unknownCtx);
  assert.equal(uncertain.status, "unknown");
  await f.runtime.media.create(args, { ...unknownCtx, callId: "replanned" });
  assert.equal(
    f.provider.requests.filter((r) => r.method === "POST").length,
    2,
  );
  f.provider.state.submitMode = "redirect";
  const redirected = await f.runtime.media.create(
    { connectionId: connection.id, prompt: "重定向测试" },
    f.ctx(),
  );
  assert.equal(redirected.status, "failed");
  assert.ok(
    !f.provider.requests.some((r) => r.path.includes("must-not-forward-key")),
  );
});

test("media connections enforce Bot/network/file boundaries and preserve encrypted keys on edits", async (t) => {
  const f = await fixture(t);
  const c = f.connection("ark-image", { allBots: false, botIds: [f.bot.id] });
  const other = f.runtime.saveBot({ name: "无媒体权限" });
  await assert.rejects(
    f.runtime.media.create(
      { connectionId: c.id, prompt: "test" },
      f.ctx(other),
    ),
    /未绑定/,
  );
  f.store.patch("settings", "global", { allowLocalNetwork: false });
  await assert.rejects(
    f.runtime.media.create({ connectionId: c.id, prompt: "test" }, f.ctx()),
    /本地网络/,
  );
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const denied = {
    ...f.bot,
    permissions: { ...f.bot.permissions, files: false },
  };
  await assert.rejects(
    f.runtime.media.create(
      { connectionId: c.id, prompt: "test" },
      f.ctx(denied),
    ),
    /文件权限/,
  );
  f.runtime.media.save({ ...c, name: "改名", apiKey: "" });
  assert.equal(f.runtime.vault.get(`media:${c.id}`), "media-fixture-secret");
  assert.throws(
    () =>
      f.runtime.media.save({
        ...c,
        baseUrl: "https://example.com/v1",
        apiKey: "",
      }),
    /新 Key/,
  );
  writeFileSync(
    path.join(f.runtime.workspace, "reference.png"),
    f.provider.png,
  );
  f.store.put("approvals", {
    id: "guard",
    type: "credential",
    status: "pending",
  });
  await assert.rejects(
    f.runtime.media.create(
      { connectionId: c.id, prompt: "edit", referencePaths: ["reference.png"] },
      f.ctx(),
    ),
    /安全输入/,
  );
  assert.equal(f.provider.requests.length, 0);
});

test("media tool approvals and model calls produce actual artifacts; a stopped in-flight submit never saves late results", async (t) => {
  const f = await fixture(t);
  const c = f.connection("ark-image", { confirm: true });
  const task = f.runtime.enqueue({ botId: f.bot.id, goal: "生成图片" });
  const call = {
    id: "media",
    type: "function",
    function: {
      name: "media_generate",
      arguments: JSON.stringify({ connectionId: c.id, prompt: "a robot" }),
    },
  };
  await assert.rejects(
    f.runtime.executeCall(task, f.bot, call, new AbortController().signal),
    /waiting_approval/,
  );
  assert.equal(f.provider.requests.length, 0);
  f.runtime.answer(f.store.all("approvals")[0].id, true);
  const generated = JSON.parse(
    await f.runtime.executeCall(
      task,
      f.bot,
      call,
      new AbortController().signal,
    ),
  );
  assert.equal(generated.status, "completed");
  let release;
  f.provider.state.bodyGate = new Promise((resolve) => {
    release = resolve;
  });
  const pending = f.runtime.media.create(
    { connectionId: c.id, prompt: "stop me" },
    f.ctx(),
  );
  for (let i = 0; i < 100 && f.store.all("mediaJobs").length < 2; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const delayed = f.store.all("mediaJobs").at(-1);
  await f.runtime.media.control(delayed.id, "stop");
  release();
  assert.equal((await pending).status, "stopped");
  assert.equal(f.store.all("artifacts").length, 1);
});
