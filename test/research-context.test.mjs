import test from "node:test";
import assert from "node:assert/strict";
import { researchReceiptViews } from "../server/research-context.mjs";
import { taskToolCatalog } from "../server/model-tool-scope.mjs";
import { executionReceipts } from "../server/context-receipts.mjs";

function exchange(id, name, args, result) {
  return [
    {
      role: "assistant",
      _contextId: id,
      reasoning_content: "OLD-DELIBERATION ".repeat(900),
      content: "Source is not yet verified.",
      tool_calls: [
        {
          id: `call-${id}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    {
      role: "tool",
      _contextId: id + 1,
      tool_call_id: `call-${id}`,
      _toolName: name,
      content: JSON.stringify(result),
    },
  ];
}
const index = {
  inventoryId: "inventory-one",
  contentHash: "a".repeat(64),
  sourceUrl: "https://cms.test/map.xml",
  sourceKind: "urlset",
  sourceComplete: true,
  wholeSiteCoverageVerified: false,
  urlCount: 355,
  note: "Path matching is not proof of semantic absence.",
};

test("research before its first checkpoint keeps local evidence references and explicit previews instead of repeatedly sending old full pages", () => {
  const quote = "An exact source quotation with its original spelling.",
    body = quote.repeat(80);
  const protocol = [
    {
      role: "user",
      content: "Preserve the user's exact limit: publish only once.",
    },
    ...exchange(
      10,
      "web_read",
      { url: "https://source.test/doc" },
      {
        status: 200,
        text: body,
        fullTextRef: "context:8",
        contentHash: "b".repeat(64),
        evidence: { usable: true },
        links: [{ href: "https://source.test/notes" }],
      },
    ),
    ...exchange(
      20,
      "web_inventory",
      { inventoryId: "inventory-one", query: "candidate" },
      {
        ...index,
        query: "candidate",
        matchingPaths: 1,
        results: [{ path: "/story/candidate", languages: ["en", "ja"] }],
        nextOffset: null,
      },
    ),
    ...exchange(
      30,
      "web_read",
      { url: "https://source.test/latest" },
      { text: "LATEST TOOL BODY", fullTextRef: "context:29" },
    ),
  ];
  const before = JSON.stringify(protocol),
    views = researchReceiptViews(protocol, {
      state: "researching",
      revision: "",
    }),
    after = JSON.stringify(views);
  assert.equal(JSON.stringify(protocol), before);
  for (const value of [
    quote,
    "publish only once",
    "context:8",
    "/story/candidate",
    "https://source.test/notes",
    "LATEST TOOL BODY",
    "Source is not yet verified.",
  ])
    assert.ok(after.includes(value), value);
  assert.ok(!after.includes(body));
  const preview = JSON.parse(
    views[1].content.slice(views[1].content.indexOf("{")),
  ).receipts[0].result.contextPreview;
  assert.equal(preview.adopted, false);
  assert.deepEqual(views.slice(-2), protocol.slice(-2));
  assert.ok(
    after.length < before.length * 0.65,
    `${after.length}/${before.length}`,
  );
});

test("explicit archive reads and the latest webpage stay full while older successful pages become previews", () => {
  const text = "SOURCE_BODY ".repeat(500);
  const protocol = [
    ...exchange(
      1,
      "web_read",
      { url: "https://source.test/one" },
      { status: 200, text, fullTextRef: "context:100" },
    ),
    ...exchange(
      3,
      "history_read",
      { ref: "context:100", offset: 1600 },
      { content: text, offset: 1600, nextOffset: null },
    ),
    ...exchange(
      5,
      "web_read",
      { url: "https://source.test/two" },
      { status: 200, text, fullTextRef: "context:200" },
    ),
  ];
  const views = researchReceiptViews(protocol, { state: "researching" });
  const first = JSON.parse(
    views[0].content.slice(views[0].content.indexOf("{")),
  ).receipts[0].result;
  const requested = JSON.parse(
    views[1].content.slice(views[1].content.indexOf("{")),
  ).receipts[0].result;
  assert.equal(first.text, text.slice(0, 1600));
  assert.equal(first.nextOffset, 1600);
  assert.equal(first.contextPreview.fullTextRef, "context:100");
  assert.equal(requested.content, text);
  assert.deepEqual(views.slice(-2), protocol.slice(-2));
});

test("inventory versions are shared without losing queries, hits, pagination or coverage limits", () => {
  const protocol = [
    ...exchange(
      1,
      "web_inventory",
      { query: "first" },
      {
        ...index,
        query: "first",
        matchingPaths: 0,
        results: [],
        nextOffset: null,
      },
    ),
    ...exchange(
      3,
      "web_inventory",
      { query: "second" },
      {
        ...index,
        query: "second",
        matchingPaths: 2,
        results: [{ path: "/second" }],
        nextOffset: 1,
      },
    ),
    ...exchange(
      5,
      "web_inventory",
      { query: "changed" },
      {
        ...index,
        contentHash: "c".repeat(64),
        query: "changed",
        matchingPaths: 1,
        results: [{ path: "/new" }],
        nextOffset: null,
      },
    ),
    ...exchange(
      7,
      "web_read",
      { url: "https://source.test" },
      { text: "latest" },
    ),
  ];
  const views = researchReceiptViews(protocol, { state: "researching" });
  const records = views
    .slice(0, -2)
    .map((v) => JSON.parse(v.content.slice(v.content.indexOf("{"))));
  const definitions = Object.assign({}, ...records.map((r) => r.inventories));
  assert.equal(Object.keys(definitions).length, 2);
  for (const item of Object.values(definitions))
    assert.equal(item.wholeSiteCoverageVerified, false);
  const receipts = records.flatMap((r) => r.receipts);
  assert.deepEqual(
    receipts.map((r) => r.result.query),
    ["first", "second", "changed"],
  );
  assert.equal(receipts[0].result.matchingPaths, 0);
  assert.equal(receipts[1].result.nextOffset, 1);
  assert.equal(receipts[1].result.results[0].path, "/second");
  assert.equal(
    receipts[0].result.indexVersion,
    receipts[1].result.indexVersion,
  );
  assert.notEqual(
    receipts[1].result.indexVersion,
    receipts[2].result.indexVersion,
  );
});

test("overlapping inventory windows carry each unchanged row once and retain changed versions and query proof", () => {
  const row = {
    path: "/story/a",
    urls: ["https://cms.test/en/story/a"],
    variantCount: 7,
  };
  const protocol = [
    ...exchange(
      1,
      "web_inventory",
      { query: "all", offset: 0 },
      {
        ...index,
        query: "all",
        offset: 0,
        nextOffset: 50,
        matchingPaths: 355,
        results: [row],
      },
    ),
    ...exchange(
      3,
      "web_inventory",
      { query: "a", offset: 0 },
      {
        ...index,
        query: "a",
        offset: 0,
        nextOffset: null,
        matchingPaths: 1,
        results: [row],
      },
    ),
    ...exchange(
      5,
      "web_inventory",
      { query: "a", offset: 0 },
      {
        ...index,
        contentHash: "new-version",
        query: "a",
        nextOffset: null,
        matchingPaths: 1,
        results: [row],
      },
    ),
    ...exchange(
      7,
      "web_read",
      { url: "https://source.test/new" },
      { text: "new data" },
    ),
  ];
  const frozen = JSON.stringify(protocol);
  const records = researchReceiptViews(protocol, { state: "researching" })
    .slice(0, -2)
    .map(
      (v) =>
        JSON.parse(v.content.slice(v.content.indexOf("{"))).receipts[0].result,
    );
  assert.deepEqual(records[0].results[0], row);
  assert.deepEqual(records[1].results[0], { sameAs: "context:2#results/0" });
  assert.deepEqual(records[2].results[0], row);
  assert.equal(records[0].nextOffset, 50);
  assert.equal(records[1].matchingPaths, 1);
  assert.equal(records[1].query, "a");
  assert.equal(JSON.stringify(protocol), frozen);
});

test("unmatched, malformed, write and user exchanges remain intact; only committed checkpoints allow body omission", () => {
  const page = exchange(
    1,
    "web_read",
    { url: "https://source.test" },
    { text: "BODY TO KEEP UNTIL COMMITTED", fullTextRef: "context:9" },
  );
  const write = exchange(
    3,
    "file_write",
    { path: "draft.json", content: "manuscript" },
    { sha256: "x" },
  );
  const malformed = exchange(
    5,
    "web_read",
    { url: "https://source.test/bad" },
    {},
  );
  malformed[1].content = "invalid-json";
  const partial = exchange(
    7,
    "web_read",
    { url: "https://source.test/partial" },
    {},
  )[0];
  const protocol = [
    ...page,
    ...write,
    ...malformed,
    { role: "user", content: "Changed user requirements" },
    partial,
  ];
  const projected = researchReceiptViews(protocol, { state: "researching" });
  for (const m of [...write, ...malformed, partial])
    assert.ok(projected.includes(m));
  assert.ok(JSON.stringify(projected).includes("BODY TO KEEP UNTIL COMMITTED"));
  assert.deepEqual(
    researchReceiptViews(protocol, {
      state: "requirements_changed",
      coveredThrough: 10,
    }),
    protocol,
  );
  const committed = JSON.stringify(
    researchReceiptViews(protocol, { state: "researching", coveredThrough: 2 }),
  );
  assert.ok(!committed.includes("BODY TO KEEP UNTIL COMMITTED"));
  assert.ok(committed.includes("context:9"));
  assert.ok(committed.includes("Changed user requirements"));
});

test("the research catalog exposes a single durable delivery interface, even with a small tool list", () => {
  const tools = [
    "file_read",
    "file_write",
    "submit_work",
    "research_checkpoint",
    "web_read",
    "report_runtime_issue",
  ].map((name) => ({ name }));
  const task = {
    goal: "Write research.json and submit_work",
    protocol: [],
    workContract: { kind: "research", research: { version: 1 } },
  };
  const catalog = taskToolCatalog(tools, { role: "研究" }, task);
  assert.ok(catalog.active.some((t) => t.name === "research_checkpoint"));
  assert.ok(catalog.active.some((t) => t.name === "file_read"));
  assert.ok(
    !catalog.active.some((t) => ["file_write", "submit_work"].includes(t.name)),
  );
});

test("old HTTP, find and link payloads are partial archived views; latest and explicitly reread evidence stays exact", () => {
  const body = "UNSAVED-ORIGINAL-EVIDENCE ".repeat(1000);
  const results = Array.from({ length: 8 }, (_, i) => ({
    find: `term-${i}`,
    matches: [{ offset: i * 300, excerpt: body }],
    nextOffset: 42,
  }));
  const links = Array.from({ length: 20 }, (_, i) => ({
    url: `https://source.test/chapter-${i}`,
    title: `Chapter ${i}`,
  }));
  const protocol = [
    ...exchange(
      1,
      "http_request",
      { url: "https://api.test/catalog", method: "GET" },
      { status: 200, text: body },
    ),
    ...exchange(
      3,
      "web_read",
      { url: "https://source.test/book", findAll: ["term"] },
      {
        status: 200,
        fullTextRef: "context:200",
        contentHash: "b".repeat(64),
        results,
        links,
        linkCount: 20,
      },
    ),
    ...exchange(
      5,
      "history_read",
      { ref: "context:200", find: "term" },
      { ref: "context:200", content: body, offset: 0, totalChars: body.length },
    ),
    ...exchange(
      7,
      "http_request",
      { url: "https://api.test/new" },
      { status: 200, text: body },
    ),
  ];
  const original = structuredClone(protocol);
  const projected = researchReceiptViews(protocol, { state: "researching" });
  const parse = (m) =>
    JSON.parse(m.content.slice(m.content.indexOf("{"))).receipts[0].result;
  const http = parse(projected[0]),
    page = parse(projected[1]);
  assert.equal(http.status, 200);
  assert.equal(http.text, body.slice(0, 1000));
  assert.equal(http.contextProjection.originalResultRef, "context:2");
  assert.equal(page.fullTextRef, "context:200");
  assert.equal(page.contextProjection.omitted.results.items, 8);
  assert.equal(page.contextProjection.omitted.links.items, 20);
  assert.equal(page.results[0].nextOffset, 42);
  assert.equal(page.results[0].matches[0].offset, 0);
  assert.equal(parse(projected[2]).content, body);
  assert.deepEqual(projected.slice(-2), protocol.slice(-2));
  assert.deepEqual(protocol, original);
});

test("HTTP mutation, malformed and incomplete batches never become research observations", () => {
  for (const args of [
    { method: "POST", body: "payload" },
    { method: "GET", body: "payload" },
    { method: "DELETE" },
  ]) {
    const mutation = exchange(
      1,
      "http_request",
      { url: "https://api.test", ...args },
      { status: 200, text: "BODY ".repeat(1000) },
    );
    const protocol = [
      ...mutation,
      ...exchange(3, "web_read", {}, { text: "new" }),
    ];
    assert.deepEqual(
      researchReceiptViews(protocol, { state: "researching" }).slice(0, 2),
      mutation,
    );
  }
});

test("projected observations still age earlier native batches, without displacing the newest exchange", () => {
  const native = exchange(
    1,
    "enable_task_tools",
    { names: ["http_request"] },
    { enabled: ["http_request"], diagnostic: "OLD-DIAGNOSTIC ".repeat(1000) },
  );
  const protocol = [
    ...native,
    ...exchange(
      3,
      "http_request",
      { url: "https://api.test/one" },
      { status: 200, text: "old" },
    ),
    ...exchange(5, "web_search", { query: "current" }, { results: [] }),
    ...exchange(
      7,
      "web_read",
      { url: "https://source.test/new" },
      { text: "new" },
    ),
  ];
  const projected = executionReceipts(
    researchReceiptViews(protocol, { state: "researching" }),
    2,
  );
  assert.ok(!JSON.stringify(projected).includes("OLD-DIAGNOSTIC ".repeat(200)));
  assert.ok(JSON.stringify(projected).includes("context:2"));
  assert.deepEqual(projected.slice(-2), protocol.slice(-2));
});

test("inventory compression retains every path and nonredundant URL in the exact source version", () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    path: `/story/${i}`,
    urls: [`https://cms.test/story/${i}`],
    observedVariants: 7,
  }));
  rows.push({ path: "/different", urls: ["https://other.test/unique"] });
  const protocol = [
    ...exchange(
      1,
      "web_inventory",
      { query: "all" },
      { ...index, results: rows, matchingPaths: 31, nextOffset: 31 },
    ),
    ...exchange(3, "web_read", {}, { text: "latest" }),
  ];
  const projected = researchReceiptViews(protocol, { state: "researching" });
  const r = JSON.parse(
    projected[0].content.slice(projected[0].content.indexOf("{")),
  ).receipts[0].result;
  assert.deepEqual(
    r.results.map((v) => v.path),
    rows.map((v) => v.path),
  );
  assert.equal(r.results[0].observedVariants, 7);
  assert.equal(r.rowUrls.origin + r.results[0].path, rows[0].urls[0]);
  assert.deepEqual(r.results.at(-1), rows.at(-1));
  assert.equal(r.nextOffset, 31);
});

test("a shortened HTTP archive envelope continues at the actual retained character offset", () => {
  const protocol = [
    ...exchange(
      1,
      "http_request",
      { url: "https://api.test" },
      {
        historyRef: "context:99",
        content: "x".repeat(4000),
        offset: 0,
        nextOffset: 4000,
        totalChars: 10000,
      },
    ),
    ...exchange(3, "web_read", {}, { text: "latest" }),
  ];
  const projected = researchReceiptViews(protocol, { state: "researching" });
  const r = JSON.parse(
    projected[0].content.slice(projected[0].content.indexOf("{")),
  ).receipts[0].result;
  assert.equal(r.nextOffset, r.content.length);
  assert.equal(r.historyRef, "context:99");
});
