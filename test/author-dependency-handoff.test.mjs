import test from "node:test";
import assert from "node:assert/strict";
import { legacyPublicationFixture as controlFixture } from "./control-fixture.mjs";
import { taskToolCatalog } from "../server/model-tool-scope.mjs";

const goal = "自主派活，选题并发布一篇新文章；独立审核最终稿。";
const call = (name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: "finish",
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
const run = (f, task) => f.runtime.run(task.id, new AbortController().signal);

async function authorFixture(t, options = {}) {
  const f = controlFixture(t, options);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal,
    siteOrigin: "https://different-cms.test",
  });
  const created = await f.exec(root, "spawn_agent", {
    name: "Author",
    role: "article writer",
    task: "交付 out/final.json 和配图",
    deliveryContract: {
      outputs: [{ path: "out/final.json", language: "en" }],
      languages: ["en"],
      imageRequired: true,
    },
  });
  assert.ok(created.taskId, JSON.stringify(created));
  const author = f.store.get("tasks", created.taskId);
  const draft = await f.exec(author, "file_write", {
    path: "out/final.json",
    expectedHash: "",
    content: JSON.stringify({
      slug: "actual-story",
      en: {
        title: "Actual title",
        body: "Verified manuscript text.",
      },
    }),
  });
  assert.ok(draft.sha256, JSON.stringify(draft));
  const imageBot = f.runtime.saveBot({
    name: "Image worker",
    role: "image generation",
  });
  const image = f.runtime.enqueue({
    botId: imageBot.id,
    parentId: author.id,
    source: "delegation",
    goal: "Generate this article's cover",
  });
  f.store.patch("tasks", author.id, {
    deliveryFlow: {
      ...f.store.get("tasks", author.id).deliveryFlow,
      queries: 6,
    },
  });
  return Object.assign(f, { root, author, draft, image });
}

async function completeCover(f) {
  const cover = await f.exec(f.image, "file_write", {
    path: "out/real-cover.svg",
    expectedHash: "",
    content:
      '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20"/></svg>',
  });
  f.store.put("mediaJobs", {
    id: "ready-image",
    taskId: f.image.id,
    kind: "image",
    status: "completed",
    artifactIds: [cover.id],
  });
  f.store.patch("artifacts", cover.id, {
    mediaKind: "image",
    mediaJobId: "ready-image",
  });
  f.store.patch("tasks", f.image.id, {
    status: "completed",
    result: "Actual image saved",
  });
  return cover;
}

test("explicit author finish pending only its cover completes through durable submit without another model turn, including restart", async (t) => {
  let turns = 0;
  const f = await authorFixture(t, {
    complete: async () => {
      turns++;
      throw new Error("No model needed for image handoff");
    },
  });
  const submitted = await f.exec(f.author, "submit_work", {
    content: "正文已完成并按版本交付，仅实际图片尚未收取。",
    finishTask: true,
  });
  assert.equal(submitted.completionAllowed, false);
  assert.ok(f.store.get("tasks", f.author.id).imageFinishIntent);
  const cover = await completeCover(f);
  f.runtime.agents.collect(f.store.get("tasks", f.image.id), f.author.id);
  await f.restart();
  await run(f, f.author);
  const result = f.store.get("tasks", f.author.id);
  assert.equal(result.status, "completed", result.error);
  assert.equal(turns, 0);
  assert.deepEqual(result.stageDelivery.gaps, []);
  assert.deepEqual(
    result.stageDelivery.manifest.map((a) => a.id).sort(),
    [f.draft.id, cover.id].sort(),
  );
  assert.equal(f.store.all("contentReviews").length, 0);
  assert.equal(
    f.store.calls(f.author.id).filter((c) => c.name === "file_read").length,
    0,
  );
});

test("image finish intent cannot accept revised bytes, new user input, or an unknown cover", async (t) => {
  const f = await authorFixture(t);
  await f.exec(f.author, "submit_work", {
    content: "正文已经完成，仅配图等待收取，完成后交回审核。",
    finishTask: true,
  });
  f.store.patch("tasks", f.author.id, { status: "running" });
  assert.equal(
    await f.runtime.deliveries.finishAfterImage(
      f.store.get("tasks", f.author.id),
    ),
    undefined,
  );
  await completeCover(f);
  f.runtime.agents.collect(f.store.get("tasks", f.image.id), f.author.id);
  const ready = f.store.get("tasks", f.author.id);
  assert.ok(await f.runtime.deliveries.finishAfterImage(ready));
  f.store.patch("tasks", f.author.id, {
    steering: [{ content: "请补充事实核查。" }],
  });
  assert.equal(
    await f.runtime.deliveries.finishAfterImage(
      f.store.get("tasks", f.author.id),
    ),
    undefined,
  );
  f.store.patch("tasks", f.author.id, { steering: [] });
  await f.exec(f.author, "file_write", {
    path: "out/final.json",
    expectedHash: f.draft.sha256,
    content: JSON.stringify({
      en: { title: "Changed", body: "Changed draft must be handed off again." },
    }),
  });
  assert.equal(
    await f.runtime.deliveries.finishAfterImage(
      f.store.get("tasks", f.author.id),
    ),
    undefined,
  );
});

test("delivery read guard leaves a first required image dispatch visible, without unlocking research or repeated dispatch", async (t) => {
  let checked = false,
    f;
  f = await authorFixture(t, {
    complete: async (_bot, _messages, tools) => {
      const names = tools.map((tool) => tool.function.name);
      assert.ok(names.includes("spawn_image_agent"), JSON.stringify(names));
      assert.ok(names.includes("media_connections"));
      assert.ok(!names.includes("web_read") && !names.includes("file_read"));
      checked = true;
      f.runtime.control(f.author.id, "pause");
      return { content: "Test stopped after checking the actual catalog." };
    },
  });
  f.store.patch("tasks", f.image.id, {
    status: "completed",
    agentResultCollected: true,
  });
  await run(f, f.author);
  assert.equal(checked, true);
  f.store.put("mediaJobs", {
    id: "uncertain-image",
    taskId: f.author.id,
    kind: "image",
    status: "unknown",
  });
  assert.deepEqual(
    f.runtime.deliveries.imageHandoffTools(f.store.get("tasks", f.author.id)),
    [],
  );
});

test("guarded writer dispatches its cover once and parks without making a partial submit or another model request", async (t) => {
  let requests = 0,
    connection;
  const f = await authorFixture(t, {
    complete: async () => {
      requests++;
      assert.equal(requests, 1);
      return call("spawn_image_agent", {
        connectionId: connection.id,
        prompt: "Cover for the current manuscript",
        waitForResult: false,
      });
    },
  });
  connection = f.runtime.media.save({
    provider: "ark-image",
    name: "Not invoked by this dispatch test",
    baseUrl: "https://example.test/api/v3",
    model: "fixture",
    apiKey: "fixture-only",
    allBots: true,
    botIds: [],
    confirm: false,
  });
  f.store.patch("tasks", f.image.id, {
    status: "completed",
    agentResultCollected: true,
  });
  await run(f, f.author);
  const author = f.store.get("tasks", f.author.id);
  assert.equal(author.status, "waiting_children", author.error);
  assert.equal(requests, 1);
  assert.equal(
    f.store.calls(author.id).filter((c) => c.name === "spawn_image_agent")
      .length,
    1,
  );
  assert.equal(
    f.store.calls(author.id).filter((c) => c.name === "submit_work").length,
    0,
  );
  assert.ok(
    author.stageDelivery.waitingImage,
    "prose can be translated while the cover is pending",
  );
  assert.deepEqual(f.runtime.deliveries.imageHandoffTools(author), []);
});

test("a user stop during native image-finish validation prevents the synthetic submit", async (t) => {
  const f = await authorFixture(t);
  await f.exec(f.author, "submit_work", {
    content: "正文已经写好，本分工仅剩实际图片等待收取。",
    finishTask: true,
  });
  await completeCover(f);
  f.runtime.agents.collect(f.store.get("tasks", f.image.id), f.author.id);
  f.store.patch("tasks", f.author.id, { status: "running" });
  const prepare = f.runtime.deliveries.prepare.bind(f.runtime.deliveries);
  f.runtime.deliveries.prepare = async (...args) => {
    const result = await prepare(...args);
    f.runtime.control(f.author.id, "pause");
    return result;
  };
  assert.equal(
    await f.runtime.deliveries.finishAfterImage(
      f.store.get("tasks", f.author.id),
    ),
    undefined,
  );
  assert.equal(f.store.get("tasks", f.author.id).pauseReason, "user");
});

test("a preflight helper cannot bypass author-first dispatch or end its compact catalog after three turns", async (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal,
    siteOrigin: "https://another-cms.test",
  });
  f.store.patch("tasks", root.id, { steps: 7 });
  for (const role of ["后台字段核对", "researcher", "general assistant"]) {
    const rejected = await f.exec(root, "spawn_agent", {
      name: "Preparation",
      role,
      task: "先核对后台字段，再派作者",
    });
    assert.match(rejected.error, /先派作者/);
  }
  assert.equal(f.store.all("agents").length, 0);
  const current = f.store.get("tasks", root.id);
  assert.equal(f.runtime.editorial.phase(current), "assign");
  const catalog = taskToolCatalog(
    [...f.runtime.tools.values()],
    f.bot,
    current,
    undefined,
    f.runtime.editorial.phase(current),
  );
  assert.equal(catalog.phase, "assign");
  assert.ok(!catalog.active.some((t) => t.name === "browser_read"));
  const explicit = f.runtime.enqueue({
    botId: f.bot.id,
    goal: goal + "先检查网站后台，然后派活。",
    siteOrigin: "https://another-cms.test",
  });
  const allowed = await f.exec(explicit, "spawn_agent", {
    name: "Preparation",
    role: "后台字段核对",
    task: "按用户要求先核对字段",
  });
  assert.ok(allowed.taskId, JSON.stringify(allowed));
});

test("a written author parks for an unfinished image across restart without a model turn, then submits the exact two artifacts", async (t) => {
  let turns = 0;
  const f = await authorFixture(t, {
    complete: async () => {
      turns++;
      return call("submit_work", {
        finishTask: true,
        content: "稿件和本篇实际配图已交齐，按写入版本交给独立审核。",
      });
    },
  });
  await run(f, f.author);
  assert.equal(turns, 0);
  assert.equal(f.store.get("tasks", f.author.id).status, "waiting_children");
  assert.equal(f.store.get("tasks", f.author.id).stageDelivery, undefined);
  await f.restart();
  await run(f, f.author);
  assert.equal(turns, 0);
  assert.equal(
    f.store.calls(f.author.id).filter((c) => c.name === "wait_for_tasks")
      .length,
    1,
  );
  const cover = await f.exec(f.image, "file_write", {
    path: "out/cover.svg",
    expectedHash: "",
    content:
      '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20"/></svg>',
  });
  assert.ok(cover.sha256, JSON.stringify(cover));
  f.store.put("mediaJobs", {
    id: "image-job",
    taskId: f.image.id,
    status: "completed",
    kind: "image",
    artifactIds: [cover.id],
  });
  f.store.patch("artifacts", cover.id, {
    mediaKind: "image",
    mediaJobId: "image-job",
  });
  f.store.patch("tasks", f.image.id, {
    status: "completed",
    result: "Cover generated",
  });
  await run(f, f.author);
  const result = f.store.get("tasks", f.author.id);
  assert.equal(
    turns,
    1,
    JSON.stringify({ status: result.status, error: result.error }),
  );
  assert.equal(result.status, "completed", JSON.stringify(result.error));
  assert.equal(result.stageDelivery.completionAllowed, true);
  assert.deepEqual(result.stageDelivery.gaps, []);
  assert.deepEqual(
    result.stageDelivery.manifest.map((a) => a.id).sort(),
    [f.draft.id, cover.id].sort(),
  );
  assert.equal(
    f.store.calls(f.author.id).filter((c) => c.name === "file_read").length,
    0,
  );
  assert.equal(
    f.store.all("contentReviews").length,
    0,
    "handoff is not a review verdict",
  );
});

test("dependency collection preserves a manual pause and records actual missing-image gaps instead of reporting an empty gap list", async (t) => {
  let turns = 0;
  const f = await authorFixture(t, {
    complete: async () => {
      turns++;
      return {
        content: "英文文件已写入，配图仍等待用户处理，不能声称整份成果完成。",
      };
    },
  });
  f.runtime.control(f.image.id, "pause");
  await run(f, f.author);
  const result = f.store.get("tasks", f.author.id);
  assert.equal(turns, 1);
  assert.equal(result.status, "paused");
  assert.equal(result.pauseReason, "handoff");
  assert.equal(result.stageDelivery.completionAllowed, false);
  assert.match(result.stageDelivery.gaps.join(" "), /图片/);
  assert.equal(result.stageDelivery.manifest[0].sha256, f.draft.sha256);
  assert.equal(
    result.stageDelivery.manifest[0].manuscriptBodies[0].slug,
    "actual-story",
  );
  assert.equal(f.store.get("tasks", f.image.id).pauseReason, "user");
  assert.equal(f.store.all("approvals").length, 0);
});

test("a failed image is collected once and the writer reports the gap without restarting it", async (t) => {
  let turns = 0;
  const f = await authorFixture(t, {
    complete: async () => {
      turns++;
      return {
        content:
          "稿件已交齐，图片请求超时且结果未知，保留缺口，不能宣称图片成功。",
      };
    },
  });
  f.store.patch("tasks", f.image.id, {
    status: "failed",
    error: "provider timeout",
  });
  f.store.put("mediaJobs", {
    id: "unknown-image",
    taskId: f.image.id,
    status: "unknown",
    kind: "image",
  });
  // Preserve closing mode after the failed receipt. Otherwise normal tools
  // are still available to complete any missing work under the same contract.
  f.store.patch("tasks", f.author.id, { deliveryReview: { attempts: 0 } });
  await run(f, f.author);
  const current = f.store.get("tasks", f.author.id);
  assert.equal(turns, 1);
  assert.equal(current.status, "paused");
  assert.match(current.stageDelivery.gaps.join(" "), /图片/);
  assert.match(
    current.stageDelivery.gaps.join(" "),
    /unknown-image.*不能因超时再次生成/,
  );
  assert.equal(f.store.get("tasks", f.image.id).status, "failed");
  assert.equal(f.store.get("tasks", f.image.id).agentResultCollected, true);
  assert.equal(
    f.store.calls(f.author.id).filter((c) => c.name === "wait_for_tasks")
      .length,
    1,
  );
});

test("a user pause during asynchronous final-file validation wins over a forced handoff", async (t) => {
  const f = await authorFixture(t);
  const prepare = f.runtime.deliveries.prepare.bind(f.runtime.deliveries);
  f.store.patch("tasks", f.author.id, { status: "running" });
  f.runtime.deliveries.prepare = async (...args) => {
    const result = await prepare(...args);
    f.runtime.control(f.author.id, "pause");
    return result;
  };
  await f.runtime.deliveries.acceptReview(f.store.get("tasks", f.author.id), {
    content: "保留实际文件与尚未完成的配图交付。",
  });
  const current = f.store.get("tasks", f.author.id);
  assert.equal(current.status, "paused");
  assert.equal(current.pauseReason, "user");
  assert.equal(current.stageDelivery, undefined);
});

test("a correction arriving during file validation is consumed before any forced stage close", async (t) => {
  const f = await authorFixture(t);
  const prepare = f.runtime.deliveries.prepare.bind(f.runtime.deliveries);
  f.store.patch("tasks", f.author.id, { status: "running" });
  f.runtime.deliveries.prepare = async (...args) => {
    const result = await prepare(...args);
    f.runtime.control(
      f.author.id,
      "steer",
      "请先修正稿件里明确指出的事实错误。",
      [],
      { steerScope: "task" },
    );
    return result;
  };
  await f.runtime.deliveries.acceptReview(f.store.get("tasks", f.author.id), {
    content: "这份稿件已经全部完成，准备结束。",
  });
  const current = f.store.get("tasks", f.author.id);
  assert.equal(current.status, "running");
  assert.equal(current.steering.length, 1);
  assert.equal(current.stageDelivery, undefined);
});
