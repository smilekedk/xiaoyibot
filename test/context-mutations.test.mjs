import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  retainedFileResults,
  executionReceipts,
} from "../server/context-receipts.mjs";
const workspace = path.resolve("test-output/context-mutations");
function call(id, name, args, result) {
  return [
    {
      role: "assistant",
      _contextId: id + "-a",
      reasoning_content: "reason ".repeat(1000),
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
      _contextId: id + "-b",
      tool_call_id: id,
      content: JSON.stringify(result),
    },
  ];
}
const read = (id, file, version) =>
  call(
    id,
    "file_read",
    { path: file },
    {
      sha256: version,
      content: "original ".repeat(1000) + "OLD_SOURCE_END",
      nextOffset: null,
    },
  );
test("successful writes invalidate superseded retained source across path aliases without changing archives", () => {
  for (const alias of ["./draft.json", path.join(workspace, "draft.json")]) {
    const old = read("old", "draft.json", "v1");
    const protocol = [
      ...old,
      ...call(
        "write",
        "file_write",
        {
          path: alias,
          expectedHash: "v1",
          jsonEdits: [{ pointer: "/body", value: "new" }],
        },
        { sha256: "v2" },
      ),
      ...call("other", "text_stats", { text: "other" }, { characters: 5 }),
    ];
    const archived = JSON.stringify(protocol);
    assert.equal(retainedFileResults(protocol, workspace).has(old[1]), false);
    assert.doesNotMatch(
      JSON.stringify(executionReceipts(protocol, 1, workspace)),
      /OLD_SOURCE_END/,
    );
    assert.match(
      JSON.stringify(executionReceipts(protocol, 1, workspace)),
      /v2/,
    );
    assert.equal(JSON.stringify(protocol), archived);
    const fresh = read("fresh", "draft.json", "v2");
    assert.deepEqual(
      [...retainedFileResults([...protocol, ...fresh], workspace)],
      [fresh[1]],
    );
  }
});
test("failed, pending, unrelated and unchanged writes do not evict a valid source", () => {
  const old = read("old", "draft.json", "v1");
  for (const following of [
    call(
      "failed",
      "file_write",
      { path: "draft.json" },
      { error: "exact text did not match", noEffect: true },
    ),
    call(
      "pending",
      "file_write",
      { path: "draft.json" },
      { sha256: "v2" },
    ).slice(0, 1),
    call("other", "file_write", { path: "other/draft.json" }, { sha256: "v2" }),
    call("same", "file_write", { path: "draft.json" }, { sha256: "v1" }),
  ])
    assert.equal(
      retainedFileResults([...old, ...following], workspace).has(old[1]),
      true,
    );
});
test("delete and move invalidate source while copy preserves source and replaces destination versions", () => {
  for (const operation of ["delete", "move", "copy"]) {
    const old = read("old", "draft.json", "v1"),
      destination = read("destination", "out/draft.json", "stale");
    const mutation = call(
      "change",
      "file_" + operation,
      operation === "delete"
        ? { path: "draft.json" }
        : { source: "draft.json", destination: "out/draft.json" },
      operation === "delete"
        ? { deleted: true, sha256: "v1" }
        : { operation, sha256: "v1" },
    );
    const kept = retainedFileResults(
      [...old, ...destination, ...mutation],
      workspace,
    );
    assert.equal(kept.has(old[1]), operation === "copy");
    assert.equal(kept.has(destination[1]), operation === "delete");
  }
});
