import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";

function fixture(t) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(
    path.resolve("test-output/collaboration-display-"),
  );
  const store = new Store(directory);
  const runtime = new Runtime(store, new Vault(directory), {
    workspace: path.join(directory, "workspace"),
    autostart: false,
  });
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  const owner = runtime.saveBot({ id: store.all("bots")[0].id, name: "统筹" });
  const worker = runtime.saveBot({ name: "发布助手" });
  const group = runtime.saveGroup({
    name: "内容组",
    members: [owner.id],
    leaderId: owner.id,
  });
  const parent = runtime.enqueue({
    botId: owner.id,
    conversationId: `group:${group.id}`,
    goal: "交给发布助手",
  });
  return { store, runtime, parent, owner, worker, group };
}

test("cross-conversation assignments and receipts show direction in both chats exactly once", async (t) => {
  const f = fixture(t);
  const other = f.runtime.saveBot({ name: "无关助手" });
  f.store.message(`bot:${f.worker.id}`, "user", "PRIVATE unrelated history");
  const child = f.runtime.enqueue({
    botId: f.worker.id,
    conversationId: `bot:${f.worker.id}`,
    parentId: f.parent.id,
    source: "delegation",
    goal: "发布指定文章",
    dedupeKey: "display-once",
  });
  const assigned = f.store
    .messages(f.parent.conversationId)
    .filter((m) => m.handoff?.stage === "assigned");
  assert.equal(assigned.length, 1);
  assert.equal(assigned[0].handoff.from.id, f.owner.id);
  assert.equal(assigned[0].handoff.to.id, f.worker.id);
  assert.ok(
    !JSON.stringify(f.store.messages(f.parent.conversationId)).includes(
      "PRIVATE unrelated history",
    ),
  );
  f.runtime.complete = async () => ({
    role: "assistant",
    content: "发布完成，已经核对链接",
  });
  await f.runtime.run(child.id, new AbortController().signal);
  const completed = f.store.get("tasks", child.id);
  f.runtime.agents.collect(completed, f.parent.id);
  f.runtime.agents.collect(completed, f.parent.id);
  for (const conversation of [f.parent.conversationId, child.conversationId]) {
    const replies = f.store
      .messages(conversation)
      .filter((m) => m.taskId === child.id && m.role === "assistant");
    assert.equal(replies.length, 1);
    assert.equal(replies[0].botId, f.worker.id);
    assert.equal(replies[0].actor.name, f.worker.name);
    assert.match(replies[0].content, /发布完成/);
    const receipts = f.store
      .messages(conversation)
      .filter((m) => m.handoff?.stage === "collected");
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].handoff.from.id, f.worker.id);
    assert.equal(receipts[0].handoff.to.id, f.owner.id);
    assert.equal(receipts[0].handoff.status, "completed");
  }
  assert.equal(f.store.messages(`bot:${other.id}`).length, 0);
  assert.ok(
    f.store
      .conversationPreviews([child.conversationId])
      [child.conversationId]?.text.includes("发布完成"),
  );
});

test("working activity reflects real tool events and failure and cancellation are visible in the originating chat", async (t) => {
  const f = fixture(t);
  const child = f.runtime.enqueue({
    botId: f.worker.id,
    conversationId: `bot:${f.worker.id}`,
    parentId: f.parent.id,
    source: "delegation",
    goal: "查询后发布",
  });
  f.runtime.record("model_start", child.id, { model: "fixture" });
  assert.equal(f.store.get("tasks", child.id).activity.phase, "model");
  f.runtime.record("tool_start", child.id, {
    name: "web_search",
    args: { query: "PRIVATE arguments" },
  });
  assert.equal(f.store.get("tasks", child.id).activity.tool, "web_search");
  assert.ok(
    !JSON.stringify(f.store.get("tasks", child.id).activity).includes(
      "PRIVATE arguments",
    ),
  );
  f.runtime.complete = async () => {
    throw new Error("搜索服务不可用");
  };
  await f.runtime.run(child.id, new AbortController().signal);
  const notice = f.store
    .messages(f.parent.conversationId)
    .find((m) => m.role === "task_status" && m.taskId === child.id);
  assert.equal(notice.taskStatus, "failed");
  assert.match(notice.content, /搜索服务不可用/);
  f.runtime.control(f.parent.id, "cancel");
  assert.ok(
    f.store
      .messages(f.parent.conversationId)
      .some((m) => m.role === "task_status" && m.taskStatus === "cancelled"),
  );
});
