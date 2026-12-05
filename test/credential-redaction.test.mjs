import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync } from "node:fs";
import path from "node:path";
import { Vault } from "../server/vault.mjs";

test("transient passwords are not persisted and short values do not corrupt protocol control fields", () => {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/transient-vault-"));
  const vault = new Vault(directory);
  for (const value of ["bot", "assistant", "123", "approved"])
    vault.rememberTransient(value);
  const result = JSON.parse(
    vault.redact({
      role: "assistant",
      status: "approved",
      botId: "bot_123-456",
      content: "password=123; account=bot; secret=assistant; other=approved",
      tool_calls: [
        {
          id: "xy_123_call",
          type: "function",
          function: {
            name: "browser_read",
            arguments: JSON.stringify({ pageId: "page_123-456", text: "123" }),
          },
        },
      ],
    }),
  );
  assert.equal(result.role, "assistant");
  assert.equal(result.botId, "bot_123-456");
  assert.equal(result.status, "approved");
  assert.equal(
    result.content,
    "password=[REDACTED]; account=[REDACTED]; secret=[REDACTED]; other=[REDACTED]",
  );
  assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), {
    pageId: "page_123-456",
    text: "[REDACTED]",
  });
  assert.equal(existsSync(path.join(directory, "credentials.json")), false);
  const external = JSON.parse(
    vault.redact(
      { id: "bot_123-456", role: "assistant", model: "123" },
      { preserveMetadata: false },
    ),
  );
  assert.equal(external.id, "[REDACTED]_[REDACTED]-456");
  assert.equal(external.role, "[REDACTED]");
  assert.equal(external.model, "[REDACTED]");
});
