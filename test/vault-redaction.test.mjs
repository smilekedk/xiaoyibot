import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";

test("redaction covers stored/transient variants and refreshes after secret changes", (t) => {
  const { vault } = controlFixture(t);
  const stored = 'private-\"quote\\slash\n中文',
    transient = "session:临时 /token";
  vault.set("test-key", stored);
  vault.rememberTransient(transient);
  const forms = (value) => [
    value,
    JSON.stringify(value).slice(1, -1),
    encodeURIComponent(value),
  ];
  const result = JSON.parse(
    vault.redact({
      role: "assistant",
      id: "task_fixture",
      content: [...forms(stored), ...forms(transient)].join(" | "),
      arguments: JSON.stringify({
        value: stored,
        url: encodeURIComponent(transient),
      }),
      rows: Array.from({ length: 40 }, () => ({
        text: stored + ";" + transient,
      })),
    }),
  );
  assert.equal(result.role, "assistant");
  assert.equal(result.id, "task_fixture");
  assert.equal(result.content, Array(6).fill("[REDACTED]").join(" | "));
  assert.deepEqual(JSON.parse(result.arguments), {
    value: "[REDACTED]",
    url: "[REDACTED]",
  });
  assert.ok(result.rows.every((row) => row.text === "[REDACTED];[REDACTED]"));
  vault.set("test-key", "replacement-secret");
  vault.rememberTransient("later-secret");
  assert.equal(
    vault.redact("replacement-secret later-secret"),
    "[REDACTED] [REDACTED]",
  );
});

test("metadata still uses stored secrets while ordinary content also removes short transient strings", (t) => {
  const { vault } = controlFixture(t);
  vault.rememberTransient("123");
  assert.deepEqual(
    JSON.parse(
      vault.redact({ id: "task_123", role: "assistant", content: "value 123" }),
    ),
    { id: "task_123", role: "assistant", content: "value [REDACTED]" },
  );
  vault.set("stored-id", "task_123");
  assert.equal(JSON.parse(vault.redact({ id: "task_123" })).id, "[REDACTED]");
});
