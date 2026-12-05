import test from "node:test";
import assert from "node:assert/strict";
import { executionReceipts } from "../server/context-receipts.mjs";

const sum = "a".repeat(64),
  taskId = "task-author";
const group = (id, name, args, result) => [
  {
    role: "assistant",
    _contextId: id * 2,
    reasoning_content: "native reasoning",
    tool_calls: [
      {
        id: "call-" + id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  },
  {
    role: "tool",
    _contextId: id * 2 + 1,
    _toolName: name,
    tool_call_id: "call-" + id,
    content: JSON.stringify(result),
  },
];
const source = {
  status: 200,
  url: "https://different-site.test/map.xml",
  contentHash: sum,
  sitemapIndexRef: "context:100",
  rawLocationsRef: "context:101",
  sourceXmlRef: "context:102",
  text: "INDEX-PREVIEW",
  inventory: {
    inventoryId: "index-A",
    sourceKind: "urlset",
    sourceComplete: true,
    wholeSiteCoverageVerified: false,
  },
};
const query = {
  inventoryId: "index-A",
  sourceUrl: source.url,
  contentHash: sum,
  sourceComplete: true,
  wholeSiteCoverageVerified: false,
  cached: true,
  sourceKind: "urlset",
  query: "candidate",
  matchingPaths: 1,
  results: [
    {
      path: "/candidate-old",
      urls: ["https://different-site.test/candidate-old"],
    },
  ],
};
function protocol(ref = `call:${taskId}:call-1`, q = query, args = {}) {
  return [
    ...group(1, "web_read", { url: source.url }, source),
    ...group(
      2,
      "history_read",
      { ref, ...args },
      {
        ref,
        offset: 0,
        totalChars: 8000,
        content: "DIRECTORY-URL ".repeat(400),
      },
    ),
    ...group(
      3,
      "web_inventory",
      { inventoryId: "index-A", query: "candidate" },
      q,
    ),
    ...group(
      4,
      "history_read",
      { ref: "context:fact" },
      {
        ref: "context:fact",
        offset: 0,
        totalChars: 3000,
        content: "FACT-EVIDENCE ".repeat(180),
      },
    ),
    ...group(
      5,
      "file_write",
      { path: "out/final.json" },
      {
        path: "out/final.json",
        sha256: sum,
        json: {
          valid: true,
          fields: [{ pointer: "/en/body", type: "string" }],
        },
        writtenFields: [
          { pointer: "/en/body", content: "CURRENT-DRAFT ".repeat(100) },
        ],
      },
    ),
    ...group(
      6,
      "text_stats",
      {},
      { textRef: "context:stats", sha256: sum, characters: 1300 },
    ),
  ];
}
const project = (p, id = taskId) =>
  executionReceipts(p, 1, "G:/test", false, true, id);

test("queried directory pages stop traveling with the draft while exact facts, draft, query hits and latest native turn remain", () => {
  const p = protocol(),
    original = JSON.stringify(p),
    views = project(p),
    wire = JSON.stringify(views);
  assert.ok(!wire.includes("DIRECTORY-URL"));
  for (const text of [
    "FACT-EVIDENCE",
    "CURRENT-DRAFT",
    "/candidate-old",
    "wholeSiteCoverageVerified",
    "原 ref",
  ])
    assert.ok(wire.includes(text), text);
  assert.ok(
    views
      .map((m) => m.content || "")
      .join("\n")
      .includes('"wholeSiteCoverageVerified":false'),
  );
  assert.deepEqual(views.slice(-2), p.slice(-2));
  assert.equal(
    JSON.stringify(p),
    original,
    "projection cannot destroy the archive",
  );
});

test("unqueried/changed/failed inventory, other-task call refs, source XML and focused fact reads are not treated as disposable directory pages", () => {
  const cases = [
    protocol(undefined, { ...query, contentHash: "b".repeat(64) }),
    protocol(undefined, { ...query, error: "unavailable" }),
    protocol(undefined, { ...query, sourceComplete: false }),
    protocol("call:other-task:call-1"),
    protocol("context:102"),
    protocol("context:100", query, { findAll: ["specific evidence"] }),
  ];
  for (const p of cases)
    assert.ok(JSON.stringify(project(p)).includes("DIRECTORY-URL"));
  assert.ok(
    JSON.stringify(project(protocol(), "other-task")).includes("DIRECTORY-URL"),
  );
});

test("latest explicit directory page remains in its complete native tool exchange", () => {
  const p = protocol();
  p.push(
    ...group(
      7,
      "history_read",
      { ref: "context:100" },
      {
        ref: "context:100",
        offset: 0,
        totalChars: 8000,
        content: "LATEST-DIRECTORY ".repeat(200),
      },
    ),
  );
  assert.deepEqual(project(p).slice(-2), p.slice(-2));
});
