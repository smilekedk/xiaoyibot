import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";

test("conversation previews remain bounded, show root messages and attachments, and survive restart", () => {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(
    path.resolve("test-output/conversation-previews-"),
  );
  let store = new Store(directory);
  try {
    store.message("bot:writer", "assistant", "完整成果".repeat(2000));
    store.message("bot:writer", "assistant", "不要把未完成片段当成成果", {
      interim: true,
    });
    store.put("tasks", { id: "child", parentId: "parent" });
    store.message("bot:writer", "assistant", "子任务内部结果", {
      taskId: "child",
    });
    store.message("bot:writer", "handoff", "移交给主 Bot");
    store.message("group:team", "user", "", { attachments: [{ id: "file" }] });
    store.message("bot:other", "user", "不在本次列表里");
    let result = store.conversationPreviews([
      "bot:writer",
      "group:team",
      "bot:empty",
    ]);
    assert.equal(result["bot:writer"].text, "完整成果".repeat(125));
    assert.equal(result["group:team"].hasAttachments, true);
    assert.ok(result["group:team"].seq > result["bot:writer"].seq);
    assert.equal(result["bot:empty"], undefined);
    assert.equal(result["bot:other"], undefined);
    store.close();
    store = new Store(directory);
    assert.deepEqual(
      store.conversationPreviews(["bot:writer", "group:team"]),
      result,
    );
    store.message("bot:writer", "user", "按最新要求重新整理");
    result = store.conversationPreviews(["bot:writer", "group:team"]);
    assert.equal(result["bot:writer"].text, "按最新要求重新整理");
    assert.ok(result["bot:writer"].seq > result["group:team"].seq);
  } finally {
    store.close();
  }
});
