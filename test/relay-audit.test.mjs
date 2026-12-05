import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  unlinkSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime, hash } from "../server/runtime.mjs";
import { mediaApiFixture } from "./media-fixture.mjs";

function fixture(t) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/relay-audit-"));
  const store = new Store(directory),
    vault = new Vault(directory);
  const f = { directory, store, vault };
  f.runtime = new Runtime(store, vault, {
    workspace: path.join(directory, "workspace"),
    autostart: false,
  });
  f.owner = store.all("bots")[0];
  f.editor = f.runtime.saveBot({ name: "编辑" });
  f.publisher = f.runtime.saveBot({ name: "发布" });
  f.root = f.runtime.enqueue({ botId: f.owner.id, goal: "编辑后接力交付" });
  let seq = 0;
  f.exec = async (task, name, args, callId = `call-${++seq}`) =>
    JSON.parse(
      await f.runtime.executeCall(
        store.get("tasks", task.id),
        f.runtime.getBot(task.botId),
        {
          id: callId,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
        new AbortController().signal,
      ),
    );
  f.draft = () =>
    f.exec(f.root, "file_write", {
      path: "article.md",
      content: "初稿 V1",
      expectedHash: "",
    });
  f.delegate = (artifact) =>
    f.exec(f.root, "delegate_task", {
      botId: f.editor.id,
      task: "编辑 article.md，再交付",
      artifactIds: [artifact.id],
    });
  f.restart = async () => {
    await f.runtime.close();
    f.runtime = new Runtime(store, vault, { autostart: false });
  };
  t.after(async () => {
    await f.runtime.close();
    store.close();
  });
  return f;
}

test("a relay recipient can verify and forward its own edited version while rejecting unrelated later changes", async (t) => {
  const f = fixture(t),
    draft = await f.draft(),
    assignment = await f.delegate(draft);
  const editorTask = f.store.get("tasks", assignment.taskId);
  const first = await f.exec(editorTask, "file_read", { path: "article.md" });
  assert.equal(first.sha256, draft.sha256);
  const edited = await f.exec(editorTask, "file_write", {
    path: "article.md",
    content: "已审核 V2",
    expectedHash: first.sha256,
  });
  assert.ok(edited.id, JSON.stringify(edited));
  await f.restart();
  const second = await f.exec(editorTask, "file_read", { path: "article.md" });
  assert.equal(second.content, "已审核 V2", JSON.stringify(second));
  assert.equal(second.sha256, edited.sha256);
  const onward = await f.exec(editorTask, "delegate_task", {
    botId: f.publisher.id,
    task: "使用 V2 发布",
    artifactIds: [edited.id],
  });
  assert.equal(onward.artifacts[0].sha256, hash("已审核 V2"));
  writeFileSync(
    path.join(f.runtime.workspace, "article.md"),
    "其他任务偷偷换入 V3",
  );
  assert.match(
    (await f.exec(editorTask, "file_read", { path: "article.md" })).error,
    /已变化/,
  );
  assert.match(
    (
      await f.exec(f.store.get("tasks", onward.taskId), "file_read", {
        path: "article.md",
      })
    ).error,
    /已变化/,
  );
});

test("a temporary assistant inherits received artifact versions when a recipient passes work onward", async (t) => {
  const f = fixture(t),
    draft = await f.draft(),
    assignment = await f.delegate(draft);
  const editorTask = f.store.get("tasks", assignment.taskId);
  const child = await f.exec(editorTask, "spawn_agent", {
    name: "临时核对",
    role: "校对",
    task: "读取 article.md 核对",
  });
  assert.ok(child.taskId, JSON.stringify(child));
  const task = f.store.get("tasks", child.taskId);
  assert.equal(task.inputArtifacts[0]?.sha256, draft.sha256);
  writeFileSync(
    path.join(f.runtime.workspace, "article.md"),
    "其他任务覆盖的内容",
  );
  assert.match(
    (await f.exec(task, "file_read", { path: "article.md" })).error,
    /已变化/,
  );
});

test("a recipient can collect its assistant's edited version without accepting unrelated or unfinished work", async (t) => {
  const f = fixture(t),
    draft = await f.draft(),
    assignment = await f.delegate(draft);
  const editor = f.store.get("tasks", assignment.taskId);
  const edited = await f.exec(editor, "file_write", {
    path: "article.md",
    content: "编辑 V2",
    expectedHash: draft.sha256,
  });
  const child = await f.exec(editor, "spawn_agent", {
    name: "临时润色",
    role: "润色",
    task: "润色并交回 article.md",
  });
  const assistant = f.store.get("tasks", child.taskId);
  assert.equal(assistant.inputArtifacts[0].sha256, edited.sha256);
  const revised = await f.exec(assistant, "file_write", {
    path: "article.md",
    content: "润色 V3",
    expectedHash: edited.sha256,
  });
  assert.ok(revised.id, JSON.stringify(revised));
  assert.match(
    (await f.exec(editor, "file_read", { path: "article.md" })).error,
    /已变化/,
  );
  f.store.patch("tasks", child.taskId, {
    status: "completed",
    result: "润色完成",
  });
  assert.match(
    (await f.exec(editor, "file_read", { path: "article.md" })).error,
    /已变化/,
  );
  const collected = await f.exec(editor, "wait_for_tasks", {
    taskIds: [child.taskId],
  });
  assert.ok(collected[0].artifacts.some((a) => a.id === revised.id));
  await f.restart();
  const read = await f.exec(editor, "file_read", { path: "article.md" });
  assert.equal(read.content, "润色 V3", JSON.stringify(read));
  const assistantAgain = await f.exec(editor, "spawn_agent", {
    name: "再核对",
    role: "核对",
    task: "核对最新 article.md",
  });
  assert.equal(
    f.store.get("tasks", assistantAgain.taskId).inputArtifacts[0].sha256,
    revised.sha256,
  );
  const unrelated = f.runtime.enqueue({
    botId: f.publisher.id,
    goal: "另一个网站的任务",
  });
  await f.exec(unrelated, "file_write", {
    path: "article.md",
    content: "别的任务 V4",
    expectedHash: revised.sha256,
  });
  assert.match(
    (await f.exec(editor, "file_read", { path: "article.md" })).error,
    /已变化/,
  );
});

test("replaying a committed delegation after restart returns its original receipt even if the input file was consumed", async (t) => {
  const f = fixture(t),
    draft = await f.draft();
  const args = {
    botId: f.editor.id,
    task: "消费附件后交付",
    artifactIds: [draft.id],
  };
  const first = await f.exec(f.root, "delegate_task", args, "durable-delegate");
  f.store.patch("tasks", first.taskId, {
    status: "completed",
    result: "已消费并完成",
  });
  f.store.saveCall({
    id: `${f.root.id}:durable-delegate`,
    taskId: f.root.id,
    name: "delegate_task",
    effect: false,
    status: "started",
    args,
  });
  unlinkSync(path.join(f.runtime.workspace, "article.md"));
  await f.restart();
  const replay = await f.exec(
    f.root,
    "delegate_task",
    args,
    "durable-delegate",
  );
  assert.equal(replay.taskId, first.taskId, JSON.stringify(replay));
  assert.equal(replay.status, "completed");
  assert.equal(f.store.all("tasks").length, 2);
  assert.equal(
    f.store
      .messages(`bot:${f.editor.id}`)
      .filter((m) => m.handoff?.stage === "assigned").length,
    1,
  );
});

for (const name of ["delegate_task", "spawn_agent"]) {
  test(`a committed ${name} receipt survives restart plus a user correction without claiming the assignment never ran`, async (t) => {
    const f = fixture(t);
    const args =
      name === "delegate_task"
        ? { botId: f.editor.id, task: "交接后继续处理" }
        : { name: "临时助手", role: "处理", task: "交接后继续处理" };
    const first = await f.exec(f.root, name, args, "committed-call");
    assert.ok(first.taskId, JSON.stringify(first));
    f.store.saveCall({
      id: `${f.root.id}:committed-call`,
      taskId: f.root.id,
      name,
      args,
      effect: false,
      status: "started",
    });
    f.runtime.control(f.root.id, "steer", "补充：保持现有任务，检查新的要求");
    await f.restart();
    const replay = await f.exec(f.root, name, args, "committed-call");
    assert.equal(replay.taskId, first.taskId, JSON.stringify(replay));
    assert.equal(f.store.all("tasks").length, 2);
    assert.equal(f.store.get("tasks", f.root.id).steering.length, 1);
    assert.equal(f.store.get("tasks", first.taskId).steering.length, 1);
    const uncommitted = await f.exec(f.root, name, args, "not-started");
    assert.equal(uncommitted.interrupted_by_user, true);
    assert.equal(f.store.all("tasks").length, 2);
  });
}

test("revoking the receiving Bot's file permission while validating a delivery prevents the new assignment", async (t) => {
  const f = fixture(t),
    draft = await f.draft();
  const handoff = f.runtime.handoffArtifacts.bind(f.runtime);
  f.runtime.handoffArtifacts = async (...args) => {
    const files = await handoff(...args);
    f.runtime.saveBot({ id: f.editor.id, permissions: { files: false } });
    return files;
  };
  const assignment = await f.delegate(draft);
  assert.match(assignment.error || "", /文件权限已关闭/);
  assert.equal(f.store.all("tasks").length, 1);
});

test("received versions cannot be bypassed by write, copy, move or delete even with the replacement's hash", async (t) => {
  const f = fixture(t),
    draft = await f.draft(),
    assignment = await f.delegate(draft);
  const editor = f.store.get("tasks", assignment.taskId);
  f.store.patch("settings", "global", { operationPolicy: "workspace_auto" });
  const file = path.join(f.runtime.workspace, "article.md");
  writeFileSync(file, "无关替换");
  for (const [name, args] of [
    ["file_write", { path: "article.md", content: "不应写入" }],
    ["file_copy", { source: "article.md", destination: "copy.md" }],
    ["file_move", { source: "article.md", destination: "move.md" }],
    ["file_delete", { path: "article.md" }],
  ]) {
    const result = await f.exec(editor, name, {
      ...args,
      expectedHash: hash("无关替换"),
    });
    assert.match(
      result.error || "",
      /已变化/,
      `${name}: ${JSON.stringify(result)}`,
    );
    assert.equal(readFileSync(file, "utf8"), "无关替换");
  }
  assert.equal(existsSync(path.join(f.runtime.workspace, "copy.md")), false);
  assert.equal(existsSync(path.join(f.runtime.workspace, "move.md")), false);
  writeFileSync(file, "初稿 V1");
  const own = await f.exec(editor, "file_write", {
    path: "article.md",
    content: "确认版本",
    expectedHash: draft.sha256,
  });
  assert.ok(own.id, JSON.stringify(own));
  assert.equal(
    (
      await f.exec(editor, "file_copy", {
        source: "article.md",
        destination: "copy.md",
        expectedHash: own.sha256,
      })
    ).operation,
    "copy",
  );
  assert.equal(
    (
      await f.exec(editor, "file_move", {
        source: "article.md",
        destination: "move.md",
        expectedHash: own.sha256,
      })
    ).operation,
    "move",
  );
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, "move.md"), "utf8"),
    "确认版本",
  );
  assert.equal(
    (
      await f.exec(editor, "file_delete", {
        path: "move.md",
        expectedHash: own.sha256,
      })
    ).deleted,
    true,
  );
});

test("image generation references reject changed handed-off bytes before contacting the provider", async (t) => {
  const f = fixture(t),
    provider = await mediaApiFixture();
  t.after(() => provider.close());
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const connection = f.runtime.media.save({
    provider: "ark-image",
    name: "隔离图片 API",
    baseUrl: `${provider.base}/api/v3`,
    model: "fixture",
    apiKey: "relay-fixture-key",
    allBots: true,
    confirm: false,
  });
  const file = path.join(f.runtime.workspace, "reference.png");
  writeFileSync(file, provider.png);
  const artifact = f.store.put("artifacts", {
    id: "reference",
    taskId: f.root.id,
    botId: f.owner.id,
    path: "reference.png",
    name: "reference.png",
    workspace: f.runtime.workspace,
    sha256: hash(provider.png),
    size: provider.png.length,
  });
  const assignment = await f.delegate(artifact),
    editor = f.store.get("tasks", assignment.taskId);
  const ctx = {
    runtime: f.runtime,
    task: editor,
    bot: f.runtime.getBot(editor.botId),
    callId: `${editor.id}:media-ref`,
    signal: new AbortController().signal,
  };
  const args = {
    connectionId: connection.id,
    prompt: "使用参考图生成",
    referencePaths: ["reference.png"],
  };
  writeFileSync(file, Buffer.concat([provider.png, Buffer.from("changed")]));
  await assert.rejects(f.runtime.media.create(args, ctx), /交付成果文件已变化/);
  assert.equal(provider.requests.filter((r) => r.method === "POST").length, 0);
  writeFileSync(file, provider.png);
  const job = await f.runtime.media.create(args, ctx);
  assert.equal(job.status, "completed", JSON.stringify(job));
  const posts = provider.requests.filter((r) => r.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(
    hash(posts[0].body.image),
    hash(`data:image/png;base64,${provider.png.toString("base64")}`),
  );
});

test("large collected deliveries remain fully readable through scoped pagination after delegation and restart", async (t) => {
  const f = fixture(t);
  const assignment = await f.exec(f.root, "delegate_task", {
    botId: f.editor.id,
    task: "整理十四份交付",
  });
  const editor = f.store.get("tasks", assignment.taskId);
  for (let i = 0; i < 14; i++) {
    const artifact = await f.exec(editor, "file_write", {
      path: `delivery-${i}.md`,
      content: `交付 ${i}`,
      expectedHash: "",
    });
    assert.ok(artifact.id, JSON.stringify(artifact));
  }
  f.store.patch("tasks", editor.id, {
    status: "completed",
    result: "交付就绪",
  });
  await f.exec(f.root, "wait_for_tasks", { taskIds: [editor.id] });
  const spawned = await f.exec(f.root, "spawn_agent", {
    name: "核对所有交付",
    role: "核对",
    task: "逐一核对十四份文件",
  });
  const child = f.store.get("tasks", spawned.taskId);
  await f.restart();
  const context = f.runtime.executionContext(
    f.runtime.getBot(child.botId),
    child,
  );
  const state = JSON.parse(
    context.match(
      /当前执行环境与衔接记录（系统实际状态，不新增授权）：([^\n]+)/,
    )[1],
  );
  assert.equal(state.handoffInputs.length, 12);
  assert.equal(state.handoffInputCount, 14);
  assert.match(state.moreHandoffInputs, /list_handoff_inputs/);
  const first = await f.exec(child, "list_handoff_inputs", {});
  assert.equal(first.total, 14);
  assert.equal(first.inputs.length, 10);
  const rest = await f.exec(child, "list_handoff_inputs", {
    offset: first.nextOffset,
  });
  assert.equal(rest.nextOffset, null);
  assert.equal(
    new Set([...first.inputs, ...rest.inputs].map((a) => a.id)).size,
    14,
  );
  const unrelated = f.runtime.enqueue({
    botId: f.publisher.id,
    goal: "隔离任务",
  });
  assert.equal((await f.exec(unrelated, "list_handoff_inputs", {})).total, 0);
  writeFileSync(path.join(f.runtime.workspace, "delivery-0.md"), "换入内容");
  assert.match(
    (await f.exec(child, "file_read", { path: "delivery-0.md" })).error,
    /已变化/,
  );
  f.runtime.saveBot({ id: f.owner.id, permissions: { files: false } });
  assert.ok((await f.exec(child, "list_handoff_inputs", {})).error);
});

test("failed partial edits are not accepted as deliveries and a retried assistant can return a verified replacement", async (t) => {
  const f = fixture(t),
    draft = await f.draft(),
    assignment = await f.delegate(draft);
  const editor = f.store.get("tasks", assignment.taskId);
  const spawned = await f.exec(editor, "spawn_agent", {
    name: "润色助手",
    role: "润色",
    task: "修改 article.md 后核对",
  });
  const assistant = f.store.get("tasks", spawned.taskId);
  const partial = await f.exec(assistant, "file_write", {
    path: "article.md",
    content: "未验证的中间版本",
    expectedHash: draft.sha256,
  });
  f.store.patch("tasks", assistant.id, {
    status: "failed",
    error: "验证阶段失败",
  });
  const failed = await f.exec(editor, "wait_for_tasks", {
    taskIds: [assistant.id],
  });
  assert.equal(failed[0].status, "failed");
  assert.match(failed[0].error, /验证阶段失败/);
  assert.match(
    (await f.exec(editor, "file_read", { path: "article.md" })).error,
    /已变化/,
  );
  await f.restart();
  f.runtime.control(assistant.id, "retry");
  assert.equal(f.store.get("tasks", assistant.id).agentResultCollected, false);
  const replacement = await f.exec(assistant, "file_write", {
    path: "article.md",
    content: "重试后已核验",
    expectedHash: partial.sha256,
  });
  assert.ok(replacement.id, JSON.stringify(replacement));
  f.store.patch("tasks", assistant.id, {
    status: "completed",
    result: "重试核对通过",
  });
  const collected = await f.exec(editor, "wait_for_tasks", {
    taskIds: [assistant.id],
  });
  assert.equal(collected[0].status, "completed");
  assert.equal(
    (await f.exec(editor, "file_read", { path: "article.md" })).content,
    "重试后已核验",
  );
  const next = await f.exec(editor, "delegate_task", {
    botId: f.publisher.id,
    task: "使用重试核验后的最终稿",
    artifactIds: [replacement.id],
  });
  assert.equal(next.artifacts[0].sha256, hash("重试后已核验"));
});
