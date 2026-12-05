import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { mediaApiFixture } from "./media-fixture.mjs";

async function setup(t, goal) {
  let models = 0;
  const f = controlFixture(t, {
    complete: async () => {
      models++;
      throw Error("A fixed image worker must not call a language model");
    },
  });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const api = await mediaApiFixture();
  t.after(() => api.close());
  const connection = f.runtime.media.save({
    provider: "ark-image",
    name: "Image fixture",
    baseUrl: api.base + "/api/v3",
    model: "fixture",
    apiKey: "media-test",
    allBots: true,
    botIds: [],
    confirm: false,
  });
  const parent = goal
    ? f.runtime.enqueue({
        botId: f.bot.id,
        goal,
        siteOrigin: "https://site.example",
      })
    : f.root();
  // Start this image-specific test after the editor contract has been observed.
  if (parent.executionVersion === 2)
    f.store.patch("tasks", parent.id, {
      publicationPlan: {
        revision: "image-fixture",
        languages: ["en"],
        fields: [
          { key: "title", required: true },
          { key: "body", required: true },
        ],
      },
    });
  const args = {
    connectionId: connection.id,
    prompt: "A plain landscape",
    waitForResult: false,
  };
  const worker = await f.exec(parent, "spawn_image_agent", args, "make-image");
  assert(worker.taskId, JSON.stringify(worker));
  return Object.assign(f, {
    api,
    parent,
    args,
    worker,
    models: () => models,
    posts: () => api.requests.filter((r) => r.method === "POST").length,
  });
}

test("a coordinator-owned cover is generated after text handoff and collected before independent review without a model waiting loop", async (t) => {
  let models = 0;
  const f = controlFixture(t, {
    complete: async () => {
      models++;
      throw Error("No model turns in this orchestration test");
    },
  });
  const api = await mediaApiFixture();
  t.after(() => api.close());
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const connection = f.runtime.media.save({
    provider: "ark-image",
    name: "Local image",
    baseUrl: api.base + "/api/v3",
    model: "fixture",
    apiKey: "local-only",
    allBots: true,
    botIds: [],
    confirm: false,
  });
  const created = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "自主派活并发布一篇新文章，独立审核最终稿，需要本篇新配图，不拉群。",
    siteOrigin: "https://another-cms.test",
  });
  const root = f.store.patch("tasks", created.id, {
    publicationPlan: {
      revision: "observed",
      languages: ["en"],
      fields: [{ key: "title" }, { key: "body" }],
    },
  });
  const assigned = await f.exec(root, "spawn_agent", {
    name: "Text author",
    role: "作者",
    task: "只写稿，不生成图片。主 Bot 负责配图。",
    deliveryContract: {
      work: { kind: "writing", media: "none", targetLanguage: "en" },
      outputs: [{ path: "article.json", language: "en" }],
      languages: ["en"],
      imageRequired: false,
    },
  });
  assert.ok(assigned.taskId, JSON.stringify(assigned));
  const writer = f.store.get("tasks", assigned.taskId);
  await f.exec(writer, "file_write", {
    path: "article.json",
    expectedHash: "",
    content: JSON.stringify({
      en: {
        title: "A verified story",
        body: "A concrete sourced account with factual detail.",
      },
    }),
  });
  const submitted = await f.exec(writer, "submit_work", {
    content:
      "The actual text version is delivered; the coordinator owns the cover.",
    finishTask: true,
  });
  assert.equal(submitted.completionAllowed, true, JSON.stringify(submitted));
  f.store.patch("tasks", writer.id, {
    status: "completed",
    result: submitted.content,
  });
  f.runtime.agents.collect(f.store.get("tasks", writer.id), root.id);
  let parent = f.store.get("tasks", root.id);
  assert.equal(f.runtime.editorial.phase(parent), "plan_image");
  assert.equal(f.runtime.editorial.next(parent), undefined);
  assert.match(
    f.runtime.editorial.guard(parent, "request_content_review", {}),
    /先取得实际配图/,
  );
  const image = await f.exec(parent, "spawn_image_agent", {
    connectionId: connection.id,
    prompt: "An illustration of the actual article",
    waitForResult: false,
  });
  assert.ok(image.taskId, JSON.stringify(image));
  await f.runtime.run(image.taskId, new AbortController().signal);
  parent = f.store.get("tasks", parent.id);
  const wait = f.runtime.editorial.next(parent);
  assert.equal(wait.tool_calls[0].function.name, "wait_for_tasks");
  await f.exec(
    parent,
    "wait_for_tasks",
    JSON.parse(wait.tool_calls[0].function.arguments),
  );
  parent = f.store.get("tasks", parent.id);
  assert.equal(f.runtime.editorial.imageDelivery(parent).status, "ready");
  assert.equal(f.runtime.editorial.phase(parent), "review");
  await f.restart();
  assert.equal(
    f.runtime.editorial.imageDelivery(f.store.get("tasks", parent.id)).status,
    "ready",
  );
  assert.equal(models, 0);
  assert.equal(api.requests.filter((r) => r.method === "POST").length, 1);
  assert.equal(f.store.all("approvals").length, 0);
});

test("direct generation cannot bypass a reserved cover helper or retry its unknown request after restart", async (t) => {
  const f = await setup(
    t,
    "自主派活并发布 1 篇新文章，独立审核最终稿，需要一张配图。",
  );
  const duplicate = await f.exec(f.parent, "media_generate", {
    connectionId: f.args.connectionId,
    prompt: "Different prompt for the same cover",
  });
  assert.equal(duplicate.notCreated, true);
  assert.equal(duplicate.existingTaskId, f.worker.taskId);
  assert.equal(f.posts(), 0);
  f.api.state.submitMode = "unknown";
  await f.runtime.run(f.worker.taskId, new AbortController().signal);
  assert.equal(f.posts(), 1);
  const original = f.store.all("mediaJobs")[0];
  assert.equal(original.status, "unknown");
  await f.restart();
  const retry = await f.exec(f.parent, "media_generate", {
    connectionId: f.args.connectionId,
    prompt: "A new description, same article",
  });
  assert.equal(retry.notCreated, true);
  assert.equal(retry.existingJobId, original.id);
  assert.equal(f.posts(), 1);
});

test("one article's coordinator and translators do not pay for duplicate covers, including after restart", async (t) => {
  const f = await setup(
    t,
    "自主派活并发布 1 篇新文章，独立审核最终稿，需要一张配图。",
  );
  f.store.patch("tasks", f.parent.id, {
    publicationPlan: {
      ...f.store.get("tasks", f.parent.id).publicationPlan,
      languages: ["en", "zh-Hans"],
    },
  });
  const author = await f.exec(f.parent, "spawn_agent", {
    name: "作者",
    role: "文章作者",
    task: "写入 article.json 并交付",
    deliveryContract: {
      work: { kind: "writing", targetLanguage: "en", media: "self" },
      outputs: [
        { path: "article.json", language: "en", bodyPointer: "/en/body" },
      ],
      languages: ["en"],
    },
  });
  assert.ok(author.taskId, JSON.stringify(author));
  const original = await f.exec(
    f.store.get("tasks", author.taskId),
    "file_write",
    {
      path: "article.json",
      expectedHash: "",
      content: JSON.stringify({
        en: { title: "Verified", body: "Original verified source manuscript." },
      }),
    },
  );
  assert.ok(original.id, JSON.stringify(original));
  f.store.patch("tasks", author.taskId, { status: "completed" });
  f.runtime.agents.collect(f.store.get("tasks", author.taskId), f.parent.id);
  const translator = await f.exec(f.parent, "spawn_agent", {
    name: "译者",
    role: "翻译",
    task: "只翻译成中文，保存 zh.json",
    artifactIds: [original.id],
    deliveryContract: {
      work: {
        kind: "translation",
        sourceLanguage: "en",
        targetLanguage: "zh-Hans",
        media: "shared",
      },
      outputs: [
        { path: "zh.json", language: "zh-Hans", bodyPointer: "/zh-Hans/body" },
      ],
      languages: ["zh-Hans"],
    },
  });
  assert.ok(translator.taskId, JSON.stringify(translator));
  const translatedTask = f.store.get("tasks", translator.taskId);
  assert.equal(translatedTask.workContract.media, "shared");
  assert.ok(!translatedTask.deliveryContract.imageRequired);
  assert(!translatedTask.goal.includes("本篇稿件与新配图由当前作者一起交付"));
  const duplicate = await f.exec(translatedTask, "spawn_image_agent", {
    ...f.args,
    prompt: "Another description of the same cover",
  });
  assert.equal(duplicate.notCreated, true);
  assert.equal(duplicate.existingTaskId, f.worker.taskId);
  assert.equal(
    duplicate.taskId,
    undefined,
    "do not create a false child dependency on a sibling",
  );
  await f.runtime.run(f.worker.taskId, new AbortController().signal);
  assert.equal(f.posts(), 1);
  await f.restart();
  const repeated = await f.exec(
    f.parent,
    "spawn_image_agent",
    f.args,
    "another-request",
  );
  assert.equal(repeated.notCreated, true);
  assert.equal(f.posts(), 1);
  assert.equal(
    f.store
      .all("agents")
      .filter(
        (a) => a.taskType === "image_generation" && a.rootId === f.parent.id,
      ).length,
    1,
  );
  const unrelated = f.runtime.enqueue({
    botId: f.bot.id,
    goal: f.parent.goal,
    siteOrigin: "https://site.example",
  });
  const fresh = await f.exec(unrelated, "spawn_image_agent", f.args);
  assert(
    fresh.taskId && fresh.taskId !== f.worker.taskId,
    "another article never borrows this picture",
  );
  const multi = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "发布1篇新文章，需要两张配图。",
    siteOrigin: "https://site.example",
  });
  const first = await f.exec(multi, "spawn_image_agent", f.args);
  const second = await f.exec(multi, "spawn_image_agent", f.args);
  assert(first.taskId && second.taskId && first.taskId !== second.taskId);
});

test("concurrent direct image requests share one cover without borrowing another article's picture or limiting explicit multiple images", async (t) => {
  const f = await setup(
    t,
    "自主派活并发布 1 篇新文章，独立审核最终稿，需要一张配图。",
  );
  // This fixture's unused helper has not submitted anything. Exercise the
  // direct-call insertion race independently of the helper reservation.
  f.store.patch("tasks", f.worker.taskId, { status: "cancelled" });
  const directArgs = { connectionId: f.args.connectionId };
  const results = await Promise.all([
    f.exec(f.parent, "media_generate", {
      ...directArgs,
      prompt: "First concurrent cover",
    }),
    f.exec(f.parent, "media_generate", {
      ...directArgs,
      prompt: "Second concurrent cover",
    }),
  ]);
  assert.equal(f.posts(), 1, JSON.stringify(results));
  assert.equal(results.filter((r) => r.notCreated).length, 1);
  const original = f.store.all("mediaJobs")[0];
  assert.equal(original.status, "completed");
  const repeated = await f.exec(f.parent, "media_generate", {
    ...directArgs,
    prompt: "Yet another description",
  });
  assert.equal(repeated.existingJobId, original.id);
  assert.equal(f.posts(), 1);
  for (const goal of [f.parent.goal, "发布1篇新文章，需要两张配图。"]) {
    const other = f.runtime.enqueue({
      botId: f.bot.id,
      goal,
      siteOrigin: "https://site.example",
    });
    const first = await f.exec(other, "media_generate", {
      ...directArgs,
      prompt: "Cover for a separate article",
    });
    assert.equal(first.status, "completed", JSON.stringify(first));
    assert.notEqual(first.id, original.id);
    if (goal.includes("两张")) {
      const second = await f.exec(other, "media_generate", {
        ...directArgs,
        prompt: "Requested second image",
      });
      assert.equal(second.status, "completed", JSON.stringify(second));
      assert.notEqual(second.id, first.id);
    }
  }
  assert.equal(f.posts(), 4);
});

test("a fixed image worker creates a real file, hands it back with zero language-model turns, and survives recovery without paying twice", async (t) => {
  const f = await setup(t);
  await f.restart();
  const second = await f.exec(
    f.parent,
    "spawn_image_agent",
    f.args,
    "make-image",
  );
  assert.equal(second.taskId, f.worker.taskId);
  await f.runtime.run(f.worker.taskId, new AbortController().signal);
  const task = f.store.get("tasks", f.worker.taskId);
  assert.equal(task.status, "completed", task.error);
  assert.match(task.result, /不代表已做目视检查/);
  assert.equal(f.models(), 0);
  assert.equal(f.posts(), 1);
  const job = f.store.all("mediaJobs")[0];
  assert.equal(job.status, "completed");
  const artifact = f.store.get("artifacts", job.artifactIds[0]);
  assert(
    artifact.image.width > 0 && artifact.image.height > 0 && artifact.sha256,
  );
  const reply = await f.exec(f.parent, "wait_for_tasks", {
    taskIds: [task.id],
  });
  assert(JSON.stringify(reply).includes(artifact.sha256));
  assert.equal(f.store.get("tasks", task.id).agentResultCollected, true);
  assert.equal(f.store.all("approvals").length, 0);
  await f.restart();
  assert.equal(f.posts(), 1);
});

test("a fixed image worker cannot expand into shell, OCR, file changes or nested agents", async (t) => {
  const f = await setup(t),
    task = f.store.get("tasks", f.worker.taskId),
    bot = f.runtime.getBot(task.botId);
  for (const name of [
    "terminal_run",
    "file_read",
    "file_copy",
    "browser_action",
    "spawn_agent",
    "spawn_image_agent",
    "enable_task_tools",
  ])
    assert.equal(
      f.runtime.groups.available(f.runtime.tools.get(name), bot, task),
      false,
      name,
    );
  const rejected = await f.exec(task, "terminal_run", {
    command: "echo not-run",
  });
  assert(rejected.error);
  assert.equal(f.store.all("approvals").length, 0);
  assert.equal(f.posts(), 0);
});

test("a longer synchronous image request still stops immediately with task cancellation and never retries the paid POST", async (t) => {
  const f = await setup(t);
  let release;
  f.api.state.bodyGate = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const controller = new AbortController();
  const running = f.runtime.run(f.worker.taskId, controller.signal);
  for (let i = 0; i < 100 && f.posts() === 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.posts(), 1);
  controller.abort();
  release();
  await running;
  assert.equal(f.posts(), 1);
  assert.notEqual(f.store.get("tasks", f.worker.taskId).status, "completed");
  assert.equal(f.models(), 0);
});

test("permission revocation still prevents a fixed worker request and does not fall back to an unbounded model", async (t) => {
  const f = await setup(t);
  f.runtime.saveBot({ id: f.bot.id, accessMode: "read_only" });
  await f.runtime.run(f.worker.taskId, new AbortController().signal);
  assert.notEqual(f.store.get("tasks", f.worker.taskId).status, "completed");
  assert.equal(f.posts(), 0);
  assert.equal(f.models(), 0);
});

test("a nested approval wakes the coordinator once with the actual blocker, stays scoped, and never approves or resumes it", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const a = await f.exec(root, "spawn_agent", {
    name: "Author",
    role: "writer",
    task: "Write the article",
  });
  const author = f.store.get("tasks", a.taskId);
  const b = await f.exec(author, "spawn_agent", {
    name: "Image",
    role: "image",
    task: "Generate an illustration",
  });
  const blocked = f.store.patch("tasks", b.taskId, {
    status: "waiting_approval",
    error: "An operation needs authorization",
  });
  f.store.saveCall({
    id: b.taskId + ":crop",
    taskId: b.taskId,
    status: "pending",
    name: "terminal_run",
  });
  const waiting = f.store.patch("tasks", author.id, {
    status: "waiting_children",
    waitingChildren: [blocked.id],
  });
  const d = f.runtime.deliveries;
  assert.equal(d.ready(root, [waiting]), true);
  const notice = d.collect(root, [waiting])[0];
  assert.equal(notice.blockingDescendants[0].taskId, blocked.id);
  assert.equal(notice.blockingDescendants[0].tool, "terminal_run");
  assert.equal(notice.blockingDescendants[0].requiresUser, true);
  assert.equal(d.ready(f.store.get("tasks", root.id), [waiting]), false);
  assert.equal(f.store.get("tasks", blocked.id).status, "waiting_approval");
  f.store.patch("tasks", blocked.id, {
    status: "waiting_user",
    error: "Need information",
  });
  assert.equal(d.ready(f.store.get("tasks", root.id), [waiting]), true);
  f.store.patch("tasks", blocked.id, { botWorkspaceId: "foreign" });
  assert.deepEqual(d.descendantBlockers(waiting), []);
  f.store.patch("tasks", blocked.id, {
    botWorkspaceId: waiting.botWorkspaceId,
    parentId: root.id,
  });
  assert.deepEqual(
    d.descendantBlockers(waiting),
    [],
    "a peer is not a descendant",
  );
});

test("a correction stops a fixed worker before generation and never reinterprets it with another model call", async (t) => {
  const f = await setup(t);
  f.store.patch("tasks", f.worker.taskId, {
    steering: [{ content: "先不要生成图片" }],
  });
  await f.runtime.run(f.worker.taskId, new AbortController().signal);
  const child = f.store.get("tasks", f.worker.taskId);
  assert.equal(child.status, "paused");
  assert.equal(child.pauseReason, "coordinator");
  assert.equal(f.posts(), 0);
  assert.equal(f.models(), 0);
});

test("a fixed worker retries downloading saved output without another generation or model request", async (t) => {
  const f = await setup(t);
  f.api.state.failDownloads = 1;
  await f.runtime.run(f.worker.taskId, new AbortController().signal);
  assert.equal(f.store.get("tasks", f.worker.taskId).status, "waiting_media");
  const job = f.store.all("mediaJobs")[0];
  assert.equal(job.status, "download_error");
  f.store.patch("mediaJobs", job.id, { nextPollAt: 0 });
  f.runtime.media.tick();
  const download = f.runtime.media.inflight.get(job.id)?.promise;
  assert(download, "the background scheduler must start the saved download");
  await download;
  assert.equal(f.store.get("mediaJobs", job.id).status, "completed");
  await f.runtime.run(f.worker.taskId, new AbortController().signal);
  assert.equal(f.store.get("tasks", f.worker.taskId).status, "completed");
  assert.equal(f.posts(), 1);
  assert.equal(f.models(), 0);
});
