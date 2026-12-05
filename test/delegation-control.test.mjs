import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { controlFixture } from "./control-fixture.mjs";

test("main Bot manages its assigned branch without cancelling the worker's unrelated jobs", async (t) => {
  const f = controlFixture(t);
  const worker = f.runtime.saveBot({ name: "生图成员" });
  const outside = f.runtime.saveBot({ name: "群外发布成员" });
  const group = f.runtime.saveGroup({
    name: "内容团队",
    members: [f.bot.id, worker.id],
    leaderId: f.bot.id,
  });
  const otherGroup = f.runtime.saveGroup({
    name: "另一个项目",
    members: [worker.id],
    leaderId: worker.id,
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    conversationId: `group:${group.id}`,
    goal: "分派和管理内容工作",
  });
  const receipt = await f.exec(root, "delegate_task", {
    botId: worker.id,
    task: "生成配图",
  });
  const branch = f.store.get("tasks", receipt.taskId);
  assert.equal(branch.conversationId, root.conversationId);
  const siblingReceipt = await f.exec(root, "delegate_task", {
    botId: outside.id,
    task: "准备发布稿",
  });
  const sibling = f.store.get("tasks", siblingReceipt.taskId);
  assert.equal(sibling.conversationId, `bot:${outside.id}`);
  const agent = await f.exec(branch, "spawn_agent", {
    name: "临时检查员",
    role: "检查",
    task: "检查配图",
  });
  assert.ok(agent.taskId, JSON.stringify(agent));
  const independent = f.runtime.enqueue({
    botId: worker.id,
    conversationId: `group:${otherGroup.id}`,
    goal: "其他群的独立工作",
  });
  const partial = await f.exec(branch, "file_write", {
    path: "partial.txt",
    content: "已完成的草稿保留",
    expectedHash: "",
  });
  assert.ok(partial.id);
  f.store.put("mediaJobs", {
    id: "pending-delegated-media",
    taskId: branch.id,
    botId: worker.id,
    status: "queued",
  });
  f.store.put("approvals", {
    id: "pending-delegated-approval",
    taskId: branch.id,
    botId: worker.id,
    status: "pending",
  });

  const listed = await f.exec(root, "list_delegated_tasks", { limit: 2 });
  assert.equal(listed.total, 3);
  assert.equal(listed.tasks.length, 2);
  const tail = await f.exec(root, "list_delegated_tasks", {
    offset: listed.nextOffset,
  });
  assert.equal(tail.tasks[0].taskId, agent.taskId);
  assert.equal(
    (await f.exec(root, "list_delegated_tasks", { botId: worker.id })).tasks[0]
      .taskId,
    branch.id,
  );
  for (const [caller, target] of [
    [root, independent],
    [branch, root],
    [branch, sibling],
  ]) {
    assert.match(
      (
        await f.exec(caller, "control_delegated_task", {
          taskId: target.id,
          action: "cancel",
        })
      ).error,
      /自己委派/,
    );
  }
  assert.equal((await f.exec(branch, "list_delegated_tasks", {})).total, 1);

  await f.exec(root, "control_delegated_task", {
    taskId: branch.id,
    action: "pause",
  });
  assert.equal(f.store.get("tasks", agent.taskId).status, "paused");
  await f.exec(root, "control_delegated_task", {
    taskId: branch.id,
    action: "resume",
  });
  assert.equal(f.store.get("tasks", agent.taskId).status, "queued");
  const cancelled = await f.exec(root, "control_delegated_task", {
    taskId: branch.id,
    action: "cancel",
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cancellationAcknowledged, true);
  assert.equal(
    f.runtime.agents
      .pendingResults(root.id)
      .some((task) => task.id === branch.id),
    false,
  );
  assert.equal(
    f.store.get("tasks", agent.taskId).agentResultCollected || false,
    false,
  );
  assert.equal(cancelled.affectedTasks.length, 2);
  assert.equal(cancelled.retainedArtifactCount, 1);
  assert.match(cancelled.note, /不会撤回/);
  assert.equal(f.store.get("tasks", agent.taskId).status, "cancelled");
  assert.equal(
    f.store.get("mediaJobs", "pending-delegated-media").status,
    "stopped",
  );
  assert.equal(
    f.store.get("approvals", "pending-delegated-approval").status,
    "cancelled",
  );
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, "partial.txt"), "utf8"),
    "已完成的草稿保留",
  );
  for (const task of [root, sibling, independent])
    assert.equal(f.store.get("tasks", task.id).status, "queued");
  assert.equal(
    (
      await f.exec(root, "control_delegated_task", {
        taskId: branch.id,
        action: "cancel",
      })
    ).status,
    "cancelled",
  );
  assert.ok(
    f.store
      .messages(root.conversationId)
      .some((m) => m.taskId === branch.id && m.taskStatus === "cancelled"),
  );
  await f.restart();
  assert.equal(f.store.get("tasks", branch.id).status, "cancelled");
  assert.equal(
    (await f.exec(root, "list_delegated_tasks", { botId: worker.id })).tasks[0]
      .status,
    "cancelled",
  );
});

test(
  "model-driven assignment and cancellation aborts a live worker without accepting its late reply",
  { timeout: 20000 },
  async (t) => {
    const f = controlFixture(t);
    const worker = f.runtime.saveBot({ name: "正在生成的成员" });
    let started,
      step = 0,
      workerAborted = false;
    const working = new Promise((resolve) => {
      started = resolve;
    });
    const call = (name, args) => ({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: `control-${step}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    });
    f.runtime.complete = async (bot, _messages, tools, _key, signal) => {
      if (bot.id === worker.id) {
        started();
        await new Promise((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              workerAborted = true;
              resolve();
            },
            { once: true },
          ),
        );
        return {
          role: "assistant",
          content: "LATE_WORKER_REPLY_MUST_NOT_APPEAR",
        };
      }
      assert.ok(
        tools.some((tool) => tool.function.name === "control_delegated_task"),
      );
      if (step++ === 0)
        return call("delegate_task", {
          botId: worker.id,
          task: "生成配图供审核",
        });
      await working;
      if (step === 2) return call("list_delegated_tasks", { botId: worker.id });
      const child = f.store
        .all("tasks")
        .find((task) => task.botId === worker.id);
      if (step === 3)
        return call("control_delegated_task", {
          taskId: child.id,
          action: "cancel",
        });
      return {
        role: "assistant",
        content: "已取消成员的配图任务，保留已完成成果。",
      };
    };
    const root = f.root();
    const timer = setInterval(() => f.runtime.tick(), 10);
    t.after(() => clearInterval(timer));
    f.runtime.tick();
    const deadline = Date.now() + 15000;
    while (
      f.store.get("tasks", root.id).status !== "completed" ||
      f.runtime.active.size
    ) {
      assert.ok(
        Date.now() < deadline,
        JSON.stringify(
          f.store.all("tasks").map(({ status, error }) => ({ status, error })),
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(workerAborted, true);
    const child = f.store.all("tasks").find((task) => task.botId === worker.id);
    assert.equal(child.status, "cancelled");
    assert.match(f.store.get("tasks", root.id).result, /已取消/);
    for (const conversation of [root.conversationId, child.conversationId])
      assert.ok(
        !f.store
          .messages(conversation)
          .some((m) => m.content.includes("LATE_WORKER_REPLY")),
      );
  },
);
