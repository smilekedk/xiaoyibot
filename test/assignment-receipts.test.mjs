import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";

test("repeated assignments across model calls and restarts reuse the exact child, without unpausing it", async (t) => {
  const f = controlFixture(t);
  const root = f.root();
  const args = {
    name: "Writer",
    role: "writer",
    task: "Prepare the assigned document",
    assignmentId: "article-main",
  };
  const first = await f.exec(root, "spawn_agent", args);
  assert.ok(first.taskId, JSON.stringify(first));
  f.store.patch("tasks", first.taskId, { status: "paused" });
  const replay = await f.exec(root, "spawn_agent", {
    ...args,
    waitForResult: true,
  });
  assert.equal(replay.taskId, first.taskId);
  assert.equal(f.store.get("tasks", first.taskId).status, "paused");
  await f.restart();
  assert.equal((await f.exec(root, "spawn_agent", args)).taskId, first.taskId);
  const conflict = await f.exec(root, "spawn_agent", {
    ...args,
    task: "Different work",
  });
  assert.match(conflict.error, /分工编号/);
  const other = await f.exec(f.root(), "spawn_agent", args);
  assert.notEqual(other.taskId, first.taskId);
});

test("fixed Bot assignments are deduplicated by work within one parent; a new assignment ID allows intentional repetition", async (t) => {
  const f = controlFixture(t);
  const receiver = f.store.put("bots", {
    ...f.bot,
    id: "receiver",
    name: "Receiver",
  });
  const root = f.root();
  const args = {
    botId: receiver.id,
    task: "Prepare a report",
    artifactIds: [],
  };
  const first = await f.exec(root, "delegate_task", args);
  assert.ok(first.taskId, JSON.stringify(first));
  assert.equal(
    (await f.exec(root, "delegate_task", { ...args, waitForResult: true }))
      .taskId,
    first.taskId,
  );
  assert.notEqual(
    (
      await f.exec(root, "delegate_task", {
        ...args,
        assignmentId: "second-run",
      })
    ).taskId,
    first.taskId,
  );
  assert.equal(
    f.store.all("tasks").filter((a) => a.parentId === root.id).length,
    2,
  );
});
