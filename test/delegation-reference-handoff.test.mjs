import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { controlFixture } from "./control-fixture.mjs";

test("a named but unaccepted manuscript cannot silently create translators without versioned input", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const spawned = await f.exec(root, "spawn_agent", {
    name: "Author",
    role: "writer",
    task: "Write draft/en.json",
  });
  const author = f.store.get("tasks", spawned.taskId);
  const written = await f.exec(author, "file_write", {
    path: "draft/en.json",
    expectedHash: "",
    content: '{"en":{"body":"Original"}}',
  });
  const stage = await f.exec(author, "submit_work", {
    content: "已写入英文稿，仍须独立审核，按本阶段文件版本交接。",
  });
  f.store.patch("tasks", author.id, {
    status: "paused",
    pauseReason: "handoff",
  });
  await f.exec(root, "wait_for_tasks", { taskIds: [author.id] });
  const translator = f.runtime.saveBot({
    name: "Translator",
    role: "translator",
  });
  const task = "读取 draft/en.json，翻译并交付 draft/fr.json。";
  const before = f.store.all("tasks").length;
  const fixed = await f.exec(root, "delegate_task", {
    botId: translator.id,
    task,
  });
  assert.match(fixed.error, /尚未派活.*accept_task_delivery/);
  const temporary = await f.exec(root, "spawn_agent", {
    name: "Translator",
    role: "translator",
    task,
  });
  assert.match(temporary.error, /尚未派活.*accept_task_delivery/);
  assert.equal(f.store.all("tasks").length, before);
  const accepted = await f.exec(root, "accept_task_delivery", {
    taskId: author.id,
    stageRef: stage.ref,
    artifactIds: [written.id],
    summary: "接收当前英文稿，未完成项保留，继续安排翻译与独立审核。",
  });
  assert.ok(accepted.accepted, JSON.stringify(accepted));
  const next = await f.exec(root, "delegate_task", {
    botId: translator.id,
    task,
  });
  assert.ok(next.taskId, JSON.stringify(next));
  assert.deepEqual(
    f.store.get("tasks", next.taskId).inputArtifacts.map((a) => a.sha256),
    [written.sha256],
  );
});

test("delegation naming a received source carries its actual version without optional IDs", async (t) => {
  const f = controlFixture(t),
    root = f.runtime.enqueue({
      botId: f.bot.id,
      goal: "发布一篇文章",
      siteOrigin: "https://example.test",
    });
  const author = await f.exec(root, "spawn_agent", {
    name: "作者",
    role: "写作",
    task: "交付 draft/en.json",
  });
  const task = f.store.get("tasks", author.taskId);
  const written = await f.exec(task, "file_write", {
    path: "draft/en.json",
    expectedHash: "",
    content: '{"en":{"body":"Original"}}',
  });
  assert(written.sha256, JSON.stringify(written));
  f.store.patch("tasks", task.id, { status: "completed", result: "已交稿" });
  await f.exec(root, "wait_for_tasks", { taskIds: [task.id] });
  const translator = f.runtime.saveBot({ name: "译者", role: "翻译" });
  const result = await f.exec(root, "delegate_task", {
    botId: translator.id,
    task: "必读原稿：draft/en.json。file_write 交付 draft/zh.json。",
  });
  assert(result.taskId, JSON.stringify(result));
  const child = f.store.get("tasks", result.taskId);
  assert.deepEqual(
    child.inputArtifacts.map((a) => [a.id, a.sha256]),
    [[written.id, written.sha256]],
  );
  assert.deepEqual(f.runtime.deliveries.draftTargets(child), ["draft/zh.json"]);
  assert.deepEqual(
    f.runtime.referencedHandoffIds(
      root,
      `读取 ${path.join(f.runtime.workspace, "draft/en.json")}。`,
    ),
    [written.id],
  );
  assert.deepEqual(
    f.runtime.referencedHandoffIds(root, "读取 other/draft/en.json.backup"),
    [],
  );
  const noFiles = await f.exec(root, "delegate_task", {
    botId: translator.id,
    task: "只讨论 draft/en.json 的名称。",
    artifactIds: [],
  });
  assert.deepEqual(f.store.get("tasks", noFiles.taskId).inputArtifacts, []);
});

test("inferred handoffs still reject stale bytes, unrelated tasks and disabled file access", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    other = f.root();
  const source = await f.exec(root, "file_write", {
    path: "draft/source.json",
    expectedHash: "",
    content: "{}",
  });
  await f.exec(other, "file_write", {
    path: "unrelated.json",
    expectedHash: "",
    content: "{}",
  });
  assert.deepEqual(
    f.runtime.referencedHandoffIds(root, "读取 unrelated.json"),
    [],
  );
  const receiver = f.runtime.saveBot({
    name: "接收者",
    role: "翻译",
    permissions: { ...f.bot.permissions, files: false },
  });
  const denied = await f.exec(root, "delegate_task", {
    botId: receiver.id,
    task: "读取 draft/source.json 并翻译",
  });
  assert.match(denied.error, /文件权限/);
  f.store.patch("bots", receiver.id, {
    permissions: { ...f.bot.permissions, files: true },
  });
  fs.writeFileSync(
    path.join(f.runtime.workspace, "draft/source.json"),
    '{"changed":true}',
  );
  const stale = await f.exec(root, "delegate_task", {
    botId: receiver.id,
    task: "读取 draft/source.json 并翻译",
  });
  assert.match(stale.error, /文件已变化/);
  assert.equal(
    f.store.all("tasks").filter((task) => task.parentId === root.id).length,
    0,
  );
  assert(source.sha256);
});

test("a sole output declaration excludes reference files even without a received artifact", async (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "发布 1 篇文章",
    siteOrigin: "https://example.test",
  });
  const writer = f.runtime.saveBot({ name: "中文作者", role: "写作" });
  const child = f.runtime.enqueue({
    botId: writer.id,
    parentId: root.id,
    source: "delegation",
    goal: "你的输出文件：draft/zh-cn-master.json，只写这一个文件，不要改动 en-master.json。\n必读事实基准：draft/en-master.json。辅助材料 draft/research/notes.md。\n用 file_write 保存。",
  });
  assert.deepEqual(f.runtime.deliveries.draftTargets(child), [
    "draft/zh-cn-master.json",
  ]);
  const write = await f.exec(child, "file_write", {
    path: "draft/zh-cn-master.json",
    expectedHash: "",
    content: '{"zh-cn":{"body":"完整译文"}}',
  });
  assert(write.sha256, JSON.stringify(write));
  assert.deepEqual(
    f.runtime.deliveries.missingAssignedFiles(f.store.get("tasks", child.id)),
    [],
  );
});
