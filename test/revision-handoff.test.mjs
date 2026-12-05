import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { controlFixture } from "./control-fixture.mjs";
const call = (name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: "op",
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
function setup(f) {
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "自主选题并独立审核后发布一篇新文章",
    siteOrigin: "https://example.test",
  });
  const bot = f.runtime.saveBot({ name: "译者", role: "文章翻译" });
  const work = f.runtime.enqueue({
    botId: bot.id,
    parentId: root.id,
    source: "delegation",
    goal: "用 file_write 交付文件 draft/fr.json",
  });
  return { root, bot, work };
}
test("a revision closes with version-checked patches and formal delivery after exhausting reads", async (t) => {
  let turns = 0,
    work,
    oldHash;
  const f = controlFixture(t, {
    complete: async (bot, _messages, schemas) => {
      turns++;
      assert.notEqual(bot._requestToolChoice, "none");
      assert.deepEqual(schemas.map((s) => s.function.name).sort(), [
        "file_write",
        "submit_work",
      ]);
      if (turns === 1)
        return call("file_write", {
          path: "draft/fr.json",
          expectedHash: oldHash,
          jsonEdits: [{ pointer: "/fr/summary", value: "Corrected." }],
        });
      return call("submit_work", {
        content:
          "已修正审核指出的摘要问题，按本次最新稿件版本交付，请主 Bot 转交独立审核。",
        finishTask: true,
      });
    },
  });
  const s = setup(f);
  const initial = await f.exec(s.work, "file_write", {
    path: "draft/fr.json",
    expectedHash: "",
    content: JSON.stringify({
      fr: { summary: "Too long.", body: "Verified body." },
    }),
  });
  oldHash = initial.sha256;
  f.store.patch("tasks", s.work.id, {
    status: "completed",
    result: "已交付初稿",
  });
  work = f.runtime.enqueue({
    botId: s.bot.id,
    parentId: s.root.id,
    source: "delegation",
    goal: "只修改 draft/fr.json 的摘要，file_write 后交付。",
    inputArtifacts: [f.store.get("artifacts", initial.id)],
  });
  f.store.patch("tasks", work.id, {
    followsTaskId: s.work.id,
    deliveryFlow: { queries: 24 },
  });
  await f.runtime.run(work.id, new AbortController().signal);
  const final = f.store.get("tasks", work.id);
  assert.equal(final.status, "completed");
  assert.equal(turns, 2);
  assert.equal(
    f.store.calls(work.id).filter((c) => c.name === "file_read").length,
    0,
  );
  assert.notEqual(final.stageDelivery.artifacts[0].sha256, oldHash);
  assert.equal(
    f.store.all("contentReviews").length,
    0,
    "a delivery does not invent an independent review",
  );
});
test("forced revision never offers sibling inputs, external files, review files or stale hashes", async (t) => {
  const f = controlFixture(t),
    s = setup(f);
  const input = await f.exec(s.root, "file_write", {
    path: "draft/en.json",
    expectedHash: "",
    content: '{"en":{"body":"Reference"}}',
  });
  const own = await f.exec(s.work, "file_write", {
    path: "draft/fr.json",
    expectedHash: "",
    content: '{"fr":{"body":"Draft"}}',
  });
  const work = {
    ...f.store.get("tasks", s.work.id),
    inputArtifacts: [f.store.get("artifacts", input.id)],
  };
  const d = f.runtime.deliveries,
    targets = d.revisionTargets(work);
  assert.deepEqual(
    targets.map((a) => a.path),
    ["draft/fr.json"],
  );
  const patch = call("file_write", {
    path: "draft/fr.json",
    expectedHash: own.sha256,
    jsonEdits: [{ pointer: "/fr/body", value: "Corrected" }],
  });
  assert.equal(d.allowedRevisionBatch(work, patch, targets), true);
  assert.equal(
    d.allowedRevisionBatch(
      work,
      call("file_write", {
        path: "draft/en.json",
        expectedHash: input.sha256,
        content: "Overwrite",
      }),
      targets,
    ),
    false,
  );
  assert.equal(
    d.allowedRevisionBatch(
      work,
      call("file_write", {
        path: "draft/fr.json",
        expectedHash: "0".repeat(64),
        content: "Stale",
      }),
      targets,
    ),
    false,
  );
  const mixed = structuredClone(patch);
  mixed.tool_calls.push(
    ...call("web_read", { url: "https://example.test/again" }).tool_calls,
  );
  assert.equal(d.allowedRevisionBatch(work, mixed, targets), false);
  assert.deepEqual(
    d.revisionTargets({ ...work, contentReviewRequestId: "review" }),
    [],
  );
  const resolved = path.resolve(f.runtime.workspace, targets[0].path);
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  assert.deepEqual(
    d.revisionTargets({
      ...work,
      deliveryReview: { revisionWrites: [key, key] },
    }),
    [],
  );
});
test("a stalled author returns newly written versions, not an obsolete handoff snapshot", async (t) => {
  let turns = 0;
  const f = controlFixture(t, {
    complete: async () => {
      turns++;
      return call("file_read", { path: "draft/fr.json" });
    },
  });
  const { root, work } = setup(f);
  const old = await f.exec(work, "file_write", {
    path: "draft/fr.json",
    expectedHash: "",
    content: '{"fr":{"body":"Initial"}}',
  });
  await f.exec(work, "submit_work", {
    content: "初步稿件，尚未完成，等待具体返修要求后继续。",
  });
  const updated = await f.exec(work, "file_write", {
    path: "draft/fr.json",
    expectedHash: old.sha256,
    jsonEdits: [{ pointer: "/fr/body", value: "Fixed" }],
  });
  f.store.patch("tasks", work.id, { deliveryFlow: { queries: 24 } });
  await f.runtime.run(work.id, new AbortController().signal);
  const final = f.store.get("tasks", work.id);
  assert.equal(turns, 2);
  assert.equal(final.status, "paused");
  assert.equal(final.pauseReason, "handoff");
  assert.equal(final.stageDelivery.artifacts[0].sha256, updated.sha256);
  assert.match(final.stageDelivery.content, /尚未证明/);
  const accepted = await f.exec(root, "accept_task_delivery", {
    taskId: work.id,
    stageRef: final.stageDelivery.ref,
    artifactIds: [updated.id],
    summary: "接收最新稿件用于独立审核，尚未证明返修全部完成。",
  });
  assert.equal(accepted.accepted, true, JSON.stringify(accepted));
  assert.equal(f.store.all("contentReviews").length, 0);
});
