import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { executionReceipts } from "../server/context-receipts.mjs";
import { fileReadProgress } from "../server/file-read-progress.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
function write(id, body, error) {
  const content = JSON.stringify({ en: { body } });
  return [
    {
      role: "assistant",
      _contextId: id,
      reasoning_content: "Draft analysis. ".repeat(100),
      tool_calls: [
        {
          id: `call-${id}`,
          type: "function",
          function: {
            name: "file_write",
            arguments: JSON.stringify({
              path: "draft.json",
              content,
              expectedHash: "",
            }),
          },
        },
      ],
    },
    {
      role: "tool",
      _contextId: id + 1,
      _toolName: "file_write",
      tool_call_id: `call-${id}`,
      content: JSON.stringify(
        error
          ? { error }
          : {
              path: "draft.json",
              sha256: hash(content),
              manuscriptBodies: [
                {
                  pointer: "/en/body",
                  language: "en",
                  nonempty: true,
                  statistics: { characters: body.length },
                },
              ],
              json: {
                valid: true,
                fields: [{ pointer: "/en/body", type: "string" }],
              },
              writtenFields: {
                sections: [
                  {
                    pointer: "/en/body",
                    content: body.slice(0, 1000),
                    offset: 0,
                    totalCharacters: body.length,
                    nextOffset: 1000,
                  },
                ],
              },
            },
      ),
    },
  ];
}
const views = (protocol, stage = "revise", editor = true) =>
  executionReceipts(protocol, 1, ".", false, editor, "writer", stage);

test("a completed current write carries the exact draft once, hash and counts; old drafts are superseded", () => {
  const old = "OBSOLETE-PROSE ".repeat(500),
    current = "CURRENT-PROSE ".repeat(400);
  const protocol = [...write(1, old), ...write(3, current)];
  const frozen = structuredClone(protocol),
    projected = views(protocol);
  const receipt = JSON.parse(
    projected.at(-1).content.slice(projected.at(-1).content.indexOf("{")),
  );
  const result = receipt.calls[0].result;
  assert.equal(result.content, JSON.stringify({ en: { body: current } }));
  assert.equal(result.sha256, hash(result.content));
  assert.equal(
    result.manuscriptBodies[0].statistics.characters,
    current.length,
  );
  assert.equal(result.writtenFields, undefined);
  assert.ok(!JSON.stringify(projected).includes("OBSOLETE-PROSE"));
  const progress = fileReadProgress(projected, ".");
  assert.ok(progress.includes('"complete":true'));
  assert.ok(progress.includes(result.sha256));
  assert.deepEqual(protocol, frozen);
});

test("failed or incomplete current writes keep exact attempted edits and errors, and reviewers keep native exchanges", () => {
  const attempt = write(
    1,
    "ATTEMPT ".repeat(500),
    "Expected hash mismatch; file unchanged",
  );
  assert.deepEqual(views(attempt), attempt);
  const incomplete = write(1, "INCOMPLETE ".repeat(500)).slice(0, 1);
  assert.deepEqual(views(incomplete), incomplete);
  const current = write(1, "CURRENT ".repeat(500));
  assert.deepEqual(views(current, "review"), current);
  assert.deepEqual(views(current, "deliver", false), current);
});

test("hash changes do not authorize reconstructing a current full file from old write arguments", () => {
  const protocol = write(1, "BODY ".repeat(500));
  const result = JSON.parse(protocol[1].content);
  result.sha256 = "f".repeat(64);
  protocol[1].content = JSON.stringify(result);
  const projected = views(protocol),
    text = projected[0].content;
  const receipt = JSON.parse(text.slice(text.indexOf("{"))).calls[0].result;
  assert.equal(receipt.content, undefined);
  assert.equal(receipt.writtenFields.sections[0].content.length, 1000);
  assert.ok(fileReadProgress(projected, ".").includes('"complete":false'));
});

test("mixed batches and user corrections remain attached to the actual current write", () => {
  const protocol = write(1, "BODY ".repeat(500));
  protocol[0].tool_calls.push({
    id: "other",
    type: "function",
    function: {
      name: "send_task_message",
      arguments: '{"message":"Check this"}',
    },
  });
  protocol.push(
    {
      role: "tool",
      _contextId: 3,
      _toolName: "send_task_message",
      tool_call_id: "other",
      content: '{"delivered":true}',
    },
    {
      role: "user",
      _contextId: 4,
      content: "Keep the latest user constraint exactly.",
    },
  );
  assert.deepEqual(views(protocol), protocol);
});
