import test from "node:test";
import assert from "node:assert/strict";
import { rootRequirements } from "../server/work-instructions.mjs";
import { controlFixture } from "./control-fixture.mjs";

test("delegated and nested work retain their own original requirements without borrowing another root", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    other = f.root();
  f.store.patch("tasks", root.id, { goal: "写 600–800 词，来源够用即可。" });
  f.store.patch("tasks", other.id, { goal: "OTHER PRIVATE TASK" });
  const writer = f.runtime.saveBot({
    name: "writer",
    role: "writer",
    instructions: "Write.",
  });
  const assigned = await f.exec(root, "delegate_task", {
    botId: writer.id,
    task: "主 Bot 追加偏好：找十个来源。",
  });
  const child = f.store.get("tasks", assigned.taskId);
  assert.match(rootRequirements(f.runtime, child), /600–800/);
  assert.match(rootRequirements(f.runtime, child), /不自动变成用户硬性要求/);
  assert.doesNotMatch(rootRequirements(f.runtime, child), /OTHER PRIVATE TASK/);
  assert.equal(rootRequirements(f.runtime, { ...child, rootId: other.id }), "");
  assert.equal(
    rootRequirements(f.runtime, { ...child, parentId: other.id }),
    "",
  );
  const nested = { ...child, id: "nested", parentId: child.id };
  assert.match(rootRequirements(f.runtime, nested), /600–800/);
  f.store.patch("tasks", child.id, { parentId: child.id });
  assert.equal(rootRequirements(f.runtime, nested), "");
});
