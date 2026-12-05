import test from "node:test";
import assert from "node:assert/strict";
import { currentBrowserViews } from "../server/browser-context-views.mjs";
import { browserContextView } from "../server/browser-observation.mjs";
import { requestCharacters } from "../server/context.mjs";
import { controlFixture } from "./control-fixture.mjs";
import {
  executionReceipts,
  retainedHistoryResults,
} from "../server/context-receipts.mjs";

const observation = (id, extra = {}) => ({
  role: "tool",
  _toolName: "browser_read",
  _contextId: id,
  content: JSON.stringify({
    pageId: "p",
    url: "https://example.test/edit",
    inputCount: 1,
    inputs: [{ selector: "#body", visible: true, value: "original-" + id }],
    elements: [{ selector: "#save", text: "Save" }],
    notices: ["notice-" + id],
    offset: 0,
    nextOffset: 18000,
    ...extra,
  }),
});

test("call-reference UI recovery retires only after a newer complete live observation, including after restart", () => {
  const source = observation(1, {
    pageId: "expired", error: "Save rejected", completedActions: 2,
  });
  const ref = "call:task-old:browser-1";
  const recovered = { role: "tool", _toolName: "history_read", _contextId: 2,
    content: JSON.stringify({ ref, content: '{"OLD_PARTIAL_UI', offset: 0, totalChars: 9000 }),
  };
  const live = observation(3, { pageId: "current", nextOffset: null });
  const resolve = value => value === ref ? source : undefined;
  const compact = JSON.parse(currentBrowserViews([recovered, live], true, ["current"], resolve).get(recovered)?.content || "{}");
  assert.equal(compact.contentOmitted, true);
  assert.equal(compact.content, undefined);
  assert.equal(compact.sourceRef, ref);
  assert.equal(compact.currentObservationRef, "context:3");
  assert.equal(compact.sourceOutcome.error, "Save rejected");
  assert.equal(compact.sourceOutcome.completedActions, 2);
  assert.match(recovered.content, /OLD_PARTIAL_UI/);
  for (const later of [observation(3, { pageId: "current", requestedFields: ["body"] }), observation(3, { pageId: "current", url: "https://other.example/edit" })]) {
    const kept = JSON.parse(currentBrowserViews([recovered, later], true, ["current"], resolve).get(recovered)?.content || recovered.content);
    assert.equal(kept.content, '{"OLD_PARTIAL_UI');
  }
  const deliberate = JSON.parse(currentBrowserViews([live, recovered], true, ["current"], resolve).get(recovered).content);
  assert.equal(deliberate.pageClosed, true);
  assert.equal(deliberate.content, '{"OLD_PARTIAL_UI');
  assert.equal(currentBrowserViews([recovered, live], false, ["current"], resolve).has(recovered), false);
  assert.equal(currentBrowserViews([recovered, live], true, ["current"], () => ({ ...source, _toolName: "web_read" })).has(recovered), false);
});

test("the coordinator resolves only its own stored browser call and releases obsolete UI from retention", (t) => {
  const f = controlFixture(t), root = f.runtime.enqueue({ botId: f.bot.id, goal: "为网站撰写并发布一篇新文章，不拉群", siteOrigin: "https://example.test" });
  const callId = `${root.id}:old-browser`;
  f.store.saveCall({ id: callId, taskId: root.id, name: "browser_read", status: "done", result: observation(1, { pageId: "expired", nextOffset: null, text: "OLD_BROWSER_RECEIPT".repeat(800) }).content });
  const recovery = f.runtime.contexts.read({ ref: `call:${callId}`, limit: 8000 }, root);
  const saved = f.runtime.contexts.append(root.id, [
    { role: "assistant", tool_calls: [{ id: "restore", type: "function", function: { name: "history_read", arguments: JSON.stringify({ ref: `call:${callId}` }) } }] },
    { role: "tool", _toolName: "history_read", tool_call_id: "restore", content: JSON.stringify(recovery) },
    { role: "assistant", tool_calls: [{ id: "current", type: "function", function: { name: "browser_read", arguments: '{"pageId":"current"}' } }] },
    { ...observation(3, { pageId: "current", nextOffset: null }), _contextId: undefined, tool_call_id: "current" },
  ]);
  const request = f.runtime.contexts.prepare(saved, f.runtime.getBot(root.botId), "test", [], [], "", { browserPageIds: ["current"], phase: "publish" });
  assert.doesNotMatch(JSON.stringify(request), /OLD_BROWSER_RECEIPT/);
  assert.match(JSON.stringify(request), /contentOmitted/);
  assert.match(f.runtime.contexts.read({ ref: `call:${callId}`, limit: 8000 }, root).content, /OLD_BROWSER_RECEIPT/);
  const foreign = f.root();
  assert.equal(f.runtime.contexts.browserHistorySource(`call:${callId}`, foreign), undefined);

  // Under pressure, discard the obsolete recovery receipt before a newer
  // working fact. Projection must change retention priority, not just display.
  const latest = f.store.get("tasks", root.id);
  const protocol = latest.protocol.toSpliced(latest.protocol.length - 2, 0, {
    role: "assistant", content: "RECENT_WORK_FACT " + "recent ".repeat(600),
  });
  const current = f.store.patch("tasks", root.id, { protocol });
  const bot = { ...f.runtime.getBot(root.botId), contextMode: "custom", contextBudget: 200000 };
  const system = "instructions ".repeat(1800);
  const options = { browserPageIds: ["current"], phase: "publish" };
  const baseline = f.runtime.contexts.prepare(current, bot, system, [], [], "", options);
  bot.contextBudget = requestCharacters(baseline, []) - 150;
  const compact = f.runtime.contexts.prepare(f.store.get("tasks", root.id), bot, system, [], [], "", options);
  assert.match(JSON.stringify(compact), /RECENT_WORK_FACT/);
  assert.equal(f.store.get("tasks", root.id).protocol.some(m => m.tool_call_id === "restore"), false);
});

test("compressed complete observations replace stale form state without discarding execution receipts", () => {
  const complete = (id, extra = {}) => observation(id, {
    inputCount: 50,
    inputs: Array.from({ length: 50 }, (_, i) => ({
      selector: `#field-${i}`, name: `field.${i}`, visible: true,
      value: `snapshot-${id} ` + "long form value ".repeat(100),
    })),
    nextInputOffset: null, nextOffset: null,
    ...extra,
  });
  const old = browserContextView(complete(1, {
    completedActions: 2, error: "Save rejected", status: "rejected",
    writeObservation: { state: "responded", requests: [{ method: "PATCH", status: 400 }] },
  }), 6000);
  const latest = browserContextView(complete(2), 6000);
  assert.ok(JSON.parse(old.content).omittedFields > 0);
  assert.ok(JSON.parse(latest.content).omittedFields > 0);
  const original = JSON.stringify([old, latest]);
  const replaced = currentBrowserViews([old, latest]).get(old);
  assert.ok(replaced, "compression must not hide the executor's complete observation");
  const receipt = JSON.parse(replaced.content);
  assert.equal(receipt.fields, undefined);
  assert.equal(receipt.newerFormRef, "context:2");
  assert.equal(receipt.historyRef, "context:1");
  assert.equal(receipt.completedActions, 2);
  assert.equal(receipt.error, "Save rejected");
  assert.equal(receipt.writeObservation.requests[0].status, 400);
  assert.equal(JSON.stringify([old, latest]), original);
  for (const partial of [
    { requestedFields: ["field.0"] }, { controlsOnly: true },
    { inputCount: 51, nextInputOffset: 50 }, { omittedFields: 1 },
    { observationUnavailable: true }, { pageId: "other" },
  ]) {
    const next = browserContextView(complete(3, partial), 6000);
    assert.equal(currentBrowserViews([old, next]).has(old), false);
  }
});

test("archiving a crowded editor keeps its complete-observation marker while retaining the exact original", (t) => {
  const f = controlFixture(t), root = f.root();
  const batch = (id, text) => [
    { role: "assistant", tool_calls: [{ id, type: "function", function: {
      name: "browser_read", arguments: JSON.stringify({ pageId: "p" }),
    } }] },
    { ...observation(0, {
      inputCount: 50, nextInputOffset: null, nextOffset: null,
      inputs: Array.from({ length: 50 }, (_, i) => ({
        selector: `#field-${i}`, visible: true, value: text.repeat(100),
      })),
    }), _contextId: undefined, tool_call_id: id },
  ];
  const saved = f.runtime.contexts.append(root.id, batch("old-full", "OLD_OBSERVED_FIELD"));
  const old = saved.protocol.at(-1);
  assert.equal(JSON.parse(old.content).completeFieldObservation, true);
  const task = f.runtime.contexts.append(root.id, batch("new-full", "CURRENT_OBSERVED_FIELD"));
  const original = task.protocol.find(m => m._contextId === old._contextId);
  assert.ok(currentBrowserViews(task.protocol).has(original));
  const request = f.runtime.contexts.prepare(
    task, f.runtime.getBot(task.botId), "test", [], [], "", { browserPageIds: ["p"] },
  );
  assert.doesNotMatch(JSON.stringify(request), /OLD_OBSERVED_FIELD/);
  assert.match(JSON.stringify(request), /CURRENT_OBSERVED_FIELD/);
  assert.match(f.runtime.contexts.read({ ref: `context:${old._contextId}`, limit: 8000 }, root).content, /OLD_OBSERVED_FIELD/);
});

test("closed browser sessions keep execution evidence but do not advertise expired controls or loading state", () => {
  const old = observation(1, {
    nextOffset: null,
    text: "OBSOLETE_EDITOR_BODY",
    renderPending: true,
    readinessNote: "OLD_LOADING",
    completedActions: 2,
    error: "Native save failed",
    writeObservation: { state: "network_error" },
  });
  const live = observation(2, { pageId: "new", nextOffset: null });
  const original = JSON.stringify([old, live]);
  const views = currentBrowserViews([old, live], true, ["new"]);
  const closed = JSON.parse(views.get(old).content);
  assert.equal(closed.pageClosed, true);
  assert.equal(closed.inputs, undefined);
  assert.equal(closed.renderPending, undefined);
  assert.equal(closed.text, undefined);
  assert.equal(closed.error, "Native save failed");
  assert.equal(closed.completedActions, 2);
  assert.equal(closed.writeObservation.state, "network_error");
  assert.equal(views.has(live), false);
  assert.equal(
    currentBrowserViews([old], true).has(old),
    false,
    "unknown live state cannot certify closure",
  );
  assert.equal(JSON.stringify([old, live]), original);
  const recovered = {
    role: "tool",
    _toolName: "history_read",
    _contextId: 3,
    content: JSON.stringify({ ref: "context:1", content: old.content }),
  };
  const marked = JSON.parse(
    currentBrowserViews([old, live, recovered], true, ["new"])
      .get(recovered).content,
  );
  assert.equal(marked.pageClosed, true);
  assert.equal(marked.content, old.content, "intentional historical evidence stays exact");
  assert.match(marked.formNote, /失效/);
  const wire = executionReceipts(
    [
      {
        role: "assistant",
        tool_calls: [
          {
            id: "closed",
            type: "function",
            function: { name: "browser_read", arguments: '{"pageId":"p"}' },
          },
        ],
      },
      { ...views.get(old), tool_call_id: "closed" },
      {
        role: "assistant",
        tool_calls: [
          {
            id: "live",
            type: "function",
            function: { name: "browser_read", arguments: '{"pageId":"new"}' },
          },
        ],
      },
      { ...live, tool_call_id: "live" },
    ],
    0,
    undefined,
    true,
  );
  assert.match(
    JSON.stringify(wire),
    /pageClosed/,
    "receipt compaction must keep the closed-session warning",
  );
});

test("model context drops a closed page snapshot while exact original history remains readable", (t) => {
  const f = controlFixture(t),
    root = f.runtime.enqueue({
      botId: f.bot.id,
      goal: "发布一篇新文章",
      siteOrigin: "https://example.test",
    });
  const task = f.runtime.contexts.append(root.id, [
    {
      role: "assistant",
      tool_calls: [
        {
          id: "expired",
          type: "function",
          function: {
            name: "browser_read",
            arguments: JSON.stringify({ pageId: "p" }),
          },
        },
      ],
    },
    {
      ...observation(1, { nextOffset: null, text: "OLD_EDITABLE_SNAPSHOT" }),
      _contextId: undefined,
      tool_call_id: "expired",
    },
  ]);
  const source = task.protocol.at(-1);
  const request = f.runtime.contexts.prepare(
    task,
    f.runtime.getBot(root.botId),
    "test",
    [],
    [],
    "current tabs: []",
    { phase: "publish", browserPageIds: [] },
  );
  assert.doesNotMatch(JSON.stringify(request), /OLD_EDITABLE_SNAPSHOT/);
  assert.match(JSON.stringify(request), /pageClosed/);
  assert.match(
    f.runtime.contexts.read({ ref: `context:${source._contextId}` }, root)
      .content,
    /OLD_EDITABLE_SNAPSHOT/,
  );
});

test("a controls-only read cannot replace the last complete field values needed for publication", () => {
  const original = observation(1, { nextOffset: null });
  const controls = observation(2, {
    controlsOnly: true,
    inputs: [
      {
        selector: "#body",
        visible: true,
        valuePreview: "original-",
        valueLength: 1000,
      },
    ],
    nextOffset: null,
  });
  const views = currentBrowserViews([original, controls], true);
  assert.equal(views.has(original), false);
  const complete = observation(3, { nextOffset: null });
  assert.equal(
    currentBrowserViews([original, controls, complete], true).has(original),
    true,
  );
});

test("a coordinator stops carrying recovered obsolete UI after a later complete observation without losing the archive or failure receipt", (t) => {
  const f = controlFixture(t),
    root = f.root();
  const initial = observation(1, {
    pageId: "same",
    nextOffset: null,
    text: "OLD PAGE ".repeat(1600),
    error: "Earlier save rejected",
    completedActions: 2,
    remainingActions: 1,
  });
  const saved = f.runtime.contexts.append(root.id, [
    {
      role: "assistant",
      tool_calls: [
        {
          id: "old",
          type: "function",
          function: {
            name: "browser_read",
            arguments: JSON.stringify({ pageId: "same" }),
          },
        },
      ],
    },
    { ...initial, _contextId: undefined, tool_call_id: "old" },
  ]);
  const source = saved.protocol.at(-1);
  const recovered = f.runtime.contexts.read(
    { ref: `context:${source._contextId}`, limit: 8000 },
    root,
  );
  const withRecovery = f.runtime.contexts.append(root.id, [
    {
      role: "assistant",
      tool_calls: [
        {
          id: "recover",
          type: "function",
          function: {
            name: "history_read",
            arguments: JSON.stringify({ ref: `context:${source._contextId}` }),
          },
        },
      ],
    },
    {
      role: "tool",
      _toolName: "history_read",
      tool_call_id: "recover",
      content: JSON.stringify(recovered),
    },
  ]);
  let history = withRecovery.protocol.at(-1);
  assert.equal(
    currentBrowserViews(withRecovery.protocol, true).has(history),
    false,
  );
  const current = f.runtime.contexts.append(root.id, [
    {
      role: "assistant",
      tool_calls: [
        {
          id: "new",
          type: "function",
          function: {
            name: "browser_read",
            arguments: JSON.stringify({ pageId: "same" }),
          },
        },
      ],
    },
    {
      ...observation(2, { pageId: "same", nextOffset: null }),
      _contextId: undefined,
      tool_call_id: "new",
    },
  ]);
  history = current.protocol.find((m) => m._contextId === history._contextId);
  const views = currentBrowserViews(current.protocol, true);
  const replacement = JSON.parse(views.get(history).content);
  assert.equal(replacement.content, undefined);
  assert.equal(replacement.contentOmitted, true);
  assert.equal(
    replacement.currentObservationRef,
    `context:${current.protocol.at(-1)._contextId}`,
  );
  assert.equal(replacement.sourceOutcome.error, "Earlier save rejected");
  assert.equal(replacement.sourceOutcome.completedActions, 2);
  assert.ok(
    JSON.stringify(replacement).length < JSON.stringify(recovered).length / 3,
  );
  const archived = f.runtime.contexts.read(
    { ref: replacement.historyRef, limit: 8000 },
    root,
  );
  assert.match(archived.content, /OLD PAGE/);
  const projected = current.protocol.map((m) => views.get(m) || m);
  const wire = executionReceipts(projected, 1, undefined, true, false);
  assert.ok(
    JSON.stringify(wire).includes("currentObservationRef"),
    "the final compact request must retain the replacement UI reference",
  );
  assert.ok(JSON.stringify(wire).includes("Earlier save rejected"));
  assert.ok(JSON.stringify(wire).includes("contentOmitted"));
  assert.equal(
    retainedHistoryResults(projected).has(views.get(history)),
    false,
  );
  assert.equal(
    currentBrowserViews(current.protocol).has(history),
    false,
    "writers/reviewers retain original source reads",
  );
  for (const extra of [
    { requestedFields: ["body"] },
    { inputCount: 2, nextInputOffset: 1 },
    { pageId: "another" },
  ]) {
    const changed = current.protocol.map((m) =>
      m === current.protocol.at(-1)
        ? {
            ...m,
            content: JSON.stringify({ ...JSON.parse(m.content), ...extra }),
          }
        : m,
    );
    assert.equal(currentBrowserViews(changed, true).has(history), false);
  }
});

test("empty remaining-action arrays do not keep a successful old browser snapshot, while explicit non-execution is retained", () => {
  const make = (id, value) => [
    {
      role: "assistant",
      _contextId: id,
      tool_calls: [
        {
          id: `c${id}`,
          type: "function",
          function: {
            name: "browser_action",
            arguments: JSON.stringify({
              pageId: "p",
              actions: [{ kind: "click", target: "#save", value: "" }],
            }),
          },
        },
      ],
    },
    {
      role: "tool",
      _contextId: id + 1,
      _toolName: "browser_action",
      tool_call_id: `c${id}`,
      content: JSON.stringify({
        pageId: "p",
        url: "https://example.test/edit",
        status: "completed",
        completedActions: 1,
        remainingActions: 0,
        notExecuted: value,
        inputs: Array.from({ length: 40 }, () => ({
          value: "obsolete ".repeat(40),
        })),
      }),
    },
  ];
  const old = make(10, []),
    latest = make(20, []);
  const compact = executionReceipts(
    [...old, ...latest],
    1,
    undefined,
    true,
    false,
  );
  assert.ok(
    JSON.stringify(compact).length <
      JSON.stringify([...old, ...latest]).length * 0.7,
  );
  assert.ok(JSON.stringify(compact).includes("completedActions"));
  const blocked = make(30, true);
  const result = executionReceipts(
    [...blocked, ...latest],
    1,
    undefined,
    true,
    false,
  );
  assert.ok(JSON.stringify(result).includes("notExecuted"));
  assert.ok(JSON.stringify(result).includes("true"));
});
test("a long-page full field snapshot replaces older controls without losing write receipts or error notices", () => {
  const old = observation(1, {
    completedActions: 2,
    remainingActions: 1,
    error: "Save rejected",
    sourceFile: { path: "draft.json", sha256: "exact" },
    text: "old prose".repeat(3000),
  });
  const latest = observation(2);
  const views = currentBrowserViews([old, latest]);
  const receipt = JSON.parse(views.get(old).content);
  assert.equal(receipt.completedActions, 2);
  assert.equal(receipt.remainingActions, 1);
  assert.equal(receipt.error, "Save rejected");
  assert.equal(receipt.sourceFile.sha256, "exact");
  assert.deepEqual(receipt.notices, ["notice-1"]);
  assert.equal(receipt.newerFormRef, "context:2");
  assert.equal(receipt.inputs, undefined);
  assert.equal(receipt.elements, undefined);
  assert.equal(receipt.text, JSON.parse(old.content).text);
  assert.ok(!views.has(latest));
  assert.match(old.content, /original-1/);
  for (const partial of [
    { requestedFields: ["body"] },
    { omittedFields: 1 },
    { inputCount: 2, nextInputOffset: 1 },
    { observationUnavailable: true },
  ])
    assert.equal(currentBrowserViews([old, observation(2, partial)]).size, 0);
});

test("navigation invalidates old controls on the same tab only and retains exact archive access", (t) => {
  const f = controlFixture(t),
    root = f.root();
  const old = observation(1, {
    text: "old editor ".repeat(1800),
    nextOffset: null,
    completedActions: 1,
  });
  const next = observation(2, {
    url: "https://example.test/articles",
    inputCount: 0,
    inputs: [],
    elements: [{ selector: "#new", text: "New" }],
    text: "Articles",
  });
  const messages = [];
  for (const [i, o] of [old, next].entries())
    messages.push(
      {
        role: "assistant",
        tool_calls: [
          {
            id: "c" + i,
            type: "function",
            function: {
              name: "browser_read",
              arguments: JSON.stringify({ pageId: "p" }),
            },
          },
        ],
      },
      { ...o, tool_call_id: "c" + i },
    );
  const task = f.runtime.contexts.append(root.id, messages);
  const wire = f.runtime.contexts.prepare(
    task,
    { ...f.bot, contextBudget: 200000 },
    "system",
    [],
  );
  const oldReceipt = JSON.parse(
    wire.find((m) => m.tool_call_id === "c0").content,
  );
  assert.equal(oldReceipt.currentPageUrl, "https://example.test/articles");
  assert.equal(oldReceipt.completedActions, 1);
  assert.equal(oldReceipt.controls, undefined);
  assert.equal(oldReceipt.elements, undefined);
  assert.equal(oldReceipt.fields, undefined);
  assert.ok(JSON.stringify(wire).includes("#new"));
  const archived = f.runtime.contexts.read(
    { ref: oldReceipt.historyRef, limit: 8000 },
    root,
  );
  assert.match(archived.content, /old editor/);
  assert.throws(
    () => f.runtime.contexts.read({ ref: oldReceipt.historyRef }, f.root()),
    /无权/,
  );
  assert.ok(!JSON.stringify(wire).includes("old editor old editor"));
  assert.equal(
    currentBrowserViews([
      old,
      observation(3, { pageId: "another", url: next.url }),
    ]).size,
    0,
  );
});
