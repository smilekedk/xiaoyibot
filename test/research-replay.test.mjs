import assert from "node:assert/strict";
import test from "node:test";
import { controlFixture } from "./control-fixture.mjs";
import { taskToolCatalog } from "../server/model-tool-scope.mjs";
import {
  executionReceipts,
  retainedHistoryResults,
} from "../server/context-receipts.mjs";
import { verifiedDraftShape } from "../server/work-instructions.mjs";
import { sitemapIndex, webReadContextView } from "../server/web-read-view.mjs";

test("paginated history stays available across subsequent turns without keeping duplicate covered ranges", () => {
  const protocol = [];
  const add = (name, result) => {
    const id = String(protocol.length + 1);
    protocol.push(
      {
        role: "assistant",
        _contextId: +id,
        tool_calls: [
          {
            id,
            function: { name, arguments: "{}" },
          },
        ],
      },
      {
        role: "tool",
        _toolName: name,
        _contextId: +id + 1,
        tool_call_id: id,
        content: JSON.stringify(result),
      },
    );
    return protocol.at(-1);
  };
  const source =
    "a".repeat(1500) +
    "FIRST_PAGE_EVIDENCE" +
    "b".repeat(1500) +
    "SECOND_PAGE_EVIDENCE" +
    "c".repeat(700);
  const page = (ref, start, end, text = source) =>
    add("history_read", {
      ref,
      totalChars: text.length,
      offset: start,
      content: text.slice(start, end),
      nextOffset: end < text.length ? end : null,
    });
  const cold = page("context:100", 0, source.length);
  const oldFirst = page("context:200", 0, 2000);
  const second = page("context:200", 2000, source.length);
  const first = page("context:200", 0, 2000);
  const subset = page("context:200", 0, 1000);
  const other = page("context:300", 0, 1000);
  for (let i = 0; i < 8; i++) add("file_list", { total: i });
  const frozen = JSON.stringify(protocol);
  const retained = retainedHistoryResults(protocol);
  assert.deepEqual(retained, new Set([second, first, other]));
  assert(
    !retained.has(cold) && !retained.has(oldFirst) && !retained.has(subset),
  );
  for (const [coordinator, editor] of [
    [true, false],
    [false, true],
    [false, false],
  ]) {
    const wire = JSON.stringify(
      executionReceipts(protocol, 1, undefined, coordinator, editor),
    );
    assert(wire.includes("FIRST_PAGE_EVIDENCE"));
    assert(wire.includes("SECOND_PAGE_EVIDENCE"));
    assert(wire.includes("context:200"));
  }
  assert.equal(JSON.stringify(protocol), frozen);
  const changed = page("context:300", 0, 1000, "DIFFERENT".repeat(200));
  assert(retainedHistoryResults(protocol).has(changed));
  assert(
    retainedHistoryResults(protocol).has(other),
    "different evidence must not be merged merely by offsets",
  );
  add("history_read", { ref: "context:400", error: "permission denied" });
  add("history_read", null);
  assert(retainedHistoryResults(protocol).has(first));
});

test("verified draft hints carry field names only within the private site and workspace", (t) => {
  const f = controlFixture(t),
    prior = f.root(),
    next = f.root(),
    origin = "https://site.example",
    sha = "a".repeat(64);
  const binding = {
    knowledgeContext: { siteOrigin: origin },
    botWorkspaceId: "owned",
    conversationId: "bot:" + f.bot.id,
  };
  f.store.patch("tasks", prior.id, {
    ...binding,
    status: "completed",
    publicationVerification: { passed: true, callId: "verification" },
    publicationSubmissions: {
      one: {
        state: "responded",
        origin,
        verificationCallId: "verification",
        verifiedPublicUrls: [origin + "/previous-private-topic"],
      },
    },
  });
  f.store.saveCall({
    id: "verification",
    taskId: prior.id,
    status: "done",
    name: "web_verify_publication",
    args: { pages: [{ sha256: sha }] },
  });
  const fill = {
    id: "fill",
    taskId: prior.id,
    status: "done",
    name: "browser_fill_from_file",
    args: {
      sha256: sha,
      fields: [
        { target: "#previous-private-topic", pointer: "/en/title" },
        { target: "#body", pointer: "/body/en", format: "markdown_sections" },
        { target: "#localized", pointer: "/zh-cn:seoDescription" },
        { target: "#password", pointer: "/password" },
      ],
    },
    result: JSON.stringify({ status: "completed" }),
  };
  f.store.saveCall(fill);
  const root = { ...next, ...binding, goal: "写作并发布一篇文章" };
  const hint = verifiedDraftShape(f.store, root);
  assert.match(hint, /\/en\/title/);
  assert.match(hint, /\/body\/en/);
  assert.match(hint, /\/zh-cn:seoDescription/);
  assert.match(hint, /以 ## 分节/);
  for (const secret of ["previous-private-topic", "password", origin])
    assert.ok(!hint.includes(secret));
  // Native private tasks persist an empty groupId, while older records omit it.
  f.store.patch("tasks", prior.id, {
    knowledgeContext: { siteOrigin: origin, groupId: "" },
  });
  assert.equal(verifiedDraftShape(f.store, root), hint);
  f.store.patch("tasks", prior.id, {
    knowledgeContext: { siteOrigin: origin, groupId: null },
  });
  assert.equal(verifiedDraftShape(f.store, root), hint);
  f.store.patch("tasks", prior.id, {
    knowledgeContext: { siteOrigin: origin, groupId: "another-group" },
  });
  assert.equal(verifiedDraftShape(f.store, root), "");
  f.store.patch("tasks", prior.id, {
    knowledgeContext: { siteOrigin: origin, groupId: "" },
  });
  for (const other of [
    { botWorkspaceId: "other" },
    { knowledgeContext: { siteOrigin: "https://other.example" } },
    { conversationId: "group:else" },
    { contentReviewRequestId: "review" },
    { steps: 1 },
  ])
    assert.equal(verifiedDraftShape(f.store, { ...root, ...other }), "");
  f.store.saveCall({ ...fill, result: JSON.stringify({ status: "partial" }) });
  assert.equal(verifiedDraftShape(f.store, root), "");
});

test("a coordinator's old observations keep their citations and journal references, while blocked and recent evidence stay available", () => {
  const protocol = [];
  const add = (name, result) => {
    const id = String(protocol.length + 1);
    protocol.push(
      {
        role: "assistant",
        _contextId: +id,
        tool_calls: [{ id, function: { name, arguments: "{}" } }],
      },
      {
        role: "tool",
        _toolName: name,
        _contextId: +id + 1,
        tool_call_id: id,
        content: JSON.stringify(result),
      },
    );
  };
  add("web_search", {
    results: [
      {
        title: "Primary source",
        url: "https://example.test/reference",
        snippet: "OLD_SEARCH_BODY ".repeat(800),
      },
    ],
  });
  add("web_read", { error: "MISSING_EVIDENCE_FROM_SOURCE" });
  add("memory_read", {
    id: "site-preference",
    content: "KEEP_SCOPED_PREFERENCE_ONCE_READ",
  });
  for (let i = 0; i < 8; i++) add("file_list", { entries: ["item-" + i] });
  add("web_read", {
    text: "RECENT_SOURCE_EVIDENCE",
    url: "https://example.test/last",
  });
  const compact = JSON.stringify(
    executionReceipts(protocol, 2, undefined, true),
  );
  assert.ok(!compact.includes("OLD_SEARCH_BODY"));
  for (const item of [
    "context:2",
    "https://example.test/reference",
    "MISSING_EVIDENCE_FROM_SOURCE",
    "RECENT_SOURCE_EVIDENCE",
    "KEEP_SCOPED_PREFERENCE_ONCE_READ",
  ])
    assert.ok(compact.includes(item), item);
});

test("a long publication can transport the signed manuscript by hash after independent approval, but the reviewer and other versions retain the actual body", () => {
  const protocol = [],
    sha256 = "0".repeat(64),
    path = "article.json",
    marker = "ORIGINAL_LONG_MANUSCRIPT";
  function add(name, args, value) {
    const key = String(protocol.length + 1);
    protocol.push(
      {
        role: "assistant",
        _contextId: protocol.length + 1,
        tool_calls: [
          { id: key, function: { name, arguments: JSON.stringify(args) } },
        ],
      },
      {
        role: "tool",
        _contextId: protocol.length + 2,
        _toolName: name,
        tool_call_id: key,
        content: JSON.stringify(value),
      },
    );
  }
  add(
    "file_read",
    { path },
    { path, sha256, content: marker.repeat(800), nextOffset: null },
  );
  for (let i = 0; i < 7; i++) add("file_list", {}, { total: i });
  const child = {
    status: "completed",
    contentReview: {
      independent: true,
      verdict: "pass",
      files: [{ path, sha256 }],
    },
  };
  add("wait_for_tasks", {}, [child]);
  for (let i = 0; i < 4; i++) add("file_list", {}, { total: i });
  const view = (single) =>
    JSON.stringify(executionReceipts(protocol, 2, undefined, single));
  assert.ok(view(false).includes(marker));
  assert.ok(!view(true).includes(marker));
  assert.ok(view(true).includes(sha256));
  protocol.find((m) => m._toolName === "wait_for_tasks").content =
    JSON.stringify([
      {
        ...child,
        contentReview: {
          ...child.contentReview,
          files: [{ path, sha256: "other" }],
        },
      },
    ]);
  assert.ok(view(true).includes(marker));
});

test("a completed signed handoff retains its exact file and author without repeating their narrative on each later coordinator call", () => {
  const sha256 = "a".repeat(64),
    marker = "A_FINISHED_WRITING_STAGE",
    protocol = [];
  const add = (name, v) => {
    const key = String(protocol.length + 1);
    protocol.push(
      {
        role: "assistant",
        _contextId: +key,
        tool_calls: [{ id: key, function: { name, arguments: "{}" } }],
      },
      {
        role: "tool",
        _contextId: +key + 1,
        tool_call_id: key,
        _toolName: name,
        content: JSON.stringify(v),
      },
    );
  };
  add("wait_for_tasks", [
    {
      id: "writer",
      status: "completed",
      assignmentRole: "writer",
      result: marker.repeat(80),
      artifacts: [{ id: "draft", path: "deliver/article.json", sha256 }],
    },
  ]);
  add("wait_for_tasks", [
    {
      id: "reviewer",
      status: "completed",
      contentReview: {
        id: "signed",
        verdict: "pass",
        independent: true,
        files: [{ path: "deliver/article.json", sha256 }],
      },
    },
  ]);
  for (let i = 0; i < 10; i++) add("file_list", { total: i });
  const projected = executionReceipts(protocol, 2, undefined, true);
  const fresh = JSON.stringify(projected);
  assert.ok(
    projected.some((m) => m.content?.includes('"assignmentRole":"writer"')),
  );
  assert.ok(
    fresh.includes(sha256) &&
      fresh.includes("writer") &&
      fresh.includes("reviewer"),
  );
  assert.ok(!fresh.includes(marker.repeat(35)));
  assert.ok(
    JSON.stringify(executionReceipts(protocol, 2, undefined, false)).includes(
      marker.repeat(35),
    ),
  );
});

test("a private publication that explicitly requests delegation offers assignment before site inspection and formal review on actual handoff", (t) => {
  const f = controlFixture(t),
    root = f.root(),
    bot = f.runtime.getBot(root.botId);
  const all = [...f.runtime.tools.values()];
  const task = {
    ...root,
    goal: "主 Bot 自行派活，不定时；由独立审核员审核文章并发布。",
    knowledgeContext: { siteOrigin: "https://example.test" },
  };
  const catalog = (changes) =>
    taskToolCatalog(all, bot, { ...task, ...changes });
  const opening = catalog({});
  const withPeers = (peers) => taskToolCatalog(all, bot, task, () => peers);
  assert.ok(!withPeers([bot]).active.some((t) => t.name === "list_bots"));
  assert.ok(
    withPeers(Array(9).fill(bot)).active.some((t) => t.name === "list_bots"),
  );
  assert.ok(
    taskToolCatalog(
      all,
      bot,
      { ...task, goal: task.goal + "请先列出成员。" },
      () => [bot],
    ).active.some((t) => t.name === "list_bots"),
  );
  assert.equal(opening.phase, "assign");
  assert.ok(opening.active.some((t) => t.name === "spawn_agent"));
  assert.ok(!opening.active.some((t) => t.name === "enable_task_tools"));
  assert.ok(
    !catalog({ steps: 1 }).active.some((t) => t.name === "enable_task_tools"),
  );
  assert.ok(
    catalog({ goal: "发布一篇文章，自主派活并新建需要的 Bot" }).active.some(
      (t) => t.name === "create_bot",
    ),
  );
  assert.ok(opening.deferred.includes("browser_fill_from_file"));
  assert.ok(opening.deferred.includes("schedule_create"));
  assert.ok(
    !catalog({ enabledToolNames: ["web_read"] }).active.some(
      (t) => t.name === "web_read",
    ),
  );
  for (const change of [
    { steps: 3 },
    { parentId: "parent" },
    { conversationId: "group:team" },
    { goal: "先核实网站再自行派活发布" },
    { goal: "不要自行派活发布" },
    { knowledgeContext: {} },
    { steering: ["change"] },
  ])
    assert.equal(catalog(change).phase, undefined);
  assert.equal(
    catalog({
      steps: 1,
      protocol: [
        {
          role: "tool",
          _toolName: "spawn_agent",
          content: '{"taskId":"child"}',
        },
      ],
    }).phase,
    undefined,
  );
  const item = {
    status: "completed",
    assignmentRole: "writer",
    artifacts: [{ path: "article.json", sha256: "a".repeat(64) }],
  };
  const after = (receipt) =>
    catalog({
      steps: 9,
      protocol: [
        {
          role: "tool",
          _toolName: "wait_for_tasks",
          content: JSON.stringify([receipt]),
        },
      ],
    });
  assert.equal(after(item).phase, "review");
  for (const assignmentRole of [undefined, "other", "reviewer"])
    assert.equal(after({ ...item, assignmentRole }).phase, undefined);
  const handoff = {
    role: "tool",
    _toolName: "wait_for_tasks",
    content: JSON.stringify([item]),
  };
  const reviewPeers = [{ id: "independent", role: "reviewer" }];
  const pending = taskToolCatalog(
    all,
    bot,
    {
      ...task,
      steps: 9,
      protocol: [
        handoff,
        { role: "tool", _toolName: "list_bots", content: "[]" },
      ],
    },
    () => reviewPeers,
  );
  assert.equal(pending.phase, "review");
  assert.deepEqual(pending.assignmentPeers, reviewPeers);
  for (const name of [
    "request_content_review",
    "send_task_message",
    "file_write",
    "file_move",
    "file_delete",
  ]) {
    assert.equal(
      catalog({
        steps: 9,
        protocol: [handoff, { role: "tool", _toolName: name, content: "{}" }],
      }).phase,
      undefined,
    );
  }
  assert.ok(
    after(item).active.some((t) => t.name === "request_content_review"),
  );
  assert.equal(after({ ...item, status: "running" }).phase, undefined);
  assert.equal(
    after({ ...item, contentReview: { verdict: "pass" } }).phase,
    undefined,
  );
  assert.equal(
    after({ ...item, artifacts: [{ path: "cover.jpg", sha256: "hash" }] })
      .phase,
    undefined,
  );
  assert.ok(
    !catalog({ steps: 5 }).active.some((t) => t.name === "schedule_create"),
  );
});

test("real research handoffs keep delegation available and only writer handoffs enter manuscript review", async (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "自主派活，先出独立研究报告，然后写作，独立审核并发布一篇文章。",
    siteOrigin: "https://example.test",
  });
  const received = [];
  for (const [role, file, content, expected] of [
    ["选题研究员", "dedupe-index.md", "本站已刊目录。", "other"],
    ["文章作者", "article.json", '{"en":{"body":"New draft"}}', "writer"],
  ]) {
    const created = await f.exec(root, "spawn_agent", {
      name: role,
      role,
      task: `完成并交付 ${file}`,
    });
    assert.ok(created.taskId, JSON.stringify(created));
    const child = f.store.get("tasks", created.taskId);
    const written = await f.exec(child, "file_write", {
      path: file,
      expectedHash: "",
      content,
    });
    assert.ok(written.sha256, JSON.stringify(written));
    f.store.patch("tasks", child.id, {
      status: "completed",
      result: "成果已交付",
      completedAt: new Date().toISOString(),
    });
    const receipt = (
      await f.exec(root, "wait_for_tasks", { taskIds: [child.id] })
    )[0];
    assert.equal(receipt.assignmentRole, expected);
    received.push(receipt);
    const catalog = taskToolCatalog(
      [...f.runtime.tools.values()],
      f.runtime.getBot(root.botId),
      {
        ...root,
        steps: 5,
        protocol: [
          {
            role: "tool",
            _toolName: "spawn_agent",
            content: JSON.stringify(created),
          },
          {
            role: "tool",
            _toolName: "wait_for_tasks",
            content: JSON.stringify([receipt]),
          },
        ],
      },
    );
    assert.equal(catalog.phase, expected === "writer" ? "review" : undefined);
    assert.ok(
      catalog.active.some(
        (tool) =>
          tool.name ===
          (expected === "writer" ? "request_content_review" : "spawn_agent"),
      ),
    );
  }
  assert.equal(received.length, 2);
});

test("a private coordinator sees a bounded local capability roster without a model lookup or disclosure of another workspace", (t) => {
  const f = controlFixture(t),
    runtime = f.runtime;
  const main = runtime.saveBot({ name: "Partner A", botKind: "main" }),
    other = runtime.saveBot({ name: "Partner B", botKind: "main" });
  const member = runtime.saveBot({
    name: "Local editor",
    botKind: "member",
    botWorkspaceId: main.botWorkspaceId,
    keywords: ["reviewing"],
    instructions: "sensitive private policy",
  });
  const foreign = runtime.saveBot({
    name: "Foreign author",
    botKind: "member",
    botWorkspaceId: other.botWorkspaceId,
  });
  const task = { conversationId: "bot:" + main.id };
  const roster = runtime.groups.assignmentRoster(main, task);
  assert.ok(roster.includes(member.id) && roster.includes("reviewing"));
  assert.ok(
    !roster.includes(foreign.id) &&
      !roster.includes(other.name) &&
      !roster.includes("private policy"),
  );
  assert.ok(
    runtime.groups.peers(main, task, true).some((b) => b.id === foreign.id),
  );
});

test("single-article coordinators get the publishing or verification catalog only after the corresponding receipts", (t) => {
  const f = controlFixture(t),
    root = f.root(),
    bot = f.runtime.getBot(root.botId),
    all = [...f.runtime.tools.values()];
  const base = {
    ...root,
    steps: 15,
    goal: "独立审核并发布一篇文章",
    knowledgeContext: { siteOrigin: "https://example.test" },
  };
  const receipt = {
    role: "tool",
    _toolName: "wait_for_tasks",
    content: JSON.stringify([
      {
        status: "completed",
        contentReview: {
          independent: true,
          verdict: "pass",
          files: [{ path: "article.json", sha256: "a".repeat(64) }],
        },
      },
    ]),
  };
  const catalog = (protocol, patch = {}) =>
    taskToolCatalog(all, bot, { ...base, protocol, ...patch });
  const shipping = catalog([receipt]);
  assert.equal(shipping.phase, "publish");
  assert.ok(shipping.active.some((t) => t.name === "browser_fill_from_file"));
  assert.ok(shipping.deferred.includes("spawn_agent"));
  assert.ok(shipping.active.length < catalog([]).active.length);
  assert.equal(catalog([{ ...receipt, role: "assistant" }]).phase, undefined);
  assert.equal(
    catalog([receipt, { role: "tool", _toolName: "file_write", content: "{}" }])
      .phase,
    undefined,
  );
  assert.equal(
    catalog([receipt], { goal: "独立审核并发布八篇文章" }).phase,
    undefined,
  );
  const verifying = catalog([], {
    publicationSubmissions: { one: { state: "responded" } },
    enabledToolNames: ["memory_save", "browser_action"],
  });
  assert.equal(verifying.phase, "verify");
  assert.ok(verifying.active.some((t) => t.name === "web_verify_publication"));
  assert.ok(verifying.deferred.includes("browser_action"));
  assert.ok(verifying.deferred.includes("memory_save"));
  assert.ok(
    verifying.active
      .find((t) => t.name === "web_verify_publication")
      .schema.function.parameters.required.includes("finishTask"),
  );
  assert.ok(
    !all
      .find((t) => t.name === "web_verify_publication")
      .schema.function.parameters.required.includes("finishTask"),
  );
  assert.ok(
    catalog([], {
      publicationSubmissions: { one: { state: "responded" } },
      verificationToolNames: ["file_list"],
    }).active.some((t) => t.name === "file_list"),
  );
  assert.equal(
    catalog([], { publicationSubmissions: { one: { state: "prepared" } } })
      .phase,
    undefined,
  );
});

test("reading a previous read follows authorized original text with literal search and exact paging", async (t) => {
  const f = controlFixture(t),
    task = f.root(),
    contexts = f.runtime.contexts;
  const body = "before a.[x] after\n".repeat(8);
  const ref =
    "context:" +
    f.store.appendContext(task.id, {
      role: "tool",
      content: body,
      source: { tool: "web_read" },
    });
  const web = task.id + ":web";
  f.store.saveCall({
    id: web,
    taskId: task.id,
    status: "done",
    name: "web_read",
    args: {},
    result: JSON.stringify({ text: "before", fullTextRef: ref }),
  });
  const first = await f.exec(
    task,
    "history_read",
    { ref: "call:" + web },
    "r1",
  );
  assert.match(first.content, /fullTextRef/);
  const outer =
    "context:" +
    f.store.appendContext(task.id, {
      role: "tool",
      tool_call_id: "r1",
      content: JSON.stringify(first),
    });
  const raw = contexts.read({ ref: outer, view: "receipt" }, task);
  assert.equal(JSON.parse(raw.content).ref, "call:" + web);
  const page = contexts.read({ ref: outer, offset: 37, limit: 14 }, task);
  assert.equal(page.ref, ref);
  assert.equal(page.content, body.slice(37, 51));
  assert.equal(page.requestedRef, outer);
  assert.equal(
    contexts.read({ ref: "call:" + task.id + ":r1", offset: 99999 }, task)
      .outOfRange,
    true,
  );
  const found = contexts.read({ ref: outer, find: "A.[X]" }, task);
  const batch = await f.exec(task, "history_read", {
    ref: outer,
    findAll: ["A.[X]", "not present", "after"],
  });
  assert.equal(batch.ref, ref);
  assert.equal(batch.results[0].matches.length, 2);
  assert.equal(batch.results[0].matches[0].offset, body.indexOf("a.[x]"));
  assert.ok(batch.results[0].nextOffset > batch.results[0].matches[1].offset);
  assert.deepEqual(batch.results[1].matches, []);
  assert.equal(batch.results[1].nextOffset, null);
  assert.equal(batch.results[2].matches[0].offset, body.indexOf("after"));
  assert.match(
    (await f.exec(f.root(), "history_read", { ref: outer, findAll: ["after"] }))
      .error,
    /无权/,
  );
  assert.equal(found.matches.length, 6);
  const tail = contexts.read(
    { ref, find: "a.[x]", offset: found.nextOffset },
    task,
  );
  assert.equal(tail.matches.length, 2);
  assert.equal(tail.nextOffset, null);
  assert.ok(
    [...found.matches, ...tail.matches].every(
      (m) => body.slice(m.offset, m.offset + 5) === "a.[x]",
    ),
  );
  const other = f.root(),
    foreign =
      "context:" +
      f.store.appendContext(other.id, { role: "tool", content: "private" });
  const fake =
    "context:" +
    f.store.appendContext(task.id, {
      role: "tool",
      content: JSON.stringify({ ref: foreign }),
      source: { tool: "web_read" },
    });
  assert.equal(contexts.read({ ref: fake, view: "source" }, task).ref, fake);
  const bad = task.id + ":bad";
  f.store.saveCall({
    id: bad,
    taskId: task.id,
    name: "history_read",
    args: { ref: foreign },
    status: "done",
    result: "{}",
  });
  assert.throws(() => contexts.read({ ref: "call:" + bad }, task), /无权/);
});

test("the model receives an exact compact sitemap inventory and can still read the original", () => {
  const origin = "https://example.test";
  const urls = Array.from({ length: 8 }, (_, i) =>
    ["en", "ja", "zh-cn"].map(
      (l) => origin + "/" + l + "/stories/item-" + i + "/",
    ),
  ).flat();
  urls.push(origin + "/en/only/?q=2");
  const index = sitemapIndex(urls, origin);
  const reconstructed = index.groups.flatMap((g) =>
    g.prefixes.flatMap((p) => g.paths.map((s) => origin + p + s)),
  );
  assert.deepEqual(reconstructed.sort(), urls.toSorted());
  assert.equal(
    sitemapIndex([...urls, "https://elsewhere.test/en/"], origin),
    undefined,
  );
  const message = {
    role: "tool",
    _toolName: "web_read",
    _contextId: 5,
    content: JSON.stringify({
      url: origin + "/sitemap.xml",
      text: urls.join("\n"),
      totalCharacters: urls.join("\n").length,
      locationCount: urls.length,
      sitemapIndex: index,
      fullTextRef: "context:1",
      sourceXmlRef: "context:2",
    }),
  };
  const wire = JSON.parse(webReadContextView(message, 9000).content);
  assert.deepEqual(wire.sitemapIndex, index);
  assert.equal(wire.fullTextRef, "context:1");
  assert.equal(wire.sourceXmlRef, "context:2");
  assert.equal(wire.text, undefined);
});

test("learning an existing manuscript schema returns its real pointers and hash without its body", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const path = "old.json",
    manuscript = JSON.stringify({
      en: { body: "DO NOT REPLAY PREVIOUS ARTICLE" },
    });
  const write = await f.exec(root, "file_write", {
    path,
    content: manuscript,
    expectedHash: "",
  });
  const outline = await f.exec(root, "file_read", { path, jsonOutline: true });
  assert.equal(outline.sha256, write.sha256);
  assert.deepEqual(outline.fields.at(-1), {
    pointer: "/en/body",
    type: "string",
    statistics: {
      characters: 30,
      latinWords: 5,
      hanCharacters: 0,
      lines: 1,
      markdownHeadings: 0,
      paragraphs: 1,
    },
  });
  assert.ok(!JSON.stringify(outline).includes("DO NOT REPLAY"));
  assert.match(
    (
      await f.exec(root, "file_read", {
        path,
        jsonOutline: true,
        jsonPointer: "/en",
      })
    ).error,
    /不要同时/,
  );
});
