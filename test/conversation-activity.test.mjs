import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store.mjs";
import { serve } from "../server/http.mjs";
import { controlFixture } from "./control-fixture.mjs";
import {
  taskIsWorking,
  botIsWorking,
  hasUnreadCompletion,
} from "../shared/conversation-activity.mjs";

test("working avatars reflect active execution, not queued, paused or unrelated work", () => {
  for (const status of [
    "queued",
    "paused",
    "waiting_children",
    "waiting_lock",
    "waiting_approval",
    "waiting_user",
    "needs_attention",
    "failed",
    "cancelled",
    "completed",
  ])
    assert.equal(taskIsWorking({ status }), false, status);
  assert.equal(taskIsWorking({ status: "running" }), true);
  assert.equal(taskIsWorking({ status: "waiting_media" }), true);
  const tasks = [
    { botId: "a", status: "completed" },
    { botId: "a", status: "running" },
  ];
  assert.equal(botIsWorking(tasks, "a"), true);
  assert.equal(botIsWorking(tasks, "b"), false);
  assert.equal(hasUnreadCompletion({ seq: 20, readSeq: 19 }), true);
  assert.equal(hasUnreadCompletion({ seq: 20, readSeq: 20 }), false);
});

test("completion notifications exclude progress and failed tasks, isolate chats, persist and reject future acknowledgements", async (t) => {
  const f = controlFixture(t),
    conversation = `bot:${f.bot.id}`,
    group = f.runtime.saveGroup({
      name: "完成提醒测试",
      members: [f.bot.id],
      leaderId: f.bot.id,
    }),
    groupConversation = `group:${group.id}`;
  const root = f.root();
  f.runtime.taskReply(root, "正在工作", { interim: true });
  f.store.patch("tasks", root.id, { status: "running" });
  assert.equal(
    f.store.conversationCompletions([conversation])[conversation].seq,
    0,
  );
  f.runtime.taskReply(root, "完成的正文", { interim: false });
  f.store.patch("tasks", root.id, { status: "completed" });
  f.store.message(groupConversation, "assistant", "群内完成的正文", {
    taskId: root.id,
    botId: f.bot.id,
  });
  const first = f.store.conversationCompletions([
    conversation,
    groupConversation,
  ]);
  assert.ok(hasUnreadCompletion(first[conversation]));
  assert.ok(hasUnreadCompletion(first[groupConversation]));
  f.store.markConversationRead(conversation, first[conversation].seq);
  assert.equal(
    hasUnreadCompletion(
      f.store.conversationCompletions([conversation])[conversation],
    ),
    false,
  );
  assert.equal(
    hasUnreadCompletion(
      f.store.conversationCompletions([groupConversation])[groupConversation],
    ),
    true,
  );
  const failed = f.root();
  f.runtime.taskReply(failed, "并未完成", { interim: false });
  f.store.patch("tasks", failed.id, { status: "failed" });
  f.store.message(conversation, "task_progress", "正在执行", {
    taskId: root.id,
  });
  assert.equal(
    f.store.conversationCompletions([conversation])[conversation].seq,
    first[conversation].seq,
  );
  // Even when the recent task window moves, the original unread completion remains.
  for (let n = 0; n < 260; n++)
    f.store.put("tasks", { id: `other-${n}`, status: "completed" });
  const reopened = new Store(f.store.directory);
  try {
    assert.equal(
      hasUnreadCompletion(
        reopened.conversationCompletions([conversation])[conversation],
      ),
      false,
    );
    assert.equal(
      hasUnreadCompletion(
        reopened.conversationCompletions([groupConversation])[
          groupConversation
        ],
      ),
      true,
    );
  } finally {
    reopened.close();
  }
  assert.throws(
    () =>
      f.store.markConversationRead(conversation, first[groupConversation].seq),
    /不属于/,
  );
  assert.throws(
    () => f.store.markConversationRead(conversation, Number.MAX_SAFE_INTEGER),
    /不属于/,
  );
  assert.throws(() => f.store.markConversationRead(conversation, -1), /无效/);
  const newer = f.root();
  f.runtime.taskReply(newer, "又完成了一项", { interim: false });
  f.store.patch("tasks", newer.id, { status: "completed" });
  f.store.markConversationRead(conversation, first[conversation].seq);
  assert.ok(
    hasUnreadCompletion(
      f.store.conversationCompletions([conversation])[conversation],
    ),
  );
  const app = await serve(f.runtime, { port: 0 });
  t.after(() => app.close());
  const read = (body, authenticated = true) =>
    fetch(`${app.url}/api/conversations/read`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(authenticated ? { Authorization: `Bearer ${app.token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  assert.equal(
    (await read({ conversation, throughSeq: first[conversation].seq }, false))
      .status,
    401,
  );
  assert.equal(
    (await read({ conversation: "bot:missing", throughSeq: 1 })).status,
    404,
  );
  assert.equal(
    (await read({ conversation, throughSeq: first[groupConversation].seq }))
      .status,
    400,
  );
  const latest = f.store.conversationCompletions([conversation])[conversation];
  assert.equal(
    (await read({ conversation, throughSeq: latest.seq })).status,
    200,
  );
  assert.equal(
    hasUnreadCompletion(
      f.store.conversationCompletions([conversation])[conversation],
    ),
    false,
  );
});

test("delegated handoff completion is visible only in its real conversation destinations", (t) => {
  const f = controlFixture(t),
    root = f.root();
  const worker = f.runtime.saveBot({ name: "写作同事" });
  const child = f.runtime.enqueue({
    botId: worker.id,
    parentId: root.id,
    goal: "交付正文",
    source: "delegation",
    conversationId: `bot:${worker.id}`,
    originConversationId: root.conversationId,
  });
  f.store.message(child.conversationId, "assistant", "上一项任务的旧结果", {
    botId: worker.id,
  });
  f.store.patch("tasks", child.id, { status: "completed" });
  f.runtime.notifyHandoff(f.store.get("tasks", child.id), "completed");
  const state = f.store.conversationCompletions([
    root.conversationId,
    child.conversationId,
    "group:other",
  ]);
  assert.ok(hasUnreadCompletion(state[root.conversationId]));
  assert.ok(hasUnreadCompletion(state[child.conversationId]));
  assert.equal(hasUnreadCompletion(state["group:other"]), false);
  const previews = f.store.conversationPreviews([
    root.conversationId,
    child.conversationId,
    "group:other",
  ]);
  assert.match(previews[root.conversationId].text, /已完成/);
  assert.match(previews[child.conversationId].text, /已完成/);
  assert.equal(
    previews[child.conversationId].seq,
    state[child.conversationId].seq,
  );
  assert.equal(previews["group:other"], undefined);
  f.runtime.notifyHandoff(f.store.get("tasks", child.id), "collected");
  assert.match(
    f.store.conversationPreviews([child.conversationId])[child.conversationId]
      .text,
    /已收取/,
  );
});
