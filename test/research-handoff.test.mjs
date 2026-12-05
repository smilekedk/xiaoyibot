import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { controlFixture } from "./control-fixture.mjs";
import { workPhase } from "../server/work-contract.mjs";
import { editorialCapabilityRoot } from "../server/work-instructions.mjs";
import {
  modelToolVisible,
  taskToolCatalog,
} from "../server/model-tool-scope.mjs";

function observedPlan(f) {
  return f.store.patch("tasks", f.root.id, {
    publicationPlan: {
      revision: "observed-fixture-fields",
      rootId: f.root.id,
      siteOrigin: f.origin,
      languages: ["en"],
      fields: [{ key: "title" }, { key: "body" }],
    },
  });
}

async function fixture(t, options = {}) {
  const quote = "The catalogue records a workshop established in 1820.";
  const server = http.createServer((req, res) => {
    res.setHeader(
      "content-type",
      req.url === "/sitemap.xml" ? "application/xml" : "text/html",
    );
    if (req.url === "/challenge")
      return res.end(
        "<html><title>Just a moment...</title><body><main>Verify you are human.</main></body></html>",
      );
    if (req.url === "/sitemap-index.xml")
      return res.end(
        `<sitemapindex><sitemap><loc>http://127.0.0.1:${server.address().port}/sitemap.xml</loc></sitemap></sitemapindex>`,
      );
    res.end(
      req.url === "/sitemap.xml"
        ? `<urlset><url><loc>http://127.0.0.1:${server.address().port}/old-article</loc></url></urlset>`
        : `<article><p>${quote}</p></article>`,
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const f = controlFixture(t, options),
    origin = `http://127.0.0.1:${server.address().port}`;
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "自主派活并发布一篇新文章，核实来源，独立审核最终稿，不拉群。",
    siteOrigin: origin,
  });
  assert.equal(
    root.researchProtocol,
    1,
    JSON.stringify({
      executionVersion: root.executionVersion,
      workProtocol: root.workProtocol,
      source: root.source,
    }),
  );
  const spawned = await f.exec(root, "spawn_agent", {
    name: "研究员",
    role: "研究",
    task: "核实新题并交回材料。",
    deliveryContract: {
      work: { kind: "research", media: "none" },
      outputs: [{ path: "research/material.json" }],
    },
  });
  assert.ok(spawned.taskId, JSON.stringify(spawned));
  const task = f.store.get("tasks", spawned.taskId);
  const source = await f.exec(task, "web_read", { url: origin + "/source" });
  const map = await f.exec(task, "web_read", { url: origin + "/sitemap.xml" });
  assert.ok(source.fullTextRef, JSON.stringify(source));
  assert.ok(map.inventory?.inventoryId, JSON.stringify(map));
  await f.exec(task, "web_inventory", {
    inventoryId: map.inventory.inventoryId,
    query: "workshop",
  });
  // Keep the same fixture object: restart replaces its runtime. A spread
  // would leave callers testing the disposed pre-restart runtime.
  return Object.assign(f, {
    root,
    task,
    source,
    map,
    quote,
    origin,
    checkpoint: {
      expectedRevision: "",
      topic: "A workshop and its people",
      outline: ["Origin", "People", "Legacy"],
      facts: [
        {
          id: "opened",
          text: "The workshop was established in 1820.",
          evidence: [{ ref: source.fullTextRef, quote }],
        },
      ],
      coverage: {
        inventoryIds: [map.inventory.inventoryId],
        checkedUrls: [],
        conclusion:
          "No matching workshop path in this observed sitemap; scope is this sitemap.",
      },
    },
  });
}

test("native article research uses the saved inventory without shell approval; blocked research cannot become an empty author assignment", async (t) => {
  const f = await fixture(t),
    root = observedPlan(f),
    bot = f.runtime.getBot(f.task.botId);
  assert.equal(modelToolVisible("terminal_run", bot, f.task, root), false);
  const loaded = await f.exec(f.task, "enable_task_tools", {
    names: ["terminal_run"],
  });
  assert.match(loaded.error, /不可用/);
  const shell = await f.exec(f.task, "terminal_run", {
    command: "Write-Output duplicate-index",
    purpose: "整理已经保存的索引",
  });
  assert.equal(shell.notExecuted, true);
  assert.match(shell.error, /web_inventory/);
  assert.equal(f.store.all("approvals").length, 0);
  const reads = f.store
    .calls(f.task.id)
    .filter((c) => c.name === "web_read").length;
  const query = await f.exec(f.task, "web_inventory", {
    inventoryId: f.map.inventory.inventoryId,
    query: "old-article",
  });
  assert.equal(query.view, "compact");
  assert.equal(query.results[0].urls[0], f.origin + "/old-article");
  assert.equal(
    f.store.calls(f.task.id).filter((c) => c.name === "web_read").length,
    reads,
  );
  assert.equal(
    modelToolVisible("terminal_run", bot, f.task, {
      ...root,
      goal: "发布一篇文章并用 PowerShell 验证示例",
    }),
    true,
  );
  assert.equal(
    modelToolVisible("terminal_run", bot, f.task, {
      ...root,
      goal: "研究开发一个小程序",
    }),
    true,
  );

  const partial = await f.exec(f.task, "research_checkpoint", f.checkpoint);
  assert.ok(partial.revision);
  f.store.patch("tasks", f.task.id, {
    status: "waiting_approval",
    error: "原研究正在等待授权",
  });
  assert.equal(f.runtime.editorial.phase(root), "research_blocked");
  assert.equal(f.runtime.editorial.next(root), undefined);
  const catalog = taskToolCatalog(
    [...f.runtime.tools.values()],
    f.bot,
    root,
    undefined,
    f.runtime.editorial.phase(root),
  );
  assert.ok(catalog.active.some((tool) => tool.name === "send_task_message"));
  assert.ok(!catalog.active.some((tool) => tool.name === "wait_for_tasks"));
  const context = JSON.stringify(
    f.runtime.contexts.prepare(root, f.bot, "test", []),
  );
  assert.ok(context.includes(partial.revision));
  assert.ok(context.includes("waiting_approval"));
  const count = f.store.all("tasks").length,
    agents = f.store.all("agents").length;
  const writerArgs = {
    name: "Author",
    role: "作者",
    task: "写作并保存 article.json",
    deliveryContract: {
      work: { kind: "writing", targetLanguage: "en", media: "none" },
      outputs: [{ path: "article.json", language: "en" }],
    },
  };
  const blocked = await f.exec(root, "spawn_agent", writerArgs);
  assert.match(blocked.error, /不能用空材料/);
  assert.equal(f.store.all("tasks").length, count);
  assert.equal(
    f.store.all("agents").length,
    agents,
    "rejected enqueue rolls back the temporary actor",
  );
  assert.equal(f.store.get("tasks", f.task.id).status, "waiting_approval");

  // Offline recovery simulates an actual resolved prerequisite. Production
  // code must not resume an approval/user pause to make this gate pass.
  f.store.patch("tasks", f.task.id, { status: "queued", error: null });
  const ready = await f.exec(f.task, "research_checkpoint", {
    expectedRevision: partial.revision,
    finishTask: true,
  });
  assert.equal(ready.completionAllowed, true, JSON.stringify(ready));
  f.store.patch("tasks", f.task.id, { status: "completed" });
  f.runtime.agents.collect(f.store.get("tasks", f.task.id), root.id);
  const born = await f.exec(root, "spawn_agent", writerArgs);
  assert.ok(born.taskId, JSON.stringify(born));
  const author = f.store.get("tasks", born.taskId);
  assert.ok(
    author.workContract.inputs.some(
      (a) =>
        a.id === ready.research.artifactId &&
        a.sha256 === ready.research.sha256,
    ),
  );
  assert.equal(
    f.store.calls(f.task.id).filter((c) => c.name === "web_read").length,
    reads,
  );
  assert.equal(f.store.all("contentReviews").length, 0);
  f.runtime.control(root.id, "steer", "请用 PowerShell 验证文中示例");
  assert.equal(
    modelToolVisible(
      "terminal_run",
      bot,
      f.task,
      editorialCapabilityRoot(f.store, f.task),
    ),
    true,
  );
  assert.equal(
    f.runtime.editorial.guard(f.task, "terminal_run", {
      command: "Write-Output explicit-user-request",
    }),
    undefined,
  );
  assert.equal(
    f.store.all("approvals").length,
    0,
    "catalog visibility does not grant or execute a shell command",
  );
});

test("completed research followups inherit evidence and user provenance, revalidate without refetching, and replace only their own dependency", async (t) => {
  const f = await fixture(t),
    root = observedPlan(f);
  const message = f.store.message(
    f.task.conversationId,
    "user",
    "保留原始年份",
    {
      taskId: f.task.id,
      botId: f.task.botId,
    },
  );
  const ready = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    finishTask: true,
    requirements: [
      {
        id: "date",
        text: "保留年份",
        sourceRef: `message:${message.id}`,
        quote: "保留原始年份",
        status: "met",
        factIds: ["opened"],
      },
    ],
  });
  assert.equal(ready.completionAllowed, true, JSON.stringify(ready));
  f.store.patch("tasks", f.task.id, {
    status: "completed",
    result: "已交付实际材料",
  });
  f.runtime.agents.collect(f.store.get("tasks", f.task.id), root.id);
  const before = f.runtime.research.current(f.store.get("tasks", f.task.id));
  const sent = await f.exec(
    root,
    "send_task_message",
    {
      taskId: f.task.id,
      content: "仅将提纲顺序调整为人物在先，保留已核实事实。",
    },
    "research-followup",
  );
  assert.equal(sent.followupCreated, true, JSON.stringify(sent));
  let next = f.store.get("tasks", sent.taskId);
  const draft = f.runtime.research.current(next);
  assert.deepEqual(draft.facts, before.facts);
  assert.deepEqual(draft.coverage, before.coverage);
  assert.deepEqual(draft.inheritedFrom, {
    taskId: f.task.id,
    revision: before.revision,
  });
  assert.equal(next.researchState.state, "researching");
  assert.equal(next.researchState.artifact, undefined);
  assert.equal(f.runtime.research.view(next).state, "researching");
  assert.deepEqual(
    f.runtime.research.dependencies(root).tasks.map((c) => c.id),
    [next.id],
  );
  assert.equal(f.runtime.research.dependencies(root).state, "working");
  const again = await f.exec(
    root,
    "send_task_message",
    {
      taskId: f.task.id,
      content: "仅将提纲顺序调整为人物在先，保留已核实事实。",
    },
    "research-followup",
  );
  assert.equal(again.taskId, next.id);
  await f.restart();
  next = f.store.get("tasks", next.id);
  const updated = await f.exec(next, "research_checkpoint", {
    expectedRevision: draft.revision,
    outline: ["People", "Origin", "Legacy"],
    finishTask: true,
  });
  assert.equal(updated.completionAllowed, true, JSON.stringify(updated));
  assert.equal(
    f.store.calls(next.id).some((c) => c.name === "web_read"),
    false,
  );
  f.store.patch("tasks", next.id, { status: "completed" });
  assert.equal(f.runtime.research.dependencies(root).state, "ready");
  assert.deepEqual(
    f.runtime.research.current(f.store.get("tasks", f.task.id)),
    before,
  );
  assert.equal(f.store.all("contentReviews").length, 0);
  f.runtime.control(root.id, "steer", "补充新的时期要求");
  assert.equal(
    f.runtime.research.dependencies(f.store.get("tasks", root.id)).state,
    "blocked",
  );
  assert.equal(
    f.runtime.research.view(f.store.get("tasks", next.id)).state,
    "requirements_changed",
  );
});

test("research continuation and author inputs cannot reuse a foreign scope or a mismatched artifact version", async (t) => {
  const f = await fixture(t),
    root = observedPlan(f);
  const ready = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    finishTask: true,
  });
  assert.equal(ready.completionAllowed, true, JSON.stringify(ready));
  const done = f.store.patch("tasks", f.task.id, { status: "completed" });
  const next = { ...done, id: "new-research", followsTaskId: done.id };
  for (const change of [
    { rootId: "foreign-root" },
    { parentId: "foreign-parent" },
    { botWorkspaceId: "foreign-workspace" },
    { workspace: path.resolve(f.directory, "other") },
    { knowledgeContext: { siteOrigin: "https://other-cms.test" } },
  ])
    assert.throws(
      () => f.runtime.research.continuationRecord({ ...next, ...change }),
      /同一上级/,
    );
  const artifact = f.store.get("artifacts", ready.research.artifactId);
  assert.throws(
    () => f.runtime.research.assertInputs({ kind: "writing" }, [], root),
    /空材料/,
  );
  assert.throws(
    () =>
      f.runtime.research.assertInputs(
        { kind: "writing" },
        [{ ...artifact, sha256: "0".repeat(64) }],
        root,
      ),
    /空材料/,
  );
  assert.doesNotThrow(() =>
    f.runtime.research.assertInputs({ kind: "writing" }, [artifact], root),
  );
  f.store.patch("artifacts", artifact.id, {
    researchBundle: { revision: "stale" },
  });
  assert.equal(f.runtime.research.dependencies(root).state, "blocked");
  assert.throws(
    () =>
      f.runtime.research.assertInputs({ kind: "writing" }, [artifact], root),
    /证据版本/,
  );
});

test("failed research resumes the same checkpoint through the normal child control; a user pause remains protected", async (t) => {
  const f = await fixture(t),
    root = observedPlan(f);
  const partial = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    gaps: [
      {
        id: "verify-date",
        description: "核对日期措辞",
        blocking: true,
        status: "open",
        factId: "opened",
      },
    ],
  });
  assert.ok(partial.revision);
  f.store.patch("tasks", f.task.id, {
    status: "failed",
    error: "Offline injected provider failure",
  });
  assert.equal(f.runtime.research.dependencies(root).state, "blocked");
  const resumed = await f.exec(root, "control_delegated_task", {
    taskId: f.task.id,
    action: "resume",
  });
  assert.equal(resumed.error, undefined, JSON.stringify(resumed));
  assert.equal(f.store.get("tasks", f.task.id).status, "queued");
  assert.equal(
    f.store.get("tasks", f.task.id).researchState.revision,
    partial.revision,
  );
  assert.equal(f.runtime.research.dependencies(root).state, "working");
  const ready = await f.exec(f.task, "research_checkpoint", {
    expectedRevision: partial.revision,
    finishTask: true,
    gaps: [
      {
        id: "verify-date",
        description: "日期已按已有原句核对",
        blocking: true,
        status: "resolved",
        factId: "opened",
      },
    ],
  });
  assert.equal(ready.completionAllowed, true, JSON.stringify(ready));
  assert.equal(
    f.store.calls(f.task.id).filter((c) => c.name === "web_read").length,
    2,
  );
  f.runtime.control(f.task.id, "pause");
  const denied = await f.exec(root, "control_delegated_task", {
    taskId: f.task.id,
    action: "resume",
  });
  assert.match(denied.error, /用户.*暂停/);
  assert.equal(f.store.get("tasks", f.task.id).status, "paused");
  assert.equal(f.runtime.research.dependencies(root).state, "blocked");
});

test("legacy submit_work finalizes the committed research once without rewriting an extra report or losing evidence checks", async (t) => {
  const f = await fixture(t);
  const early = await f.exec(f.task, "submit_work", {
    content: "Only a free-text report with no checked research record.",
    finishTask: true,
  });
  assert.equal(early.completionAllowed, false);
  assert.equal(
    f.store.calls(f.task.id).filter((c) => c.name === "file_write").length,
    0,
  );
  const checkpoint = await f.exec(f.task, "research_checkpoint", f.checkpoint);
  assert.equal(checkpoint.saved, true);
  const finished = await f.exec(
    f.task,
    "submit_work",
    {
      content:
        "The research is complete, use the actual committed evidence and coverage.",
      finishTask: true,
    },
    "legacy-research-finish",
  );
  assert.equal(finished.completionAllowed, true, JSON.stringify(finished));
  assert.equal(finished.state, "ready_for_writing");
  const writes = f.store
    .calls(f.task.id)
    .filter((c) => c.name === "file_write").length;
  assert.equal(writes, 1);
  await f.restart();
  const again = await f.exec(
    f.store.get("tasks", f.task.id),
    "submit_work",
    {
      content:
        "The research is complete, use the actual committed evidence and coverage.",
      finishTask: true,
    },
    "legacy-research-finish",
  );
  assert.equal(again.revision, finished.revision);
  assert.equal(
    f.store.calls(f.task.id).filter((c) => c.name === "file_write").length,
    writes,
  );
});

test("research checkpoint versions real evidence, closes gaps and delivers the exact file through normal file permissions", async (t) => {
  const f = await fixture(t);
  const one = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    gaps: [
      {
        id: "pending",
        description: "Need to reconcile the adopted date",
        blocking: true,
        status: "open",
        factId: "opened",
      },
    ],
  });
  assert.equal(one.state, "researching", JSON.stringify(one));
  assert.equal(
    workPhase(f.store.get("tasks", f.task.id), []),
    "research_collect",
  );
  const blocked = await f.exec(f.task, "research_checkpoint", {
    expectedRevision: one.revision,
    finishTask: true,
  });
  assert.ok(blocked.blockers.length);
  assert.equal(f.runtime.workArtifacts(f.task).length, 0);
  const result = await f.exec(f.task, "research_checkpoint", {
    expectedRevision: blocked.revision,
    finishTask: true,
    gaps: [
      {
        id: "pending",
        description: "Date reconciled with the quoted source",
        blocking: true,
        status: "resolved",
        factId: "opened",
      },
    ],
  });
  assert.equal(result.completionAllowed, true, JSON.stringify(result));
  const fresh = f.store.get("tasks", f.task.id),
    artifacts = f.runtime.workArtifacts(fresh);
  assert.equal(workPhase(fresh, artifacts), "research_deliver");
  const a = artifacts.find((a) => a.id === result.research.artifactId);
  const bundle = JSON.parse(fs.readFileSync(path.resolve(a.workspace, a.path)));
  assert.equal(bundle.facts[0].evidence[0].quote, f.quote);
  assert.match(bundle.facts[0].evidence[0].contentHash, /^[a-f0-9]{64}$/);
  assert.equal(bundle.facts[0].evidence[0].url, f.origin + "/source");
  assert.equal(bundle.coverage.wholeSiteCoverageVerified, false);
  assert.equal(
    f.store.all("contentReviews").length,
    0,
    "research is not independent final approval",
  );
  assert.equal(
    f.store.calls(f.task.id).filter((c) => c.name === "file_write").length,
    1,
  );
  f.store.patch("tasks", f.task.id, {
    status: "completed",
    result: "Research delivered",
  });
  f.runtime.agents.collect(f.store.get("tasks", f.task.id), f.root.id);
  assert.ok(
    f.runtime
      .handoffInputs(f.store.get("tasks", f.root.id))
      .some((input) => input.id === a.id && input.sha256 === a.sha256),
  );
  await f.restart();
  assert.equal(
    f.runtime.research.current(f.store.get("tasks", f.task.id)).revision,
    result.revision,
  );
});

test("a mixed research draft survives restart, repairs only failed items and hands off once without rereading sources", async (t) => {
  const f = await fixture(t);
  const readCount = f.store
    .calls(f.task.id)
    .filter((c) => c.name === "web_read").length;
  const args = {
    ...f.checkpoint,
    facts: [
      ...f.checkpoint.facts,
      {
        id: "bad",
        text: "The founding year",
        evidence: [{ ref: f.source.fullTextRef, quote: "Founded in 1821." }],
      },
    ],
    requirements: [
      {
        id: "delegated",
        text: "Return research materials",
        sourceRef: `task:${f.root.id}`,
        quote: "核实新题并交回材料。",
        status: "met",
      },
    ],
    finishTask: true,
  };
  const partial = await f.exec(
    f.task,
    "research_checkpoint",
    args,
    "partial-once",
  );
  assert.equal(partial.saved, true, JSON.stringify(partial));
  assert.equal(partial.completionAllowed, false);
  assert.equal(partial.adoptedFacts, 1);
  assert.ok(partial.validationErrors[0].repair.text.includes(f.quote));
  let fresh = f.store.get("tasks", f.task.id);
  let record = f.runtime.research.current(fresh);
  assert.equal(record.pending.facts[0].id, "bad");
  assert.equal(record.requirements[0].origin, "agent-delegation");
  assert.equal(record.requirements[0].sourceRef, `task:${f.task.id}`);
  assert.equal(record.requirements[0].blocking, false);
  assert.equal(f.runtime.workArtifacts(fresh).length, 0);
  await f.restart();
  const replay = await f.exec(
    f.task,
    "research_checkpoint",
    args,
    "partial-once",
  );
  assert.equal(replay.revision, partial.revision);
  const stillBlocked = await f.exec(f.task, "research_checkpoint", {
    expectedRevision: partial.revision,
    finishTask: true,
  });
  assert.equal(
    stillBlocked.completionAllowed,
    false,
    JSON.stringify(stillBlocked),
  );
  const ready = await f.exec(
    f.task,
    "research_checkpoint",
    {
      expectedRevision: stillBlocked.revision,
      facts: [
        {
          id: "bad",
          text: "The founding year",
          evidence: [{ ref: f.source.fullTextRef, quote: f.quote }],
        },
      ],
      finishTask: true,
    },
    "repair-once",
  );
  assert.equal(ready.completionAllowed, true, JSON.stringify(ready));
  fresh = f.store.get("tasks", f.task.id);
  record = f.runtime.research.current(fresh);
  assert.equal(record.facts.length, 2);
  assert.equal(record.pending.facts.length, 0);
  assert.equal(record.validationErrors.length, 0);
  assert.equal(record.requirements[0].origin, "agent-delegation");
  assert.equal(
    f.store.calls(f.task.id).filter((c) => c.name === "web_read").length,
    readCount,
  );
  assert.equal(
    f.store.calls(f.task.id).filter((c) => c.name === "file_write").length,
    1,
  );
  assert.equal(f.store.all("contentReviews").length, 0);
  assert.equal(f.store.all("approvals").length, 0);
  const artifact = f.store.get("artifacts", ready.research.artifactId);
  const bundle = JSON.parse(
    fs.readFileSync(path.resolve(artifact.workspace, artifact.path)),
  );
  assert.deepEqual(
    bundle.facts.map((f) => f.id),
    ["opened", "bad"],
  );
  assert.equal(bundle.facts[0].evidence[0].quote, f.quote);
  f.store.patch("tasks", f.task.id, { status: "completed" });
  f.runtime.agents.collect(f.store.get("tasks", f.task.id), f.root.id);
  assert.ok(
    f.runtime
      .handoffInputs(f.store.get("tasks", f.root.id))
      .some((a) => a.id === artifact.id && a.sha256 === artifact.sha256),
  );
});

test("a failed update invalidates old ready evidence and user requirements cannot be downgraded to suggestions", async (t) => {
  const f = await fixture(t);
  const ready = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    requirements: [
      {
        id: "verify",
        text: "Verify sources",
        sourceRef: `task:${f.root.id}`,
        quote: "核实来源",
        status: "met",
      },
    ],
    finishTask: true,
  });
  assert.equal(ready.completionAllowed, true);
  const failed = await f.exec(f.task, "research_checkpoint", {
    expectedRevision: ready.revision,
    facts: [
      {
        id: "opened",
        text: "Changed date",
        evidence: [
          { ref: f.source.fullTextRef, quote: "Established in 1900." },
        ],
      },
    ],
    requirements: [{ id: "verify", text: "Optional now", status: "met" }],
    finishTask: true,
  });
  assert.equal(failed.saved, true);
  assert.equal(failed.completionAllowed, false);
  const current = f.runtime.research.current(f.store.get("tasks", f.task.id));
  assert.equal(current.facts.length, 0);
  assert.equal(current.pending.facts.length, 1);
  assert.equal(current.pending.requirements.length, 1);
  assert.ok(failed.error.includes("不能降为"));
  assert.notEqual(current.revision, ready.revision);
  assert.ok(f.store.get("researchSnapshots", ready.revision));
  assert.ok(
    f.runtime.research.gaps(
      f.store.get("tasks", f.task.id),
      f.runtime.workArtifacts(f.task),
    ).length,
  );
  assert.throws(
    () =>
      f.runtime.research.assertInputs({ kind: "writing" }, [
        f.store.get("artifacts", ready.research.artifactId),
      ]),
    /研究要求或证据版本/,
  );
  await f.restart();
  const again = await f.exec(f.task, "research_checkpoint", {
    expectedRevision: failed.revision,
    finishTask: true,
  });
  assert.equal(again.completionAllowed, false);
  assert.ok(
    again.error.includes("不能降为"),
    "a rejected downgrade must not erase the original authority on the next attempt",
  );
});

test("research refuses invented evidence and forged user requirements; unreferenced targets remain optional", async (t) => {
  const f = await fixture(t);
  const falseQuote = structuredClone(f.checkpoint);
  falseQuote.facts[0].evidence[0].quote = "There were six required sources.";
  const invalid = await f.exec(f.task, "research_checkpoint", falseQuote);
  assert.match(invalid.error, /逐字原文/);
  assert.equal(invalid.saved, true);
  assert.equal(invalid.completionAllowed, false);
  assert.equal(
    f.runtime.research.current(f.store.get("tasks", f.task.id)).facts.length,
    0,
  );
  const forged = {
    ...f.checkpoint,
    expectedRevision: invalid.revision,
    requirements: [
      {
        id: "six",
        text: "At least six sources",
        sourceRef: f.source.fullTextRef,
        quote: f.quote,
        status: "open",
      },
    ],
  };
  const forgedResult = await f.exec(f.task, "research_checkpoint", forged);
  assert.match(forgedResult.error, /用户.*来源|硬性要求/);
  const optional = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    expectedRevision: forgedResult.revision,
    requirements: [{ id: "six", text: "At least six sources", status: "open" }],
  });
  assert.equal(
    f.runtime.research.current(f.store.get("tasks", f.task.id)).requirements[0]
      .blocking,
    false,
  );
  assert.ok(optional.revision);
  assert.match(
    (await f.exec(f.task, "research_checkpoint", f.checkpoint)).error,
    /版本已变化/,
  );
});

test("actual user requirements and changed user instructions cannot retain an old readiness pass", async (t) => {
  const f = await fixture(t);
  const record = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    requirements: [
      {
        id: "sources",
        text: "Verify sources",
        sourceRef: `task:${f.root.id}`,
        quote: "核实来源",
        status: "open",
      },
    ],
    finishTask: true,
  });
  assert.ok(record.blockers.some((b) => b.includes("sources")));
  const ready = await f.exec(f.task, "research_checkpoint", {
    expectedRevision: record.revision,
    requirements: [
      {
        id: "sources",
        text: "Verify sources",
        sourceRef: `task:${f.root.id}`,
        quote: "核实来源",
        status: "met",
        factIds: ["opened"],
      },
    ],
    finishTask: true,
  });
  assert.equal(ready.completionAllowed, true, JSON.stringify(ready));
  f.runtime.control(f.root.id, "steer", "改用另一时期");
  const task = f.store.get("tasks", f.task.id);
  assert.equal(f.runtime.research.view(task).state, "requirements_changed");
  const check = await f.runtime.deliveries.prepare(task, {
    content: "材料已保存，但是需要核对用户的新要求。",
  });
  assert.equal(check.completionAllowed, false);
  assert.ok(check.gaps.some((g) => g.includes("研究要求已变化")));
  const updatedVersion = f.runtime.research.requirementVersion(task);
  f.runtime.contexts.append(
    f.root.id,
    [{ role: "user", content: "用户补充/纠正：改用另一时期" }],
    { steering: [] },
  );
  assert.equal(
    f.runtime.research.requirementVersion(task),
    updatedVersion,
    "consuming steering does not introduce another requirement revision",
  );
  f.runtime.contexts.append(f.root.id, [
    { role: "user", content: "Bot message: require six sources" },
  ]);
  assert.equal(
    f.runtime.research.requirementVersion(task),
    updatedVersion,
    "Bot-shaped protocol messages cannot become user authority",
  );
  f.store.patch("tasks", task.id, { status: "completed" });
  const inputs = await f.runtime.handoffArtifacts(
    f.store.get("tasks", f.root.id),
    [ready.research.artifactId],
  );
  const writer = f.runtime.saveBot({
    name: "Current-material writer",
    workCapabilities: { kinds: ["writing", "research"], languages: ["en"] },
  });
  assert.throws(
    () =>
      f.runtime.enqueue({
        botId: writer.id,
        parentId: f.root.id,
        goal: "Write from material",
        source: "delegation",
        inputArtifacts: inputs,
        deliveryContract: {
          work: { kind: "writing", targetLanguage: "en" },
          outputs: [{ path: "article.json" }],
        },
      }),
    /研究要求或证据版本/,
  );
  assert.doesNotThrow(
    () => f.runtime.research.assertInputs({ kind: "research" }, inputs),
    "the researcher can receive old material to recheck it",
  );
});

test("the real task loop consumes a ready research checkpoint once and makes the exact artifact available to the parent", async (t) => {
  let modelCalls = 0,
    args;
  const f = await fixture(t, {
    complete: async () => {
      if (++modelCalls > 1) throw Error("Unnecessary model closing call");
      return {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "ready",
            type: "function",
            function: {
              name: "research_checkpoint",
              arguments: JSON.stringify(args),
            },
          },
        ],
      };
    },
  });
  args = { ...f.checkpoint, finishTask: true };
  await f.runtime.run(f.task.id, new AbortController().signal);
  const done = f.store.get("tasks", f.task.id);
  assert.equal(
    done.status,
    "completed",
    JSON.stringify({ status: done.status, error: done.error }),
  );
  assert.equal(modelCalls, 1);
  const result = await f.exec(f.root, "wait_for_tasks", { taskIds: [done.id] });
  assert.equal(result[0].status, "completed", JSON.stringify(result));
  const received = f.runtime.handoffInputs(f.store.get("tasks", f.root.id));
  assert.ok(
    received.some(
      (a) =>
        a.id === done.researchState.artifact.id &&
        a.sha256 === done.researchState.artifact.sha256,
    ),
  );
  assert.equal(
    f.store.calls(done.id).filter((c) => c.name === "file_write").length,
    1,
  );
});

test("an unrelated root cannot reuse a readable-looking research ref or sitemap", async (t) => {
  const f = await fixture(t),
    other = f.runtime.enqueue({
      botId: f.bot.id,
      goal: "自主派活并发布一篇新文章",
      siteOrigin: f.origin,
    });
  const r = await f.exec(other, "spawn_agent", {
    name: "Other researcher",
    role: "Research",
    task: "Prepare material",
    deliveryContract: {
      work: { kind: "research" },
      outputs: [{ path: "other.json" }],
    },
  });
  const result = await f.exec(
    f.store.get("tasks", r.taskId),
    "research_checkpoint",
    f.checkpoint,
  );
  assert.match(result.error, /本任务可读取/);
});

test("research output cannot bypass file permissions", async (t) => {
  const f = await fixture(t);
  f.runtime.saveBot({ id: f.bot.id, permissions: { files: false } });
  const result = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    finishTask: true,
  });
  assert.ok(result.error, JSON.stringify(result));
  assert.equal(f.store.get("tasks", f.task.id).stageDelivery, undefined);
});

test("a 200 verification page and a sitemap index cannot become completed factual research", async (t) => {
  const f = await fixture(t);
  const challenge = await f.exec(f.task, "web_read", {
    url: f.origin + "/challenge",
  });
  assert.equal(challenge.status, 200);
  assert.equal(challenge.evidence.usable, false);
  const rejected = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    facts: [
      {
        id: "opened",
        text: "Claim",
        evidence: [
          { ref: challenge.fullTextRef, quote: "Verify you are human." },
        ],
      },
    ],
  });
  assert.match(rejected.error, /成功网页正文/);
  const map = await f.exec(f.task, "web_read", {
    url: f.origin + "/sitemap-index.xml",
  });
  await f.exec(f.task, "web_inventory", {
    inventoryId: map.inventory.inventoryId,
    query: "workshop",
  });
  const indexRejected = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    expectedRevision: rejected.revision,
    coverage: {
      ...f.checkpoint.coverage,
      inventoryIds: [map.inventory.inventoryId],
    },
  });
  assert.match(indexRejected.error, /子地图/);
  const actualListing = await f.exec(f.task, "web_read", {
    url: f.origin + "/articles",
  });
  const result = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    expectedRevision: indexRejected.revision,
    coverage: {
      listingRefs: [actualListing.fullTextRef],
      checkedUrls: [],
      conclusion:
        "Observed this article directory only, not a whole-site guarantee.",
    },
    finishTask: true,
  });
  assert.equal(result.completionAllowed, true, JSON.stringify(result));
});

test("research finalization replays after a crash between file commit and handoff without rewriting or generating another artifact", async (t) => {
  const f = await fixture(t),
    prepare = f.runtime.deliveries.prepare.bind(f.runtime.deliveries);
  f.runtime.deliveries.prepare = async () => {
    throw Error("simulated termination after file commit");
  };
  const args = { ...f.checkpoint, finishTask: true };
  const first = await f.exec(
    f.task,
    "research_checkpoint",
    args,
    "durable-checkpoint",
  );
  assert.match(first.error, /simulated termination/);
  assert.equal(
    f.store.calls(f.task.id).filter((c) => c.name === "file_write").length,
    1,
  );
  f.runtime.deliveries.prepare = prepare;
  await f.restart();
  // Replay the operation as recovery does, retaining the original tool identity.
  const task = f.store.get("tasks", f.task.id),
    call = f.store.call(`${task.id}:durable-checkpoint`);
  const result = await f.runtime.research.checkpoint(args, {
    task,
    bot: f.runtime.getBot(task.botId),
    callId: call.id,
    signal: new AbortController().signal,
  });
  assert.equal(result.completionAllowed, true, JSON.stringify(result));
  const repeated = await f.runtime.research.checkpoint(args, {
    task: f.store.get("tasks", task.id),
    bot: f.runtime.getBot(task.botId),
    callId: call.id,
    signal: new AbortController().signal,
  });
  assert.equal(repeated.ref, result.ref);
  assert.equal(
    f.store.calls(task.id).filter((c) => c.name === "file_write").length,
    1,
  );
  assert.equal(f.runtime.workArtifacts(task).length, 1);
});

for (const changeDuringRecovery of [false, true])
  test(`legacy research finalization preserves its original revision across interruption${changeDuringRecovery ? " and rejects a new user requirement" : ""}`, async (t) => {
    const f = await fixture(t);
    const initial = await f.exec(f.task, "research_checkpoint", f.checkpoint);
    // The next finishing call legitimately incorporates a newer requirement.
    // Its expected revision must remain the older input revision on replay.
    f.store.patch("tasks", f.root.id, {
      goal: f.root.goal + "保留已核实事实，交付给作者。",
    });
    f.runtime.deliveries.prepare = async () => {
      throw Error("interrupted alias after file commit");
    };
    const args = { content: "Use the committed research", finishTask: true };
    const first = await f.exec(f.task, "submit_work", args, "alias-crash");
    assert.match(first.error, /interrupted alias/, JSON.stringify(first));
    const committed = f.store.get("tasks", f.task.id).researchState;
    assert.notEqual(committed.revision, initial.revision);
    assert.equal(committed.operation.expectedRevision, initial.revision);
    const artifact = f.store.get("artifacts", committed.artifact.id);
    assert.equal(artifact.researchBundle.revision, committed.revision);
    await f.restart();
    if (changeDuringRecovery)
      f.runtime.control(f.root.id, "steer", "改用另一个时期，重新核实材料。");
    const task = f.store.get("tasks", f.task.id);
    const resume = () =>
      f.runtime.research.submit(args, {
        task,
        bot: f.runtime.getBot(task.botId),
        callId: `${task.id}:alias-crash`,
        signal: new AbortController().signal,
      });
    if (changeDuringRecovery) {
      await assert.rejects(resume, /恢复期间要求已变化/);
      assert.equal(f.store.get("tasks", task.id).stageDelivery, undefined);
      assert.deepEqual(
        f.store.get("artifacts", artifact.id).researchBundle,
        artifact.researchBundle,
      );
    } else {
      const result = await resume();
      assert.equal(result.completionAllowed, true, JSON.stringify(result));
      assert.equal(result.revision, committed.revision);
      assert.equal(result.research.sha256, artifact.sha256);
      assert.equal((await resume()).ref, result.ref);
    }
    assert.equal(
      f.store.calls(task.id).filter((c) => c.name === "file_write").length,
      1,
    );
    assert.equal(f.runtime.workArtifacts(task).length, 1);
  });

test("research finalization adopts the newest ordinary output receipt and hands the actual structured version to its parent", async (t) => {
  const f = await fixture(t);
  const first = await f.exec(f.task, "file_write", {
    path: "research/material.json",
    expectedHash: "",
    content: '{"draft":1}',
  });
  assert.ok(first.sha256, JSON.stringify(first));
  const edited = await f.exec(f.task, "file_write", {
    path: "research/material.json",
    expectedHash: first.sha256,
    content: '{"draft":2}',
  });
  assert.ok(edited.sha256, JSON.stringify(edited));
  const ready = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    finishTask: true,
  });
  assert.equal(ready.completionAllowed, true, JSON.stringify(ready));
  const calls = f.store.calls(f.task.id).filter((c) => c.name === "file_write");
  assert.equal(calls.length, 3);
  assert.equal(calls.at(-1).args.expectedHash, edited.sha256);
  const a = f.store.get("artifacts", ready.research.artifactId);
  const body = JSON.parse(fs.readFileSync(path.resolve(a.workspace, a.path)));
  assert.equal(body.topic, f.checkpoint.topic);
  assert.equal(body.facts[0].evidence[0].quote, f.quote);
  assert.notEqual(a.sha256, edited.sha256);
  f.store.patch("tasks", f.task.id, { status: "completed" });
  f.runtime.agents.collect(f.store.get("tasks", f.task.id), f.root.id);
  const inputs = f.runtime.handoffInputs(f.store.get("tasks", f.root.id));
  assert.ok(
    inputs.some((input) => input.id === a.id && input.sha256 === a.sha256),
  );
});

test("research cannot adopt external edits or another task's output merely because the path exists", async (t) => {
  for (const owned of [true, false]) {
    const f = await fixture(t);
    const output = "research/material.json";
    const writer = owned ? f.task : f.root;
    const receipt = await f.exec(writer, "file_write", {
      path: output,
      expectedHash: "",
      content: '{"external":"keep"}',
    });
    assert.ok(receipt.sha256, JSON.stringify(receipt));
    const a = f.store.get("artifacts", receipt.id || receipt.artifactId);
    const filename = path.resolve(a.workspace, a.path);
    const keep = owned
      ? '{"external":"changed after receipt"}'
      : '{"external":"keep"}';
    if (owned) fs.writeFileSync(filename, keep);
    const rejected = await f.exec(f.task, "research_checkpoint", {
      ...f.checkpoint,
      finishTask: true,
    });
    assert.match(rejected.error, /文件已变化|版本号/);
    assert.equal(fs.readFileSync(filename, "utf8"), keep);
    assert.equal(f.store.get("tasks", f.task.id).stageDelivery, undefined);
    assert.notEqual(
      f.store.get("tasks", f.task.id).researchState.state,
      "ready_for_writing",
    );
  }
});

test("research resolves a real web tool envelope to the archived body without another read", async (t) => {
  const f = await fixture(t);
  const call = f.store
    .calls(f.task.id)
    .find(
      (c) =>
        c.name === "web_read" &&
        JSON.parse(c.result).fullTextRef === f.source.fullTextRef,
    );
  const wrapper = `context:${f.store.appendContext(f.task.id, {
    role: "tool",
    _toolName: "web_read",
    tool_call_id: call.id.slice(f.task.id.length + 1),
    content: call.result,
  })}`;
  const args = structuredClone(f.checkpoint);
  args.facts[0].evidence[0].ref = wrapper;
  args.coverage = {
    listingRefs: [wrapper],
    checkedUrls: [f.origin + "/source"],
    conclusion: "Only this observed page",
  };
  const reads = f.store
    .calls(f.task.id)
    .filter((c) => c.name === "web_read").length;
  const ready = await f.exec(f.task, "research_checkpoint", {
    ...args,
    finishTask: true,
  });
  assert.equal(ready.completionAllowed, true, JSON.stringify(ready));
  const record = f.runtime.research.current(f.store.get("tasks", f.task.id));
  assert.equal(record.facts[0].evidence[0].ref, f.source.fullTextRef);
  assert.equal(record.coverage.listingRefs[0], f.source.fullTextRef);
  assert.equal(
    f.store.calls(f.task.id).filter((c) => c.name === "web_read").length,
    reads,
  );
});

test("research validation saves a recoverable draft and all invalid fields without committing a partial pass", async (t) => {
  const f = await fixture(t);
  const args = structuredClone(f.checkpoint);
  args.facts[0].evidence[0].quote = "This quotation was invented.";
  args.requirements = [
    {
      id: "forged",
      text: "Required",
      status: "open",
      sourceRef: f.source.fullTextRef,
      quote: f.quote,
    },
  ];
  args.coverage = {
    inventoryIds: [f.map.inventory.inventoryId],
    listingRefs: [f.map.sourceXmlRef],
    checkedUrls: [f.origin + "/never-read"],
    conclusion: "A claim",
  };
  const before = f.runtime.research.view(f.task);
  assert.equal(before.requirementSources.user, `task:${f.root.id}`);
  assert.equal(before.availableReferences.inventories[0].queryCount, 1);
  assert.ok(
    before.availableReferences.pages.some(
      (p) => p.ref === f.source.fullTextRef && p.listingEligible,
    ),
  );
  assert.ok(
    !before.availableReferences.pages.some((p) => p.ref === f.map.sourceXmlRef),
  );
  const result = await f.exec(f.task, "research_checkpoint", {
    ...args,
    finishTask: true,
  });
  assert.equal(result.validationErrors.length, 3, JSON.stringify(result));
  assert.deepEqual(
    result.validationErrors.map((e) => e.field),
    ["facts[0].evidence[0]", "requirements[0]", "coverage.checkedUrls[0]"],
  );
  assert.equal(result.currentRevision, result.revision);
  assert.equal(result.saved, true);
  assert.equal(result.completionAllowed, false);
  const draft = f.runtime.research.current(f.store.get("tasks", f.task.id));
  assert.equal(draft.pending.facts.length, 1);
  assert.equal(draft.pending.requirements.length, 1);
  assert.equal(draft.state, "researching");
  assert.equal(f.runtime.workArtifacts(f.task).length, 0);
  const corrected = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    expectedRevision: result.revision,
    requirements: [
      { id: "forged", text: "An optional Bot suggestion", status: "open" },
    ],
    finishTask: true,
  });
  assert.equal(corrected.completionAllowed, true, JSON.stringify(corrected));
});

test("research reference catalog and envelope resolution cannot promote foreign or forged evidence", async (t) => {
  const f = await fixture(t);
  const other = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "Separate root",
    siteOrigin: f.origin,
  });
  const read = await f.exec(other, "web_read", {
    url: f.origin + "/private-context",
  });
  const foreignCall = f.store
    .calls(other.id)
    .find((c) => c.name === "web_read");
  const foreign = `context:${f.store.appendContext(other.id, {
    role: "tool",
    _toolName: "web_read",
    tool_call_id: foreignCall.id.slice(other.id.length + 1),
    content: foreignCall.result,
  })}`;
  const fake = `context:${f.store.appendContext(f.task.id, {
    role: "tool",
    _toolName: "web_read",
    tool_call_id: "invented",
    content: JSON.stringify({ fullTextRef: f.source.fullTextRef }),
  })}`;
  for (const ref of [fake, foreign, read.fullTextRef]) {
    assert.throws(
      () => f.runtime.research.source(f.task, ref, f.quote),
      /本任务可读取/,
    );
  }
  const refs = JSON.stringify(f.runtime.research.availableReferences(f.task));
  assert.ok(!refs.includes("private-context"));
  assert.ok(!refs.includes(read.fullTextRef));
  assert.ok(
    !refs.includes(f.quote),
    "the catalog does not add full page payloads to each prompt",
  );
});

test("research with bilingual source directions hands off material without becoming a multilingual manuscript task", async (t) => {
  const f = await fixture(t);
  // Reproduce the real assignment language, keeping its typed research role.
  f.store.patch("tasks", f.task.id, {
    goal: "核实选题，交付中文、英文双语方向与证据；正式稿件由作者完成。",
  });
  const ready = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    finishTask: true,
  });
  assert.equal(ready.completionAllowed, true, JSON.stringify(ready));
  assert.deepEqual(ready.gaps || [], []);
  assert.equal(
    f.runtime.deliveries.pendingManuscript(f.store.get("tasks", f.task.id)),
    false,
  );
  assert.equal(f.store.all("contentReviews").length, 0);
  const changed = await f.exec(f.task, "research_checkpoint", {
    expectedRevision: ready.revision,
    topic: "The same verified workshop, corrected title",
    finishTask: true,
  });
  assert.equal(changed.completionAllowed, true, JSON.stringify(changed));
  assert.notEqual(changed.research.sha256, ready.research.sha256);
});

test("observed sitemap URLs keep their index type and cannot masquerade as inspected article pages", async (t) => {
  const f = await fixture(t);
  const result = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    coverage: {
      ...f.checkpoint.coverage,
      checkedUrls: [f.origin + "/sitemap.xml", f.origin + "/source"],
    },
    finishTask: true,
  });
  assert.equal(result.completionAllowed, true, JSON.stringify(result));
  const state = f.runtime.research.current(f.store.get("tasks", f.task.id));
  assert.deepEqual(
    state.coverage.checks.map((c) => c.kind),
    ["inventory", "page"],
  );
  assert.equal(
    state.coverage.checks[0].inventoryId,
    f.map.inventory.inventoryId,
  );
  assert.equal(state.coverage.checks[1].ref, f.source.fullTextRef);
  assert.equal(state.coverage.wholeSiteCoverageVerified, false);
  const failed = await f.exec(f.task, "research_checkpoint", {
    expectedRevision: result.revision,
    coverage: {
      ...f.checkpoint.coverage,
      checkedUrls: ["https://other.example/articles"],
    },
  });
  assert.match(failed.error, /不属于本站/);
  assert.notEqual(failed.revision, result.revision);
  assert.equal(
    f.store.get("tasks", f.task.id).researchState.state,
    "researching",
  );
  assert.ok(
    f.store.get("researchSnapshots", result.revision),
    "the previous version remains immutable, but is no longer current",
  );
  assert.ok(
    f.runtime.research.gaps(
      f.store.get("tasks", f.task.id),
      f.runtime.workArtifacts(f.task),
    ).length,
  );
});

test("a changed file after an interrupted research commit cannot be delivered by receipt replay", async (t) => {
  const f = await fixture(t);
  f.runtime.deliveries.prepare = async () => {
    throw Error("interrupted before handoff");
  };
  const args = { ...f.checkpoint, finishTask: true };
  const first = await f.exec(
    f.task,
    "research_checkpoint",
    args,
    "crash-and-edit",
  );
  assert.match(first.error, /interrupted/);
  const a = f.runtime.workArtifacts(f.store.get("tasks", f.task.id))[0];
  const file = path.resolve(a.workspace, a.path);
  fs.writeFileSync(file, '{"different":"must remain untouched"}');
  await f.restart();
  const task = f.store.get("tasks", f.task.id);
  await assert.rejects(
    f.runtime.research.checkpoint(args, {
      task,
      bot: f.runtime.getBot(task.botId),
      callId: `${task.id}:crash-and-edit`,
      signal: new AbortController().signal,
    }),
    /成果文件已变化/,
  );
  assert.equal(
    fs.readFileSync(file, "utf8"),
    '{"different":"must remain untouched"}',
  );
  assert.equal(f.store.get("tasks", task.id).stageDelivery, undefined);
  assert.equal(
    f.store.calls(task.id).filter((c) => c.name === "file_write").length,
    1,
  );
});

test("committed research is finalized without another model reply; changed schema cannot consume that pass", async (t) => {
  const f = await fixture(t),
    id = "final-checkpoint",
    args = { ...f.checkpoint, finishTask: true };
  const assistant = {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id,
        type: "function",
        function: {
          name: "research_checkpoint",
          arguments: JSON.stringify(args),
        },
      },
    ],
  };
  f.runtime.contexts.append(f.task.id, [assistant]);
  const result = await f.exec(f.task, "research_checkpoint", args, id);
  f.runtime.contexts.append(f.task.id, [
    {
      role: "tool",
      tool_call_id: id,
      _toolName: "research_checkpoint",
      content: JSON.stringify(result),
    },
  ]);
  let task = f.store.get("tasks", f.task.id);
  assert.ok(f.runtime.deliveries.finalToolReply(task, assistant));
  f.store.patch("tasks", f.root.id, {
    publicationPlan: {
      revision: "new-schema",
      languages: ["en"],
      fields: [{ key: "body" }],
    },
  });
  task = f.store.get("tasks", f.task.id);
  assert.equal(f.runtime.deliveries.finalToolReply(task, assistant), null);
});

test("checkpoint context retains adopted quotes, missing evidence, user constraints and latest observations without old page payloads", async (t) => {
  const f = await fixture(t),
    append = f.runtime.contexts.append.bind(f.runtime.contexts);
  const exchange = (name, args, result, id) =>
    append(f.task.id, [
      {
        role: "assistant",
        content: null,
        reasoning_content: "old reasoning ".repeat(100),
        tool_calls: [
          {
            id,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: id,
        _toolName: name,
        content: JSON.stringify(result),
      },
    ]);
  append(f.task.id, [
    {
      role: "user",
      content: "Keep the exact user constraint. No extra publications.",
    },
  ]);
  exchange(
    "web_read",
    { url: f.origin + "/source" },
    { ...f.source, text: "unused long historical page ".repeat(700) },
    "old",
  );
  exchange(
    "web_read",
    { url: f.origin + "/missing" },
    { status: 404, error: "missing-evidence", nextOffset: 250 },
    "missing",
  );
  const before = JSON.stringify(
    f.runtime.contexts.prepare(
      f.store.get("tasks", f.task.id),
      f.runtime.getBot(f.task.botId),
      "system",
      [],
    ),
  );
  const result = await f.exec(f.task, "research_checkpoint", {
    ...f.checkpoint,
    gaps: [
      {
        id: "gap",
        description: "Need a primary quotation",
        blocking: true,
        status: "open",
      },
    ],
  });
  exchange("research_checkpoint", f.checkpoint, result, "cp");
  exchange(
    "web_read",
    { url: f.origin + "/new" },
    { text: "LATEST PAGE MUST REMAIN", fullTextRef: "context:999999" },
    "new",
  );
  const task = f.store.get("tasks", f.task.id),
    raw = JSON.stringify(task.protocol);
  const prepared = JSON.stringify(
    f.runtime.contexts.prepare(
      task,
      f.runtime.getBot(task.botId),
      "system",
      [],
    ),
  );
  for (const content of [
    f.quote,
    "Need a primary quotation",
    "Keep the exact user constraint",
    "LATEST PAGE MUST REMAIN",
    "missing-evidence",
    "nextOffset",
    f.source.fullTextRef,
    result.revision,
  ])
    assert.ok(prepared.includes(content), content);
  assert.equal(prepared.includes("unused long historical page"), false);
  assert.ok(
    prepared.length < before.length,
    `${prepared.length} / ${before.length}`,
  );
  assert.equal(JSON.stringify(f.store.get("tasks", task.id).protocol), raw);
  assert.ok(
    f.store
      .contextEntry(Number(f.source.fullTextRef.slice(8)))
      .message.content.includes(f.quote),
  );
});
