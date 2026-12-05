import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  retainedFileResults,
  executionReceipts,
} from "../server/context-receipts.mjs";
import { controlFixture } from "./control-fixture.mjs";

function read(id, file, data, args = {}) {
  return [
    {
      role: "assistant",
      _contextId: `${id}-a`,
      reasoning_content: "r".repeat(6000),
      tool_calls: [
        {
          id,
          type: "function",
          function: {
            name: "file_read",
            arguments: JSON.stringify({ path: file, ...args }),
          },
        },
      ],
    },
    {
      role: "tool",
      _contextId: `${id}-b`,
      tool_call_id: id,
      content: JSON.stringify(data),
    },
  ];
}

test("duplicate batch reads send the full draft once even in the two recent exchanges; originals and missing fields stay available", () => {
  const args = { jsonPointers: ["/intro", "/absent"] };
  const data = {
    path: "draft.json",
    sha256: "first",
    sections: [{ pointer: "/intro", content: "reviewed text ".repeat(800) }],
    selectedPointers: ["/intro"],
    missingPointers: ["/absent"],
    partial: true,
  };
  const protocol = [
    ...read("A", "draft.json", data, args),
    ...read("B", "draft.json", data, args),
  ];
  const wire = executionReceipts(protocol);
  const compact = JSON.parse(wire[1].content);
  assert.equal(compact.fullResultRef, "context:B-b");
  assert.deepEqual(compact.missingPointers, ["/absent"]);
  assert.deepEqual(JSON.parse(wire[3].content), data);
  assert.ok(wire[1].content.length < protocol[1].content.length / 10);
  assert.deepEqual(JSON.parse(protocol[1].content), data);
  const changed = executionReceipts([
    ...read("A", "draft.json", data, args),
    ...read("C", "draft.json", { ...data, sha256: "changed" }, args),
  ]);
  assert.equal(JSON.parse(changed[1].content).repeated, undefined);
});
test("same-version statistics never evict the manuscript text and changed hashes still invalidate it", () => {
  for (const batch of [false, true]) {
    const pointer = "/en/body",
      body = "Verified original prose. ".repeat(300);
    const args = batch ? { jsonPointers: [pointer] } : { jsonPointer: pointer };
    const content = batch
      ? {
          sections: [
            {
              pointer,
              content: body,
              offset: 0,
              nextOffset: null,
              hasMore: false,
            },
          ],
        }
      : {
          selectedPointer: pointer,
          content: body,
          offset: 0,
          nextOffset: null,
          hasMore: false,
        };
    const original = read(
      "original",
      "draft.json",
      { path: "draft.json", sha256: "v1", ...content },
      args,
    );
    const counts = batch
      ? {
          sections: [
            {
              pointer,
              content: "",
              contentOmitted: true,
              statistics: { characters: body.length },
              matches: [{ text: "Verified", count: 300, offsets: [0] }],
            },
          ],
        }
      : {
          content: "",
          contentOmitted: true,
          selectedPointer: pointer,
          nextOffset: null,
          statistics: { characters: body.length },
          matches: [{ text: "Verified", count: 300, offsets: [0] }],
        };
    const metadata = read(
      "counts",
      "draft.json",
      { path: "draft.json", sha256: "v1", ...counts },
      { ...args, statisticsOnly: true, findAll: ["Verified"] },
    );
    const protocol = [...original, ...metadata];
    assert(retainedFileResults(protocol, undefined, true).has(original[1]));
    const wire = JSON.stringify(
      executionReceipts(protocol, 0, undefined, false, true),
    );
    assert(wire.includes(body), "actual prose remains available");
    assert(wire.includes("Verified"));
    const changed = read(
      "changed",
      "draft.json",
      { path: "draft.json", sha256: "v2", ...counts },
      { ...args, statisticsOnly: true },
    );
    assert(
      !retainedFileResults([...protocol, ...changed], undefined, true).has(
        original[1],
      ),
    );
  }
});

test("file retention recognizes dot, absolute and Windows case aliases without conflating directories", () => {
  const workspace = path.resolve("test-output/context-alias"),
    whole = "OLD".repeat(3000) + "OLD_END";
  const aliases = [
    "./draft.txt",
    "folder/../draft.txt",
    path.join(workspace, "draft.txt"),
  ];
  if (process.platform === "win32")
    aliases.push(path.join(workspace, "DRAFT.TXT").toUpperCase());
  for (const alias of aliases) {
    const old = read("old", "draft.txt", {
      content: whole,
      sha256: "v1",
      nextOffset: null,
    });
    const fresh = read(
      "new",
      alias,
      { content: "new section", sha256: "v2", nextOffset: 200 },
      { offset: 100 },
    );
    const protocol = [...old, ...fresh],
      original = JSON.stringify(protocol);
    const retained = retainedFileResults(protocol, workspace);
    assert.equal(retained.has(old[1]), false, alias);
    assert.equal(retained.has(fresh[1]), true, alias);
    assert.equal(
      JSON.stringify(protocol),
      original,
      "archive input must not change",
    );
    assert.doesNotMatch(
      JSON.stringify(executionReceipts(protocol, 1, workspace)),
      /OLD_END/,
    );
  }
  const separate = [
    ...read("one", "draft.txt", {
      content: whole,
      sha256: "v1",
      nextOffset: null,
    }),
    ...read("two", "other/draft.txt", {
      content: "separate",
      sha256: "v2",
      nextOffset: null,
    }),
  ];
  assert.equal(retainedFileResults(separate, workspace).size, 2);
});

test("parsed document versions retain current whole text, replace stale full views and distrust missing hashes", () => {
  for (const extension of ["pdf", "docx", "png"]) {
    const full = read("full", `source.${extension}`, {
      sourceSha256: "v1",
      content: "full",
      nextOffset: null,
    });
    const partial = read(
      "partial",
      `./source.${extension}`,
      { sourceSha256: "v1", content: "part", nextOffset: 200 },
      { offset: 100 },
    );
    const same = retainedFileResults([...full, ...partial]);
    assert.equal(same.has(full[1]), true);
    assert.equal(same.has(partial[1]), false);
    const revised = read(
      "revised",
      `source.${extension}`,
      { sourceSha256: "v2", content: "new part", nextOffset: 200 },
      { offset: 100 },
    );
    assert.deepEqual(
      [...retainedFileResults([...full, ...partial, ...revised])],
      [revised[1]],
    );
    const unknown = read(
      "unknown",
      `source.${extension}`,
      { content: "unknown", nextOffset: 200 },
      { offset: 100 },
    );
    assert.deepEqual(
      [...retainedFileResults([...full, ...unknown])],
      [unknown[1]],
    );
  }
});

test("real context preparation uses workspace identity for parsed-document revisions and preserves originals", (t) => {
  const f = controlFixture(t),
    root = f.root(),
    oldText = "old ".repeat(2000) + "OBSOLETE_FULL_END";
  f.runtime.contexts.append(
    root.id,
    read("old", "source.pdf", {
      sourceSha256: "v1",
      content: oldText,
      nextOffset: null,
    }),
  );
  f.runtime.contexts.append(
    root.id,
    read(
      "new",
      path.join(f.runtime.workspace, "source.pdf"),
      { sourceSha256: "v2", content: "CURRENT_PART", nextOffset: 200 },
      { offset: 100 },
    ),
  );
  f.runtime.contexts.append(
    root.id,
    read("other1", "other1.txt", { content: "1", sha256: "1" }),
  );
  f.runtime.contexts.append(
    root.id,
    read("other2", "other2.txt", { content: "2", sha256: "2" }),
  );
  const prepared = f.runtime.contexts.prepare(
    f.store.get("tasks", root.id),
    f.bot,
    "按新版本工作",
    [],
  );
  assert.doesNotMatch(JSON.stringify(prepared), /OBSOLETE_FULL_END/);
  assert.match(JSON.stringify(prepared), /CURRENT_PART/);
  assert.match(
    JSON.stringify(f.store.get("tasks", root.id).protocol),
    /OBSOLETE_FULL_END/,
  );
});
