import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { inspectJson } from "../server/structured-text.mjs";

test("JSON drafts report parsed field counts and support paged decoded reads without terminal approval", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const body = "## One\n\nA well-known story.\n\n## Two\n\nAnother story. 中文";
  const source = JSON.stringify({
    en: { body },
    ja: { body: "## 一\n\n日本語。" },
    "a/b": { "~key": 'quoted "value"' },
  });
  const written = await f.exec(root, "file_write", {
    path: "draft.json",
    content: source,
    expectedHash: "",
  });
  assert.equal(written.json.valid, true);
  const field = written.json.fields.find((x) => x.pointer === "/en/body");
  assert.equal(field.statistics.latinWords, 7);
  assert.equal(field.statistics.markdownHeadings, 2);
  f.runtime.saveBot({ id: f.bot.id, accessMode: "read_only" });
  const read = await f.exec(root, "file_read", {
    path: "draft.json",
    jsonPointer: "/en/body",
    limit: 4,
  });
  assert.equal(read.content, body.slice(0, 4));
  assert.equal(read.nextOffset, 4);
  assert.equal(read.sha256, written.sha256);
  assert.equal(read.statistics.latinWords, field.statistics.latinWords);
  assert.equal(read.json.valid, true);
  const quoted = await f.exec(root, "file_read", {
    path: "draft.json",
    jsonPointer: "/a~1b/~0key",
  });
  assert.equal(quoted.content, 'quoted "value"');
  assert.equal(f.store.all("approvals").length, 0);
  assert.match(
    (
      await f.exec(root, "file_read", {
        path: "draft.json",
        jsonPointer: "/__proto__/x",
      })
    ).error,
    /没有字段/,
  );
  assert.match(
    (
      await f.exec(root, "file_read", {
        path: "../outside.json",
        jsonPointer: "/en",
      })
    ).error,
    /工作|目录|范围/,
  );
  f.store.patch("settings", "global", { operationPolicy: "ask_all" });
  await assert.rejects(
    f.exec(root, "file_read", { path: "draft.json", jsonPointer: "/en/body" }),
    (e) => e.status === "waiting_approval",
  );
});

test("JSON inspection reports malformed content, bounds metadata and never executes embedded code", () => {
  assert.equal(inspectJson('{"body":"bad\\q"}').valid, false);
  const embedded = inspectJson(
    '\uFEFF{"__proto__":{"value":"process.exit()"},"body":"$(Remove-Item .)"}',
  );
  assert.equal(embedded.valid, true);
  assert.ok(!JSON.stringify(embedded).includes("process.exit"));
  assert.equal(
    inspectJson(JSON.stringify(Array.from({ length: 1000 }, (_, i) => i)))
      .fields.length,
    96,
  );
  assert.equal(
    inspectJson(JSON.stringify(Array.from({ length: 1000 }, (_, i) => i)))
      .truncated,
    true,
  );
});
