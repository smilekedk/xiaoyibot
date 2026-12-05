import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { controlFixture } from "./control-fixture.mjs";

test("public research fixtures bind each original sample page to its offline read receipt", () => {
  for (const file of ["research-r34.json", "research-r35.json"]) {
    const replay = JSON.parse(
      fs.readFileSync(new URL(`fixtures/${file}`, import.meta.url)),
    );
    const reads = new Map(
      replay.calls
        .filter((call) => call.name === "web_read")
        .map((call) => [call.result.fullTextRef, call]),
    );
    const examples = replay.contexts.filter(({ message }) => {
      const host = new URL(message.source.url).hostname;
      return !["zh.wikipedia.org", "zh.wikisource.org"].includes(host);
    });
    assert.ok(examples.length > 0);
    for (const { ref, message } of examples) {
      const { source, content } = message;
      assert.ok(new URL(source.url).hostname.endsWith(".test"), source.url);
      const read = reads.get(ref);
      assert.ok(read, ref);
      const digest = createHash("sha256").update(content).digest("hex");
      assert.equal(read.args.url, source.url);
      assert.equal(read.result.url, source.url);
      assert.equal(read.result.status, source.status);
      assert.equal(read.result.contentHash, digest);
      assert.equal(source.contentHash, digest);
      if (read.result.totalCharacters !== undefined)
        assert.equal(read.result.totalCharacters, content.length);
    }
  }
});

test("r35 offline replay repairs 19 then 1 errors after restart and delivers the same current hash to the writer", async (t) => {
  const captured = JSON.parse(
    fs.readFileSync(new URL("fixtures/research-r35.json", import.meta.url)),
  );
  let modelCalls = 0;
  const f = controlFixture(t, {
    complete: async () => {
      modelCalls++;
      throw Error("No model in offline replay");
    },
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: captured.root.goal,
    siteOrigin: captured.origin,
  });
  f.store.patch("tasks", root.id, {
    publicationPlan: {
      ...captured.siteSchema,
      rootId: root.id,
      siteOrigin: captured.origin,
    },
  });
  const spawned = await f.exec(root, "spawn_agent", {
    name: "r35 replay",
    role: "研究",
    task: "恢复既有研究归档，用 research_checkpoint 保存并交付。",
    deliveryContract: {
      work: { kind: "research", media: "none" },
      outputs: [{ path: "research/r35.json" }],
    },
  });
  assert.ok(spawned.taskId, JSON.stringify(spawned));
  const task = f.store.patch("tasks", spawned.taskId, {
    goal: captured.research.goal,
  });
  const refs = new Map();
  for (const c of captured.contexts)
    refs.set(c.ref, `context:${f.store.appendContext(task.id, c.message)}`);
  const remap = (value) => {
    if (Array.isArray(value)) return value.map(remap);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, remap(v)]),
      );
    if (typeof value !== "string") return value;
    if (/^context:\d+$/.test(value)) {
      if (!refs.has(value))
        refs.set(
          value,
          `context:${f.store.appendContext(task.id, { role: "assistant", content: "Non-body archived receipt; cannot establish source evidence." })}`,
        );
      return refs.get(value);
    }
    for (const [old, next] of [
      [captured.root.id, root.id],
      [captured.research.id, task.id],
    ]) {
      if (value === old) return next;
      if (value === `task:${old}`) return `task:${next}`;
      if (value.startsWith(old + ":")) return next + value.slice(old.length);
    }
    return value;
  };
  for (const inventory of captured.inventories)
    f.store.put("siteInventories", {
      ...remap(inventory),
      workspace: task.workspace || f.runtime.workspace,
    });
  for (const call of captured.calls) {
    const mapped = remap(call);
    f.store.saveCall({ ...mapped, result: JSON.stringify(mapped.result) });
  }
  let revision = "",
    last;
  for (const [index, checkpoint] of captured.checkpoints.entries()) {
    const args = { ...remap(checkpoint.args), expectedRevision: revision };
    last = await f.exec(
      task,
      "research_checkpoint",
      args,
      `r35-checkpoint-${index}`,
    );
    assert.equal(last.state, checkpoint.expected.state, JSON.stringify(last));
    assert.equal(
      last.validationErrors?.length || 0,
      checkpoint.expected.errors,
      JSON.stringify(last),
    );
    if (checkpoint.expected.adoptedFacts !== undefined)
      assert.equal(last.adoptedFacts, checkpoint.expected.adoptedFacts);
    revision = last.revision;
    f.runtime.contexts.append(task.id, [
      {
        role: "assistant",
        tool_calls: [
          {
            id: `r35-checkpoint-${index}`,
            type: "function",
            function: {
              name: "research_checkpoint",
              arguments: JSON.stringify(args),
            },
          },
        ],
      },
      {
        role: "tool",
        _toolName: "research_checkpoint",
        tool_call_id: `r35-checkpoint-${index}`,
        content: JSON.stringify(last),
      },
    ]);
    if (index === 0) {
      assert.equal(f.runtime.workArtifacts(task).length, 0);
      const view = f.runtime.research.view(f.store.get("tasks", task.id));
      assert.equal(view.progress.nextAction, "repair_pending_items");
      assert.equal(view.progress.savedFacts, 13);
      assert.ok(
        view.availableReferences.pages.some((p) => p.state === "pending"),
      );
      await f.restart();
      assert.equal(
        f.runtime.research.current(f.store.get("tasks", task.id)).revision,
        revision,
      );
    }
  }
  // Run the executor's completion path, never mark the task completed by hand.
  await f.runtime.run(task.id, new AbortController().signal);
  const done = f.store.get("tasks", task.id);
  assert.equal(done.status, "completed");
  const artifact = f.runtime
    .workArtifacts(done)
    .find((a) => a.id === last.research.artifactId);
  assert.ok(artifact);
  const waiting = await f.exec(root, "wait_for_tasks", { taskIds: [task.id] });
  assert.ok(!waiting.error, JSON.stringify(waiting));
  const writer = await f.exec(root, "spawn_agent", {
    name: "Writer",
    role: "作者",
    task: "按当前研究文件写作。",
    artifactIds: [artifact.id],
    deliveryContract: {
      work: { kind: "writing", media: "none" },
      outputs: [
        { path: "manuscript.json", language: "en", bodyPointer: "/en/body" },
      ],
    },
  });
  assert.ok(writer.taskId, JSON.stringify(writer));
  const input = f.runtime
    .handoffInputs(f.store.get("tasks", writer.taskId))
    .find((a) => a.id === artifact.id);
  assert.equal(input.sha256, artifact.sha256);
  assert.equal(input.researchBundle.revision, revision);
  assert.equal(modelCalls, 0);
  assert.equal(
    f.store.calls(task.id).filter((c) => c.name === "web_read").length,
    captured.calls.filter((c) => c.name === "web_read").length,
  );
  assert.equal(f.store.all("approvals").length, 0);
});
