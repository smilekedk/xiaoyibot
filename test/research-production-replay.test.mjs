import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { controlFixture } from "./control-fixture.mjs";

test("r34 public replay persists 14 checked facts, repairs four explicit gaps after restart, and hands off the exact current bundle", async (t) => {
  const captured = JSON.parse(
    fs.readFileSync(new URL("fixtures/research-r34.json", import.meta.url)),
  );
  let modelCalls = 0;
  const f = controlFixture(t, {
    complete: async () => {
      modelCalls++;
      throw Error("No model is allowed during archived replay");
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
    name: "Archived research replay",
    role: "研究",
    // Recreate an already-existing 0.1.95 task. New assignments now reject
    // its obsolete submit_work instruction; provenance still uses the original.
    task: "Replay the existing archived research task through research_checkpoint.",
    deliveryContract: {
      work: { kind: "research", media: "none" },
      outputs: [{ path: "research/r34.json" }],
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
          `context:${f.store.appendContext(task.id, { role: "assistant", content: "Archived sitemap/receipt reference; not a factual source body." })}`,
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
  for (const inv of captured.inventories)
    f.store.put("siteInventories", {
      ...remap(inv),
      workspace: task.workspace || f.runtime.workspace,
    });
  for (const call of captured.calls) {
    const mapped = remap(call);
    f.store.saveCall({ ...mapped, result: JSON.stringify(mapped.result) });
  }
  const args = remap(captured.checkpoint);
  const beforeReads = f.store
    .calls(task.id)
    .filter((c) => c.name === "web_read").length;
  const first = await f.exec(
    task,
    "research_checkpoint",
    args,
    "captured-checkpoint",
  );
  assert.equal(first.saved, true, JSON.stringify(first));
  assert.equal(first.completionAllowed, false);
  assert.equal(first.adoptedFacts, 14);
  assert.equal(
    first.validationErrors.length,
    4,
    JSON.stringify(first.validationErrors),
  );
  let state = f.runtime.research.current(f.store.get("tasks", task.id));
  assert.equal(state.pending.facts.length, 3);
  assert.equal(state.pending.requirements.length, 0);
  assert.ok(state.pending.coverage);
  assert.equal(state.requirements.length, 5);
  assert.ok(
    state.requirements.every(
      (r) => r.origin === "agent-delegation" && !r.blocking,
    ),
  );
  assert.equal(f.runtime.workArtifacts(task).length, 0);
  assert.ok(
    state.facts
      .find((f) => f.id === "f-south-profit")
      .evidence[0].quote.includes("熙寧五年 ，"),
  );
  assert.equal(
    state.facts.find((f) => f.id === "f-zhufan-xu").evidence[0].match,
    "layout-whitespace",
  );
  await f.restart();
  state = f.runtime.research.current(f.store.get("tasks", task.id));
  assert.equal(state.revision, first.revision);
  // Explicit offline corrections prove the executor can continue without
  // fetching again. They do NOT claim a real model has made these corrections.
  const fixes = state.pending.facts.map((fact) => {
    const next = structuredClone(fact),
      item = next.evidence[0];
    if (fact.id === "f-daoyi-penghu")
      item.quote = item.quote.replace(/^彭湖\s*/, "");
    else if (fact.id === "f-yuan-standard")
      item.quote = item.quote.replace(/。$/, "，");
    else if (fact.id === "f-quanzhou-port") {
      const original = f.runtime.research.sourceEntry(
        f.store.get("tasks", task.id),
        item.ref,
      ).message.content;
      const start = original.indexOf("宋 元祐二年");
      const end = original.indexOf("活动", start) + 2;
      assert.ok(start >= 0 && end > start);
      item.quote = original.slice(start, end);
    } else throw Error("Unexpected correction");
    return next;
  });
  const ready = await f.exec(
    task,
    "research_checkpoint",
    {
      expectedRevision: first.revision,
      facts: fixes,
      coverage: {
        ...args.coverage,
        checkedUrls: args.coverage.checkedUrls.filter(
          (url) => url !== captured.origin + "/en/stories",
        ),
      },
      finishTask: true,
    },
    "repair-captured",
  );
  assert.equal(ready.completionAllowed, true, JSON.stringify(ready));
  const final = f.runtime.research.current(f.store.get("tasks", task.id));
  assert.equal(final.facts.length, 17);
  assert.equal(final.validationErrors.length, 0);
  assert.equal(final.pending.facts.length, 0);
  assert.equal(final.coverage.wholeSiteCoverageVerified, false);
  const artifact = f.store.get("artifacts", ready.research.artifactId);
  const file = JSON.parse(
    fs.readFileSync(path.resolve(artifact.workspace, artifact.path)),
  );
  assert.deepEqual(file.facts, final.facts);
  assert.equal(file.requirementVersion, final.requirementVersion);
  f.store.patch("tasks", task.id, { status: "completed" });
  f.runtime.agents.collect(f.store.get("tasks", task.id), root.id);
  const author = await f.exec(root, "spawn_agent", {
    name: "Replay author",
    role: "作者",
    task: "使用当前研究材料完成稿件",
    deliveryContract: {
      work: { kind: "writing", targetLanguage: "en", media: "none" },
      outputs: [{ path: "article.json", language: "en" }],
    },
  });
  assert.ok(author.taskId, JSON.stringify(author));
  assert.ok(
    f.store
      .get("tasks", author.taskId)
      .inputArtifacts.some(
        (a) => a.id === artifact.id && a.sha256 === artifact.sha256,
      ),
  );
  assert.equal(
    f.store.calls(task.id).filter((c) => c.name === "web_read").length,
    beforeReads,
  );
  assert.equal(
    f.store.calls(task.id).filter((c) => c.name === "file_write").length,
    1,
  );
  assert.equal(f.store.all("contentReviews").length, 0);
  assert.equal(f.store.all("approvals").length, 0);
  assert.equal(modelCalls, 0);
  const output = path.resolve("test-output/research-production-replay");
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(
    path.join(output, "r34-replay.json"),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        capturedVersion: "0.1.95",
        firstCheckpoint: {
          saved: true,
          ready: false,
          acceptedFacts: 14,
          remainingErrors: 4,
        },
        afterRestart: {
          facts: 17,
          delivered: true,
          authorReceivedCurrentHash: true,
        },
        newWebReads: 0,
        modelCalls,
        localFileWrites: 1,
        approvals: 0,
        reviews: 0,
        publishedArticles: 0,
        note: "Public offline fixture with original sample pages and explicit test corrections.",
      },
      null,
      2,
    ),
  );
});
