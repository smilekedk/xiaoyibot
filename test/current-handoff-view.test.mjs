import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";

test("revision refreshes already received source versions from collected authors without importing unrelated files", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const authorBot = f.runtime.saveBot({ name: "作者", role: "写作" });
  const translatorBot = f.runtime.saveBot({ name: "翻译", role: "翻译" });
  const spawn = await f.exec(root, "delegate_task", {
    botId: authorBot.id,
    task: "写作 article.json",
  });
  const author = f.store.get("tasks", spawn.taskId);
  const original = await f.exec(author, "file_write", {
    path: "article.json",
    expectedHash: "",
    content: '{"en":{"body":"Original source"}}',
  });
  f.store.patch("tasks", author.id, { status: "completed", result: "交稿" });
  await f.exec(root, "wait_for_tasks", { taskIds: [author.id] });
  const delegated = await f.exec(root, "delegate_task", {
    botId: translatorBot.id,
    task: "翻译",
    artifactIds: [original.id],
  });
  const translator = f.store.get("tasks", delegated.taskId);
  f.store.patch("tasks", translator.id, {
    status: "completed",
    result: "交稿",
  });
  const revised = await f.exec(root, "send_task_message", {
    taskId: author.id,
    content: "只修改原稿",
  });
  const revision = f.store.get("tasks", revised.taskId);
  const current = await f.exec(revision, "file_write", {
    path: "article.json",
    expectedHash: original.sha256,
    jsonEdits: [{ pointer: "/en/body", value: "Updated source" }],
  });
  await f.exec(revision, "file_write", {
    path: "unrelated.json",
    expectedHash: "",
    content: "{}",
  });
  f.store.patch("tasks", revision.id, {
    status: "completed",
    result: "修订已交稿",
  });
  await f.exec(root, "wait_for_tasks", { taskIds: [revision.id] });
  const continued = await f.exec(root, "send_task_message", {
    taskId: translator.id,
    content: "基于最新原稿补齐来源",
    artifactIds: [],
  });
  assert(continued.taskId, JSON.stringify(continued));
  const child = f.store.get("tasks", continued.taskId);
  const inputs = f.runtime.handoffInputs(child);
  assert.deepEqual(
    inputs.map((a) => [a.path, a.sha256]),
    [["article.json", current.sha256]],
  );
  const read = await f.exec(child, "file_read", {
    path: "article.json",
    jsonPointers: ["/en/body"],
  });
  assert(!read.error, JSON.stringify(read));
  assert(JSON.stringify(read).includes("Updated source"));
  assert.equal(f.store.get("artifacts", original.id).sha256, original.sha256);
  f.store.patch("bots", translatorBot.id, {
    permissions: { ...translatorBot.permissions, files: false },
  });
  const denied = await f.exec(root, "send_task_message", {
    taskId: translator.id,
    content: "补齐来源",
    artifactIds: [current.id],
  });
  assert.match(denied.error, /文件权限/);
});

test("a coordinator sees only the current artifact ID while historical versions remain protected", async (t) => {
  const f = controlFixture(t),
    parent = f.root();
  const spawned = await f.exec(parent, "spawn_agent", {
    name: "作者",
    role: "写作",
    task: "写入 article.json",
  });
  const child = f.store.get("tasks", spawned.taskId);
  const first = await f.exec(child, "file_write", {
    path: "article.json",
    expectedHash: "",
    content: JSON.stringify({ title: "First", body: "Draft" }),
  });
  const old = f.runtime.latestTaskArtifacts(child.id)[0];
  const second = await f.exec(child, "file_write", {
    path: "article.json",
    expectedHash: first.sha256,
    jsonEdits: [{ pointer: "/title", value: "Final" }],
  });
  const current = f.runtime.latestTaskArtifacts(child.id)[0];
  f.store.patch("tasks", child.id, { status: "completed", result: "Finished" });
  await f.exec(parent, "wait_for_tasks", { taskIds: [child.id] });
  const list = await f.exec(parent, "list_handoff_inputs");
  assert.equal(list.total, 1);
  assert.equal(list.inputs[0].id, current.id);
  assert.equal(list.inputs[0].sha256, second.sha256);
  assert.equal(list.inputs[0].receivedArtifactId, undefined);
  const context = f.runtime.executionContext(
    f.bot,
    f.store.get("tasks", parent.id),
    undefined,
    true,
  );
  assert(context.includes(current.id));
  assert(!context.includes(old.id));
  assert(!context.includes(first.sha256));
  assert.equal(f.store.get("artifacts", old.id).sha256, first.sha256);
  await assert.rejects(
    f.runtime.handoffArtifacts(f.store.get("tasks", parent.id), [old.id]),
    /文件已变化/,
  );
  const delivered = await f.runtime.handoffArtifacts(
    f.store.get("tasks", parent.id),
    [current.id],
  );
  assert.equal(delivered[0].sha256, second.sha256);
});
