import test from "node:test";
import assert from "node:assert/strict";
import {
  compileWorkContract,
  assignmentDeliveryProtocols,
  workInstructions,
} from "../server/work-contract.mjs";
import { controlFixture } from "./control-fixture.mjs";
import { researchCheckpointSchema } from "../server/research-work.mjs";

test("coordinator and worker compile the same versioned research delivery interface and authority sources", () => {
  const parent = {
    id: "root",
    rootId: "root",
    researchProtocol: 1,
    executionVersion: 2,
    knowledgeContext: { siteOrigin: "https://site.test" },
  };
  const args = {
    taskId: "research",
    botId: "r",
    parent,
    delivery: {
      work: { kind: "research" },
      outputs: [{ path: "research.json" }],
    },
  };
  const contract = compileWorkContract(args);
  assert.deepEqual(
    contract.delivery,
    assignmentDeliveryProtocols(parent).research,
  );
  assert.equal(contract.delivery.finishTool, "research_checkpoint");
  assert.equal(contract.delivery.outputOwner, "executor");
  assert.deepEqual(
    contract.delivery.fields,
    Object.keys(researchCheckpointSchema.properties).filter(
      (k) => !["expectedRevision", "finishTask"].includes(k),
    ),
  );
  assert.equal(
    contract.requirementSources.assignment.authority,
    "agent-delegation",
  );
  assert.equal(contract.requirementSources.user.ref, "task:root");
  assert.ok(!workInstructions(contract).includes("submit_work("));
  assert.throws(
    () =>
      compileWorkContract({
        ...args,
        requestedGoal: "写 JSON。完成后 submit_work 交付文件。",
      }),
    /接口冲突/,
  );
  assert.doesNotThrow(() =>
    compileWorkContract({
      ...args,
      requestedGoal: "不要用 submit_work，用 research_checkpoint。",
    }),
  );
  assert.equal(
    compileWorkContract({
      ...args,
      parent: { ...parent, researchProtocol: undefined },
      requestedGoal: "完成后 submit_work",
    }).delivery.finishTool,
    "submit_work",
  );
});

test("a conflicting research assignment creates no child, then a corrected interface is returned in the real handoff receipt", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const count = f.store.all("tasks").length;
  const args = {
    name: "Research",
    role: "研究",
    task: "研究来源，完成后 submit_work 交回。",
    deliveryContract: {
      work: { kind: "research" },
      outputs: [{ path: "research.json" }],
    },
  };
  const blocked = await f.exec(root, "spawn_agent", args);
  assert.match(blocked.error, /接口冲突/);
  assert.equal(f.store.all("tasks").length, count);
  const created = await f.exec(root, "spawn_agent", {
    ...args,
    task: "研究来源，用 research_checkpoint 增量保存并交接。",
  });
  assert.ok(created.taskId, JSON.stringify(created));
  assert.equal(created.workContract.delivery.finishTool, "research_checkpoint");
  const loaded = await f.exec(
    f.store.get("tasks", created.taskId),
    "enable_task_tools",
    { names: ["file_write", "submit_work"] },
  );
  assert.deepEqual(loaded.enabled, []);
  assert.equal(loaded.nextTool, "research_checkpoint");
  const references = f.runtime.research.view(
    f.store.get("tasks", created.taskId),
  );
  assert.equal(references.progress.savedFacts, 0);
  assert.equal(references.progress.nextTool, "research_checkpoint");
});

test("source versions follow archive order across reordered call records, including reversion to earlier bytes", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const created = await f.exec(root, "spawn_agent", {
    name: "Source ledger",
    role: "研究",
    task: "核实来源。",
    deliveryContract: {
      work: { kind: "research" },
      outputs: [{ path: "research.json" }],
    },
  });
  const task = f.store.get("tasks", created.taskId),
    url = "https://source.test/record";
  const refs = ["original bytes", "changed bytes", "original bytes"].map(
    (content) =>
      `context:${f.store.appendContext(task.id, { role: "tool", content, source: { tool: "web_read", url, status: 200, extraction: "article" } })}`,
  );
  for (const index of [2, 0, 1])
    f.store.saveCall({
      id: `${task.id}:source-${index}`,
      taskId: task.id,
      name: "web_read",
      args: { url },
      status: "done",
      result: JSON.stringify({ url, status: 200, fullTextRef: refs[index] }),
    });
  const ledger = f.runtime.research.availableReferences(task, {
    facts: [{ id: "kept", evidence: [{ ref: refs[0] }] }],
    pending: { facts: [{ id: "repair", evidence: [{ ref: refs[1] }] }] },
  });
  assert.deepEqual(
    ledger.pages.map((p) => p.ref),
    refs,
  );
  assert.equal(ledger.pages[0].state, "adopted");
  assert.equal(ledger.pages[0].newerVersionRef, undefined);
  assert.equal(ledger.pages[1].state, "pending");
  assert.equal(ledger.pages[1].newerVersionRef, refs[2]);
  assert.equal(ledger.pages[2].state, "unadopted");
});
