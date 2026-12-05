import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import {
  normalizeWorkCapabilities,
  workCompatibility,
} from "../shared/work-contract.mjs";
import { normalizeDeliveryContract } from "../server/manuscripts.mjs";
import { executionReceipts } from "../server/context-receipts.mjs";
import { taskToolCatalog } from "../server/model-tool-scope.mjs";
import {
  compileWorkContract,
  workPhase,
  workingContract,
} from "../server/work-contract.mjs";
import { reviewScope } from "../server/content-reviews.mjs";
import path from "node:path";
import { queryInventory, saveInventory } from "../server/site-inventory.mjs";

const goal =
  "自主派活，选题并发布一篇新文章，本站三语种，独立审核最终稿，不拉群。";

test("explicit image ownership survives parent cover requirements, restart and the real delegation path", async (t) => {
  for (const media of ["none", "shared", "self"]) {
    const f = controlFixture(t),
      initial = planned(f, "https://another-cms.test");
    const root = f.store.patch("tasks", initial.id, {
      goal: initial.goal + "需要本篇新配图。",
    });
    const assigned = await f.exec(root, "spawn_agent", {
      name: "Author",
      role: "作者",
      task:
        media === "self"
          ? "写稿并交付本篇配图。"
          : "只写稿，不生成图片；主任务负责配图。",
      deliveryContract: {
        work: { kind: "writing", targetLanguage: "en", media },
        outputs: [{ path: "draft.json", language: "en" }],
        languages: ["en"],
        imageRequired: media === "self",
      },
    });
    assert.ok(assigned.taskId, JSON.stringify(assigned));
    let child = f.store.get("tasks", assigned.taskId),
      parent = f.store.get("tasks", root.id);
    assert.equal(child.workContract.media, media);
    assert.equal(child.deliveryContract.imageRequired, media === "self");
    assert.equal(
      parent.artifactWorkflow.imageOwnerTaskId,
      media === "self" ? child.id : parent.id,
    );
    if (media !== "self") {
      assert.equal(f.runtime.editorial.phase(parent), "plan_image");
      assert.equal(
        f.runtime.editorial.next(parent),
        undefined,
        "coordinator must not park on writer while its own image remains unstarted",
      );
      const catalog = taskToolCatalog(
        [...f.runtime.tools.values()],
        f.bot,
        parent,
        undefined,
        "plan_image",
      );
      assert.ok(catalog.active.some((t) => t.name === "spawn_image_agent"));
      assert.ok(
        !catalog.active.some((t) => t.name === "browser_publish_reviewed"),
      );
      f.store.put("mediaJobs", {
        id: "pending-direct-cover",
        taskId: parent.id,
        botId: parent.botId,
        workspace: f.runtime.workspace,
        kind: "image",
        status: "running",
        artifactIds: [],
      });
      const wait = f.runtime.editorial.next(parent);
      assert.equal(wait.tool_calls[0].function.name, "wait_for_media");
      assert.deepEqual(JSON.parse(wait.tool_calls[0].function.arguments), {
        jobIds: ["pending-direct-cover"],
      });
      f.store.patch("mediaJobs", "pending-direct-cover", { status: "unknown" });
      assert.equal(
        f.runtime.editorial.next(parent),
        undefined,
        "unknown image outcome requires a real decision, never a resubmission",
      );
    }
    await f.restart();
    child = f.store.get("tasks", child.id);
    parent = f.store.get("tasks", parent.id);
    assert.equal(child.workContract.media, media);
    assert.equal(
      f.runtime.editorial.imageDelivery(parent).ownerTaskId,
      parent.artifactWorkflow.imageOwnerTaskId,
    );
    assert.equal(f.store.all("groups").length, 0);
    assert.equal(f.store.all("approvals").length, 0);
  }
});

test("explicit false is retained; incompatible media declarations fail before task creation", () => {
  const normalized = normalizeDeliveryContract(
    { work: { kind: "writing", media: "none" }, imageRequired: false },
    process.cwd(),
  );
  assert.equal(normalized.imageRequired, false);
  assert.throws(
    () =>
      normalizeDeliveryContract(
        { work: { kind: "writing", media: "self" }, imageRequired: false },
        process.cwd(),
      ),
    /图片责任/,
  );
});
function planned(f, site = "https://cms-one.test") {
  const task = f.runtime.enqueue({ botId: f.bot.id, goal, siteOrigin: site });
  return f.store.patch("tasks", task.id, {
    publicationPlan: {
      revision: "observed-schema",
      languages: ["zh-Hans", "en", "ja"],
      rootId: task.id,
      siteOrigin: site,
      fields: [{ key: "title" }, { key: "body" }],
    },
  });
}
async function author(f, root, name = "Original author") {
  const result = await f.exec(root, "spawn_agent", {
    name,
    role: "非翻译作者",
    task: "写作并保存 zh.json。",
    deliveryContract: {
      work: { kind: "writing", targetLanguage: "zh-Hans", media: "none" },
      outputs: [
        { path: "zh.json", language: "zh-Hans", bodyPointer: "/zh-Hans/body" },
      ],
      languages: ["zh-Hans"],
    },
  });
  assert.ok(result.taskId, JSON.stringify(result));
  return f.store.get("tasks", result.taskId);
}
async function finish(f, child, language, file) {
  const result = await f.exec(child, "file_write", {
    path: file,
    expectedHash: "",
    content: JSON.stringify({
      [language]: {
        title: "Verified",
        body: "Verified factual text with an observed source.",
      },
      sources: ["https://source.test/text"],
    }),
  });
  assert.ok(result.sha256, JSON.stringify(result));
  const done = await f.exec(child, "submit_work", {
    content: "实际文件已经写入并按当前哈希交付，没有未完成的分工事项。",
    finishTask: true,
  });
  assert.equal(done.completionAllowed, true, JSON.stringify(done));
  // executeCall alone does not run the scheduler's post-response finalizer.
  f.store.patch("tasks", child.id, {
    status: "completed",
    result: done.content,
    completedAt: new Date().toISOString(),
  });
  return result;
}

test("translation routing requires an explicit matching language pair, never a word inside a negative role", () => {
  const work = {
    kind: "translation",
    sourceLanguage: "zh-Hans",
    targetLanguage: "en",
  };
  for (const role of [
    "英文主稿作者（直出英文，非翻译）",
    "简体中文作者（不从英文翻译）",
    "not a translator",
    "多语翻译",
    "translator",
  ])
    assert.equal(workCompatibility({ role }, work).compatible, false, role);
  const profile = normalizeWorkCapabilities({
    kinds: ["translation"],
    translationPairs: [
      { from: "en", to: "ja" },
      { from: "zh-CN", to: "en" },
    ],
  });
  assert.equal(
    workCompatibility({ workCapabilities: profile }, work).compatible,
    true,
  );
  assert.equal(
    workCompatibility(
      { workCapabilities: profile },
      { ...work, targetLanguage: "ja" },
    ).compatible,
    false,
  );
  assert.equal(
    workCompatibility(
      { workCapabilities: profile },
      { ...work, sourceLanguage: "en", targetLanguage: "zh-Hans" },
    ).compatible,
    false,
  );
});

test("actual member discovery and dispatch agree on work suitability and undeclared legacy capabilities", async (t) => {
  const f = controlFixture(t),
    root = planned(f);
  const legacy = f.runtime.saveBot({
    name: "English writer",
    role: "Not a translator",
  });
  const writer = f.runtime.saveBot({
    name: "Declared writer",
    workCapabilities: { kinds: ["writing"], languages: ["en"] },
  });
  const work = { kind: "writing", targetLanguage: "en", media: "none" };
  const members = await f.exec(root, "list_bots", { work });
  const unknown = members.find((b) => b.id === legacy.id),
    match = members.find((b) => b.id === writer.id);
  assert.equal(unknown.scopeAllowed, true);
  assert.equal(unknown.canDelegate, false);
  assert.equal(unknown.capabilityStatus, "unknown");
  assert.equal(match.canDelegate, true);
  assert.deepEqual(match.workCapabilities.kinds, ["writing"]);
  const args = {
    task: "Write English text in en.json; no images.",
    taskType: "work",
    waitForResult: false,
    deliveryContract: { work, outputs: [{ path: "en.json", language: "en" }] },
  };
  assert.match(
    (await f.exec(root, "delegate_task", { ...args, botId: legacy.id })).error,
    /capability-not-declared/,
  );
  assert.ok(
    (await f.exec(root, "delegate_task", { ...args, botId: writer.id })).taskId,
  );
  const unavailable = await f.exec(root, "list_bots", {
    work: { kind: "translation", sourceLanguage: "en", targetLanguage: "ja" },
  });
  assert.equal(unavailable.find((b) => b.id === writer.id).canDelegate, false);
  assert.equal(f.store.get("bots", legacy.id).workCapabilities, undefined);
});

test("a workspace owner declares an existing member's capabilities and dispatches without cloning, permissions changes or cross-owner edits", async (t) => {
  const f = controlFixture(t);
  f.bot = f.runtime.saveBot({ name: "Owner A", botKind: "main" });
  await f.runtime.botWorkspaces.setDirectory(
    f.bot.botWorkspaceId,
    path.join(f.directory, "owner-a"),
  );
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "为已有成员声明能力并派活写作，不拉群",
  });
  const member = f.runtime.saveBot({
    name: "Legacy writer",
    botKind: "member",
    botWorkspaceId: f.bot.botWorkspaceId,
    role: "Writer",
    instructions: "Preserve this role",
    permissions: { files: true, browser: "deny" },
  });
  const other = f.runtime.saveBot({ name: "Owner B", botKind: "main" });
  const foreign = f.runtime.saveBot({
    name: "Foreign writer",
    botKind: "member",
    botWorkspaceId: other.botWorkspaceId,
  });
  const capability = { kinds: ["writing"], languages: ["en"] };
  const permitted = [...f.runtime.tools.values()].filter((tool) =>
    f.runtime.groups.available(tool, f.bot, root),
  );
  for (const phase of ["assign", "plan_site", "plan_dispatch", "review"]) {
    const catalog = taskToolCatalog(
      permitted,
      f.bot,
      root,
      () => [member],
      phase,
    );
    assert.ok(
      catalog.active.some((tool) => tool.name === "set_bot_capabilities"),
      phase,
    );
  }
  const before = f.store.get("bots", member.id),
    count = f.store.all("bots").length;
  const roster = await f.exec(root, "list_bots", {
    scope: "all",
    work: { kind: "writing", targetLanguage: "en" },
  });
  assert.equal(roster.find((b) => b.id === member.id).canSetCapabilities, true);
  assert.equal(
    roster.find((b) => b.id === foreign.id).canSetCapabilities,
    false,
  );
  const updated = await f.exec(root, "set_bot_capabilities", {
    botId: member.id,
    workCapabilities: capability,
  });
  assert.equal(updated.botId, member.id, JSON.stringify(updated));
  const after = f.store.get("bots", member.id);
  for (const key of [
    "permissions",
    "model",
    "modelConnectionId",
    "instructions",
    "role",
    "teamManagement",
    "botWorkspaceId",
  ])
    assert.deepEqual(after[key], before[key], key);
  assert.equal(f.store.all("bots").length, count);
  const work = { kind: "writing", targetLanguage: "en", media: "none" };
  assert.equal(
    (await f.exec(root, "list_bots", { work })).find((b) => b.id === member.id)
      .canDelegate,
    true,
  );
  const assigned = await f.exec(root, "delegate_task", {
    botId: member.id,
    task: "Write English text in draft.json.",
    taskType: "work",
    waitForResult: false,
    deliveryContract: {
      work,
      outputs: [{ path: "draft.json", language: "en" }],
    },
  });
  assert.ok(assigned.taskId, JSON.stringify(assigned));
  const contract = f.store.get("tasks", assigned.taskId).workContract;
  for (const botId of [f.bot.id, other.id, foreign.id])
    assert.match(
      (
        await f.exec(root, "set_bot_capabilities", {
          botId,
          workCapabilities: capability,
        })
      ).error,
      /只能声明/,
    );
  const child = f.store.get("tasks", assigned.taskId);
  assert.ok(
    (
      await f.exec(child, "set_bot_capabilities", {
        botId: member.id,
        workCapabilities: capability,
      })
    ).error,
  );
  await f.exec(root, "set_bot_capabilities", {
    botId: member.id,
    workCapabilities: { kinds: ["writing"], languages: ["en", "fr"] },
  });
  assert.deepEqual(
    f.store.get("tasks", assigned.taskId).workContract,
    contract,
  );
  await f.restart();
  assert.deepEqual(f.store.get("bots", member.id).workCapabilities.languages, [
    "en-Latn",
    "fr-Latn",
  ]);
  assert.equal(f.store.all("groups").length, 0);
});

test("conflicting delivery contracts fail before work creation; normalization preserves language and media ownership", async (t) => {
  const f = controlFixture(t),
    root = planned(f);
  const before = f.store.all("tasks").length;
  const result = await f.exec(root, "spawn_agent", {
    name: "Conflict",
    role: "作者",
    task: "只写稿，不生成图片。",
    deliveryContract: {
      work: { kind: "writing", media: "self" },
      outputs: [{ path: "draft.json" }],
    },
  });
  assert.match(result.error, /冲突/);
  assert.equal(f.store.all("tasks").length, before);
  assert.equal(f.store.all("agents").length, 0);
  assert.throws(
    () =>
      normalizeDeliveryContract(
        {
          work: {
            kind: "translation",
            sourceLanguage: "zh-Hans",
            targetLanguage: "en",
          },
          outputs: [{ path: "ja.json", language: "ja" }],
          languages: ["en"],
        },
        f.runtime.workspace,
      ),
    /目标语言/,
  );
  assert.throws(
    () =>
      normalizeDeliveryContract(
        { work: { kind: "writing", media: "shared" }, imageRequired: true },
        f.runtime.workspace,
      ),
    /责任/,
  );
});

test("actual native translation assignment uses a compatible member or a clean scoped worker and pins original source", async (t) => {
  const f = controlFixture(t),
    root = planned(f);
  f.runtime.saveBot({
    id: f.bot.id,
    instructions:
      "Coordinator persona: write original English, 1400–2000 words, never translate.",
  });
  const wrong = f.runtime.saveBot({
    name: "Original English",
    role: "主稿作者（非翻译）",
    instructions: "Not a translator. 1400–2000 words.",
  });
  const otherPair = f.runtime.saveBot({
    name: "English to Japanese",
    workCapabilities: {
      kinds: ["translation"],
      translationPairs: [{ from: "en", to: "ja" }],
    },
  });
  const a = await author(f, root),
    source = await finish(f, a, "zh-Hans", "zh.json");
  f.runtime.agents.collect(f.store.get("tasks", a.id), root.id);
  let fresh = f.store.get("tasks", root.id);
  assert.equal(fresh.artifactWorkflow.primaryTaskId, a.id);
  let next = f.runtime.publicationPlans.translation(fresh);
  assert.equal(next.name, "spawn_agent");
  assert.deepEqual(next.args.artifactIds, [source.id]);
  assert.equal(next.args.deliveryContract.work.sourceLanguage, "zh-Hans");
  const suitable = f.runtime.saveBot({
    name: "Chinese to English",
    workCapabilities: {
      kinds: ["translation"],
      translationPairs: [{ from: "zh-Hans", to: "en" }],
    },
  });
  next = f.runtime.publicationPlans.translation(fresh);
  assert.equal(next.name, "delegate_task");
  assert.equal(next.args.botId, suitable.id);
  const delegated = await f.exec(fresh, next.name, next.args);
  assert.ok(delegated.taskId, JSON.stringify(delegated));
  const en = f.store.get("tasks", delegated.taskId);
  await finish(f, en, "en", "translation-en.json");
  f.runtime.agents.collect(f.store.get("tasks", en.id), root.id);
  await f.restart();
  fresh = f.store.get("tasks", root.id);
  next = f.runtime.publicationPlans.translation(fresh);
  assert.equal(
    next.name,
    "spawn_agent",
    "en→ja cannot translate the primary Chinese source",
  );
  assert.deepEqual(
    next.args.artifactIds,
    [source.id],
    "the completed English translation never steals source ownership",
  );
  const created = await f.exec(fresh, next.name, next.args);
  assert.ok(created.taskId, JSON.stringify(created));
  const ja = f.store.get("tasks", created.taskId);
  assert.equal(ja.workContract.kind, "translation");
  assert.equal(ja.workContract.inputs[0].sha256, source.sha256);
  assert.doesNotMatch(
    f.runtime.getBot(ja.botId).instructions,
    /1400|never translate/,
  );
  assert.equal(f.store.get("bots", wrong.id).instructions, wrong.instructions);
  assert.equal(
    f.store.get("bots", otherPair.id).workCapabilities.translationPairs[0].from,
    "en-Latn",
  );
});

test("single-edition author hands off to translation despite seven-edition schema prose and omitted language list", async (t) => {
  const f = controlFixture(t, {
    complete: () => {
      throw Error("No paid model in regression");
    },
  });
  const initial = planned(f);
  const root = f.store.patch("tasks", initial.id, {
    publicationPlan: {
      ...initial.publicationPlan,
      languages: ["zh-Hans", "en", "ja", "fr", "de", "es", "ru"],
    },
  });
  const assigned = await f.exec(root, "spawn_agent", {
    name: "Scoped Chinese author",
    role: "作者",
    task: "只写简体中文原稿，不翻译，不生成配图。字段 slug：全站七语种共用。",
    deliveryContract: {
      work: {
        kind: "writing",
        sourceLanguage: "zh-Hans",
        targetLanguage: "zh-Hans",
        media: "none",
      },
      outputs: [{ path: "article.zh.json", language: "zh-Hans" }],
      imageRequired: false,
    },
  });
  assert.ok(assigned.taskId, JSON.stringify(assigned));
  const child = f.store.get("tasks", assigned.taskId);
  assert.deepEqual(child.workContract.languages, ["zh-Hans"]);
  assert.deepEqual(child.deliveryContract.languages, ["zh-Hans"]);
  const source = await finish(f, child, "zh-Hans", "article.zh.json");
  f.runtime.agents.collect(f.store.get("tasks", child.id), root.id);
  await f.restart();
  const main = f.store.get("tasks", root.id);
  const next = f.runtime.publicationPlans.translation(main);
  assert.equal(next.args.deliveryContract.work.sourceLanguage, "zh-Hans");
  assert.equal(next.args.deliveryContract.work.targetLanguage, "en");
  assert.deepEqual(next.args.artifactIds, [source.id]);
  const dispatched = await f.exec(main, next.name, next.args);
  assert.ok(dispatched.taskId, JSON.stringify(dispatched));
  const translator = f.store.get("tasks", dispatched.taskId);
  assert.equal(translator.workContract.inputs[0].sha256, source.sha256);
  assert.equal(main.publicationPlan.languages.length, 7);
  assert.equal(f.store.all("contentReviews").length, 0);
  assert.equal(f.store.all("groups").length, 0);
  assert.equal(f.store.all("approvals").length, 0);
});

test("partial language deliveries are collected and parked across restart with zero coordinator model calls", async (t) => {
  let modelCalls = 0;
  const f = controlFixture(t, {
    complete: async () => {
      modelCalls++;
      throw Error("No model decision is needed");
    },
  });
  const root = planned(f),
    a = await author(f, root);
  await finish(f, a, "zh-Hans", "zh.json");
  f.runtime.agents.collect(f.store.get("tasks", a.id), root.id);
  await f.runtime.run(root.id, new AbortController().signal);
  let main = f.store.get("tasks", root.id);
  assert.equal(main.status, "waiting_children", main.error);
  assert.equal(modelCalls, 0);
  const translations = f.runtime.publicationPlans
    .children(main)
    .filter((c) => c.workContract?.kind === "translation");
  assert.equal(translations.length, 2);
  const en = translations.find(
    (c) => c.workContract.targetLanguage === "en-Latn",
  );
  await finish(f, f.store.get("tasks", en.id), "en", "translation-en.json");
  await f.restart();
  await f.runtime.run(root.id, new AbortController().signal);
  main = f.store.get("tasks", root.id);
  assert.equal(main.status, "waiting_children", main.error);
  assert.equal(modelCalls, 0);
  assert.equal(f.store.get("tasks", en.id).agentResultCollected, true);
  assert.equal(
    f.runtime.publicationPlans.children(main).length,
    3,
    "no duplicate workers",
  );
  const ja = translations.find((c) => c.id !== en.id);
  f.store.patch("tasks", ja.id, { status: "paused", pauseReason: "user" });
  assert.equal(
    f.runtime.editorial.waitForAuthor(f.store.get("tasks", root.id)),
    undefined,
    "a real blocker is a decision, not an internal wait",
  );
});

test("research can run before CMS discovery but writing and publication cannot guess the schema", async (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal,
    siteOrigin: "https://another-cms.test",
  });
  const research = await f.exec(root, "spawn_agent", {
    name: "Research",
    role: "研究员",
    task: "查重选题，交付 facts.json，包含来源和事实。",
    deliveryContract: {
      work: { kind: "research" },
      outputs: [{ path: "facts.json" }],
    },
  });
  assert.ok(research.taskId, JSON.stringify(research));
  assert.equal(
    f.runtime.editorial.phase(f.store.get("tasks", root.id)),
    "plan_site",
  );
  const denied = await f.exec(root, "spawn_agent", {
    name: "Writer",
    role: "作者",
    task: "写入稿件",
    deliveryContract: {
      work: { kind: "writing" },
      outputs: [{ path: "draft.json" }],
    },
  });
  assert.match(denied.error, /字段/);
  const discovered = f.store.patch("tasks", root.id, {
    publicationPlan: {
      revision: "new-cms",
      languages: ["en", "ja", "fr"],
      fields: [{ key: "title" }, { key: "body" }],
    },
  });
  assert.equal(f.runtime.editorial.phase(discovered), "plan_research");
  assert.equal(
    f.runtime.editorial.next(discovered).tool_calls[0].function.name,
    "wait_for_tasks",
  );
  const unrelated = planned(f, "https://unrelated-cms.test");
  assert.equal(f.runtime.editorial.researchPending(unrelated).length, 0);
  assert.equal(f.store.all("groups").length, 0);
});

test("typed work also supports software deliverables, and stage context follows committed outputs rather than counters", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const spawned = await f.exec(root, "spawn_agent", {
    name: "Developer",
    role: "软件开发",
    task: "创建轻量计数器 index.html",
    deliveryContract: {
      work: { kind: "development" },
      outputs: [{ path: "index.html" }],
    },
  });
  const child = f.store.get("tasks", spawned.taskId);
  assert.equal(workPhase(child), "implement");
  assert.equal(
    workPhase({ ...child, deliveryFlow: { queries: 9999 } }),
    "implement",
  );
  const file = await f.exec(child, "file_write", {
    path: "index.html",
    expectedHash: "",
    content:
      '<button onclick="this.textContent=Number(this.textContent)+1">0</button>',
  });
  assert.ok(file.sha256, JSON.stringify(file));
  assert.equal(
    workPhase(child, f.runtime.latestTaskArtifacts(child.id)),
    "deliver",
  );
  assert.equal(
    workPhase(
      { ...child, followsTaskId: "previous" },
      f.runtime.latestTaskArtifacts(child.id),
    ),
    "revise",
  );
});

test("stage projection archives old inventory hits only after draft commit, keeping exact versions, pagination and failures", () => {
  const hits = Array.from({ length: 200 }, (_, i) => ({
    title: `Old story ${i}`,
    url: `https://site.test/stories/${i}`,
  }));
  const protocol = [];
  let seq = 0;
  function exchange(name, args, result) {
    const id = `call-${++seq}`;
    protocol.push(
      {
        role: "assistant",
        _contextId: seq * 2,
        tool_calls: [
          {
            id,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
        reasoning_content: "old reasoning ".repeat(100),
      },
      {
        role: "tool",
        _contextId: seq * 2 + 1,
        _toolName: name,
        tool_call_id: id,
        content: JSON.stringify(result),
      },
    );
  }
  exchange(
    "web_inventory",
    { query: "topic", offset: 0 },
    {
      inventoryId: "own-index",
      sourceHash: "a".repeat(64),
      sourceComplete: false,
      wholeSiteCoverageVerified: false,
      total: 300,
      nextOffset: 200,
      entries: hits,
    },
  );
  exchange(
    "web_read",
    { url: "https://source.test/missing" },
    { error: "source missing", status: 404 },
  );
  const finalBody = "Final complete text. ".repeat(100);
  exchange(
    "file_read",
    { path: "draft.json" },
    { path: "draft.json", sha256: "b".repeat(64), content: finalBody },
  );
  exchange(
    "file_read",
    { path: "metadata.json" },
    { path: "metadata.json", sha256: "c".repeat(64), content: "metadata" },
  );
  const before = JSON.stringify(protocol);
  const project = (stage) =>
    executionReceipts(protocol, 1, process.cwd(), false, true, "task", stage)
      .map((m) => m.content || "")
      .join("\n");
  assert.ok(project("research_draft").includes("Old story 199"));
  const compact = project("deliver");
  assert.ok(!compact.includes("Old story 199"));
  assert.ok(compact.includes('"nextOffset":200'));
  assert.ok(compact.includes('"wholeSiteCoverageVerified":false'));
  assert.ok(compact.includes("source missing"));
  assert.ok(compact.includes(finalBody));
  assert.ok(compact.includes("context:3"));
  assert.equal(
    JSON.stringify(protocol),
    before,
    "raw sources remain recoverable",
  );
  assert.ok(
    project("review").includes("Old story 199"),
    "reviewer evidence is not replaced by writer-stage receipts",
  );
});

test("a committed stage requires the assigned language and pointer and reads only this worker's latest output", async (t) => {
  const f = controlFixture(t),
    root = planned(f),
    a = await author(f, root);
  const write = await f.exec(a, "file_write", {
    path: "zh.json",
    expectedHash: "",
    content: JSON.stringify({
      "zh-Hans": {
        title: "Original",
        body: "Verified original content for the assigned language.",
      },
    }),
  });
  assert.ok(write.sha256, JSON.stringify(write));
  const foreign = f.root();
  f.store.put("artifacts", {
    ...f.store.get("artifacts", write.id),
    id: "foreign",
    taskId: foreign.id,
    sha256: "f".repeat(64),
  });
  const originalAll = f.store.all.bind(f.store);
  f.store.all = (kind) => {
    assert.ok(
      !["tasks", "artifacts", "mediaJobs"].includes(kind),
      "phase lookup must not scan global histories",
    );
    return originalAll(kind);
  };
  let artifacts;
  try {
    artifacts = f.runtime.workArtifacts(a);
  } finally {
    f.store.all = originalAll;
  }
  assert.deepEqual(
    artifacts.map((x) => x.id),
    [write.id],
  );
  assert.equal(workPhase(a, artifacts), "deliver");
  if (process.platform === "win32") {
    const differentlyCased = artifacts.map((v) => ({
      ...v,
      path: v.path.toUpperCase(),
    }));
    assert.equal(
      workPhase(a, differentlyCased),
      "deliver",
      "Windows path case does not create a different output",
    );
    f.store.patch("artifacts", write.id, { path: "ZH.json" });
    assert.equal(f.runtime.workArtifacts(a)[0].id, write.id);
  }
  for (const change of [
    { language: "en" },
    { pointer: "/zh-Hans/summary" },
    { nonempty: false },
  ]) {
    const wrong = artifacts.map((v) => ({
      ...v,
      manuscriptBodies: v.manuscriptBodies.map((b) => ({ ...b, ...change })),
    }));
    assert.equal(workPhase(a, wrong), "research_draft", JSON.stringify(change));
  }
  const changed = await f.exec(a, "file_write", {
    path: "zh.json",
    expectedHash: write.sha256,
    content: JSON.stringify({ "zh-Hans": { body: "" } }),
  });
  assert.ok(changed.sha256, JSON.stringify(changed));
  assert.equal(
    workPhase(a, f.runtime.workArtifacts(a)),
    "research_draft",
    "an older complete output cannot mask a newer empty output",
  );
});

test("current contract views safely retain external inputs, distinguish workspaces and keep formal reviews pinned", () => {
  const workspace = path.resolve("test-output/contract-a");
  const original = {
    id: "old",
    taskId: "author",
    path: "article.json",
    workspace,
    sha256: "a".repeat(64),
  };
  const external = {
    id: "external",
    external: true,
    url: "https://source.test/article",
  };
  const contract = compileWorkContract({
    taskId: "child",
    botId: "writer",
    delivery: { work: { kind: "writing" }, outputs: [] },
    inputs: [external, original],
  });
  const task = { id: "child", workspace, workContract: contract };
  const foreign = {
    ...original,
    id: "foreign",
    workspace: path.resolve("test-output/contract-b"),
    sha256: "f".repeat(64),
  };
  assert.equal(
    workingContract(task, [external, foreign]).inputs[1].sha256,
    original.sha256,
  );
  assert.equal(workingContract(task).inputs[0].url, external.url);
  const updated = { ...original, id: "current", sha256: "b".repeat(64) };
  assert.equal(
    workingContract(task, [external, foreign, updated]).inputs[1].sha256,
    updated.sha256,
  );
  assert.equal(
    task.workContract.inputs[1].sha256,
    original.sha256,
    "assignment snapshot remains immutable",
  );
  const review = { ...task, workContract: { ...contract, kind: "review" } };
  assert.equal(
    workingContract(review, [updated]),
    review.workContract,
    "a review may not silently sign later bytes",
  );
});

test("research failure yields a decision instead of an automatic wait, and new reviewer selection uses declared capability", async (t) => {
  const f = controlFixture(t),
    root = planned(f);
  const children = [];
  for (const name of ["One", "Two"]) {
    const result = await f.exec(root, "spawn_agent", {
      name,
      role: "Research",
      task: `查证事实并保存 ${name}.json`,
      deliveryContract: {
        work: { kind: "research" },
        outputs: [{ path: `${name}.json` }],
      },
    });
    assert.ok(result.taskId, JSON.stringify(result));
    children.push(result.taskId);
  }
  assert.equal(f.runtime.editorial.researchPending(root).length, 2);
  for (const status of [
    "failed",
    "paused",
    "waiting_user",
    "waiting_approval",
    "needs_attention",
    "cancelled",
  ]) {
    f.store.patch("tasks", children[0], { status });
    assert.equal(f.runtime.editorial.researchPending(root).length, 0, status);
    assert.equal(f.runtime.editorial.phase(root), "research_blocked", status);
    assert.equal(f.runtime.editorial.next(root), undefined, status);
  }
  const wrong = await f.exec(root, "create_bot", {
    name: "Not a reviewer",
    role: "作者，非审核",
  });
  assert.ok(wrong.botId, JSON.stringify(wrong));
  const args = {
    author: { botId: "original-author" },
    artifact: { path: "review.json", sha256: "a".repeat(64) },
  };
  assert.equal(f.runtime.editorial.reviewArguments(root, args), undefined);
  assert.throws(
    () =>
      reviewScope(
        f.runtime,
        { task: root, bot: f.bot },
        undefined,
        wrong.botId,
      ),
    /工作能力/,
  );
  const good = await f.exec(root, "create_bot", {
    name: "Quality",
    role: "质量负责人",
    workCapabilities: { kinds: ["review"] },
  });
  assert.equal(
    f.runtime.editorial.reviewArguments(root, args).reviewerId,
    good.botId,
  );
  assert.equal(
    reviewScope(f.runtime, { task: root, bot: f.bot }, undefined, good.botId)
      .reviewerId,
    good.botId,
  );
});

test("a revision is born with its contract, and a translator receives the new source without changing the original assignment", async (t) => {
  const f = controlFixture(t),
    root = planned(f),
    a = await author(f, root);
  const original = await finish(f, a, "zh-Hans", "zh.json");
  f.runtime.agents.collect(f.store.get("tasks", a.id), root.id);
  const initial = f.runtime.publicationPlans.translation(
    f.store.get("tasks", root.id),
  );
  const translated = await f.exec(root, initial.name, initial.args);
  assert.ok(translated.taskId, JSON.stringify(translated));
  const revision = await f.exec(root, "send_task_message", {
    taskId: a.id,
    content: "修正正文中的一个事实，保留原文件、语种、来源及其他部分。",
  });
  assert.ok(revision.taskId, JSON.stringify(revision));
  const nextAuthor = f.store.get("tasks", revision.taskId);
  assert.equal(nextAuthor.workContract.kind, "writing");
  assert.deepEqual(nextAuthor.workContract.outputs, a.workContract.outputs);
  assert.equal(
    workPhase(nextAuthor, f.runtime.workArtifacts(nextAuthor)),
    "revise",
    "an inherited committed draft is already in revision before its first edit",
  );
  const otherWorkspace = {
    ...nextAuthor,
    workContract: {
      ...nextAuthor.workContract,
      inputs: nextAuthor.workContract.inputs.map((a) => ({
        ...a,
        workspace: path.resolve("test-output/unrelated-workspace"),
      })),
    },
  };
  assert.equal(
    workPhase(otherWorkspace),
    "research_draft",
    "same-named input in another workspace is not an inherited output",
  );
  assert.equal(
    nextAuthor.workContract.inputs.find((v) => v.path === "zh.json").sha256,
    original.sha256,
  );
  const changed = await f.exec(nextAuthor, "file_write", {
    path: "zh.json",
    expectedHash: original.sha256,
    content: JSON.stringify({
      "zh-Hans": {
        title: "Verified correction",
        body: "Corrected factual source content with its verified provenance.",
      },
      sources: ["https://source.test/text"],
    }),
  });
  assert.ok(changed.sha256, JSON.stringify(changed));
  const submitted = await f.exec(nextAuthor, "submit_work", {
    finishTask: true,
    content: "具体事实已修订，现交付已保存的当前文件版本。",
  });
  assert.equal(submitted.completionAllowed, true, JSON.stringify(submitted));
  f.store.patch("tasks", nextAuthor.id, { status: "completed" });
  f.runtime.agents.collect(f.store.get("tasks", nextAuthor.id), root.id);
  await f.restart();
  const update = f.runtime.publicationPlans.translation(
    f.store.get("tasks", root.id),
  );
  assert.equal(update.name, "send_task_message");
  assert.equal(update.args.taskId, translated.taskId);
  assert.deepEqual(update.args.artifactIds, [changed.id]);
  const sent = await f.exec(root, update.name, update.args);
  assert.equal(sent.delivered, true, JSON.stringify(sent));
  f.runtime.team.consume(f.store.get("tasks", translated.taskId));
  const worker = f.store.get("tasks", translated.taskId);
  assert.equal(worker.workContract.inputs[0].sha256, original.sha256);
  assert.equal(
    workingContract(worker, f.runtime.handoffInputs(worker)).inputs[0].sha256,
    changed.sha256,
  );
});

test("a replacement owns the primary manuscript and only declared bodies qualify as delivered languages", async (t) => {
  const f = controlFixture(t),
    root = planned(f),
    old = await author(f, root);
  f.store.patch("tasks", old.id, { status: "cancelled" });
  const replacement = await author(
    f,
    f.store.get("tasks", root.id),
    "Replacement author",
  );
  assert.equal(
    f.store.get("tasks", root.id).artifactWorkflow.primaryTaskId,
    replacement.id,
  );
  const file = await f.exec(replacement, "file_write", {
    path: "zh.json",
    expectedHash: "",
    content: JSON.stringify({
      en: { body: "Incidental translated version comes first in JSON." },
      "zh-Hans": {
        title: "Original",
        body: "The declared primary language remains the source.",
      },
      sources: ["https://source.test/text"],
    }),
  });
  assert.ok(file.sha256, JSON.stringify(file));
  f.store.patch("tasks", replacement.id, { status: "completed" });
  f.runtime.agents.collect(f.store.get("tasks", replacement.id), root.id);
  await f.restart();
  const next = f.runtime.publicationPlans.translation(
    f.store.get("tasks", root.id),
  );
  assert.equal(next.args.deliveryContract.work.sourceLanguage, "zh-Hans");
  assert.equal(
    next.args.deliveryContract.work.targetLanguage,
    "en",
    "incidental undeclared content must not masquerade as a handed-off translation",
  );
  assert.deepEqual(next.args.artifactIds, [file.id]);
});

test("restart does not force the new assignment protocol onto an already persisted v2 task", async (t) => {
  const f = controlFixture(t),
    root = planned(f);
  f.store.patch("tasks", root.id, { workProtocol: undefined });
  await f.restart();
  const old = f.store.get("tasks", root.id);
  assert.equal(old.executionVersion, 2);
  assert.equal(old.workProtocol, undefined);
  const previousWire = {
    name: "Legacy author",
    role: "文章作者",
    task: "自主写作并保存 article.json。",
    deliveryContract: {
      outputs: [{ path: "article.json", language: "en" }],
      languages: ["en"],
    },
  };
  const continued = await f.exec(old, "spawn_agent", previousWire);
  assert.ok(continued.taskId, JSON.stringify(continued));
  const fresh = planned(f);
  assert.equal(fresh.workProtocol, 1);
  const denied = await f.exec(fresh, "spawn_agent", previousWire);
  assert.equal(denied.notExecuted, true);
  assert.match(denied.error, /结构化任务约定/);
});

test("delivery projection retains the actual inventory tool's version, hit count and pagination", (t) => {
  const f = controlFixture(t),
    task = f.root();
  const inventory = saveInventory(
    f.runtime,
    task,
    {
      status: 200,
      url: "https://inventory.test/sitemap.xml",
      contentHash: "d".repeat(64),
      sitemapIndexRef: "sitemap:actual",
    },
    Array.from(
      { length: 100 },
      (_, i) => `https://inventory.test/en/stories/topic-${i}`,
    ),
    "<urlset />",
  );
  const args = {
    inventoryId: inventory.inventoryId,
    query: "topic",
    limit: 20,
  };
  const result = queryInventory(f.runtime, task, args);
  const protocol = [
    {
      role: "assistant",
      _contextId: 1,
      tool_calls: [
        {
          id: "lookup",
          type: "function",
          function: { name: "web_inventory", arguments: JSON.stringify(args) },
        },
      ],
    },
    {
      role: "tool",
      _contextId: 2,
      _toolName: "web_inventory",
      tool_call_id: "lookup",
      content: JSON.stringify(result),
    },
    { role: "assistant", _contextId: 3, content: "已写入本轮稿件。" },
  ];
  const projected = executionReceipts(
    protocol,
    0,
    f.runtime.workspace,
    false,
    true,
    task.id,
    "deliver",
  )
    .map((m) => m.content || "")
    .join("\n");
  assert.ok(projected.includes('"contentHash":"' + result.contentHash + '"'));
  assert.ok(projected.includes('"matchingPaths":100'));
  assert.ok(projected.includes('"sourceKind":"urlset"'));
  assert.ok(projected.includes('"sourceComplete":true'));
  assert.ok(projected.includes('"wholeSiteCoverageVerified":false'));
  assert.ok(projected.includes('"nextOffset":20'));
  assert.ok(projected.includes('"historyRef":"sitemap:actual"'));
  assert.ok(projected.includes(result.sourceUrl));
  assert.ok(!projected.includes('"results"'));
  assert.equal(
    result.results.length,
    20,
    "the actual source result is not mutated",
  );
});
