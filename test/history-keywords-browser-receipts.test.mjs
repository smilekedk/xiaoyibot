import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { browserExecutionReceipts } from "../server/context-receipts.mjs";

test("multi-keyword history queries recover original same-task evidence with explicit partial matching", (t) => {
  const f = controlFixture(t),
    task = f.root(),
    other = f.root();
  const receipt = f.runtime.contexts.archive(task.id, {
    role: "tool",
    _toolName: "browser_action",
    tool_call_id: "create",
    content: JSON.stringify({
      url: "https://site.test/stories/395",
      completedActions: 1,
    }),
  });
  f.runtime.contexts.archive(task.id, {
    role: "tool",
    _toolName: "history_search",
    tool_call_id: "search",
    content: "395 新建 草稿 OLD_SEARCH_ONLY",
  });
  f.runtime.contexts.archive(task.id, {
    role: "assistant",
    tool_calls: [
      {
        id: "search-only",
        function: {
          name: "history_search",
          arguments: JSON.stringify({ query: "395 新建 草稿" }),
        },
      },
    ],
  });
  f.runtime.contexts.archive(other.id, {
    role: "user",
    content: "395 新建 草稿 OTHER_PRIVATE",
  });
  const result = f.runtime.contexts.search(
    { query: "395 新建 草稿", scope: "task" },
    task,
  );
  assert.equal(result.total, 1);
  assert.equal(result.matchMode, "any_keyword");
  assert.deepEqual(result.searchTerms, ["395", "新建", "草稿"]);
  assert.deepEqual(result.entries[0].matchedTerms, ["395"]);
  assert.match(result.entries[0].content, /stories\/395/);
  assert.doesNotMatch(JSON.stringify(result), /OTHER_PRIVATE|OLD_SEARCH_ONLY/);
  assert.match(result.note, /原始工具回执/);
  const exact = f.runtime.contexts.search(
    { query: "stories/395", scope: "task" },
    task,
  );
  assert.equal(exact.matchMode, "exact_phrase");
  assert.equal(exact.total, 1);
  assert.throws(
    () =>
      f.runtime.contexts.search(
        { query: "395", taskId: other.id, scope: "task" },
        task,
      ),
    /无权/,
  );
  assert.equal(
    f.store.searchContext(task.id, "395 新建 草稿", 5).rows.length,
    0,
  );
});

test("browser action receipts survive read noise and report only known execution without field values", () => {
  const action = {
    id: "own:create",
    name: "browser_action",
    status: "done",
    args: {
      actions: [
        { kind: "click", target: "#create", value: "NEVER_SECRET" },
        { kind: "click", target: "#publish", value: "" },
      ],
    },
    result: JSON.stringify({
      url: "https://site.test/stories/395",
      status: "partial",
      completedActions: 1,
      remainingActions: 1,
      writeObservation: { state: "network_error" },
      error: "request interrupted",
    }),
  };
  const calls = [
    action,
    ...Array.from({ length: 100 }, (_, i) => ({
      id: String(i),
      name: "browser_read",
      status: "done",
      result: "{}",
    })),
  ];
  const receipts = browserExecutionReceipts(calls);
  assert.equal(receipts.length, 1);
  assert.deepEqual(receipts[0].completed, [
    { index: 0, kind: "click", target: "#create" },
  ]);
  assert.equal(receipts[0].observedUrl, "https://site.test/stories/395");
  assert.equal(receipts[0].writeState, "network_error");
  assert.equal(receipts[0].remainingActions, 1);
  assert.doesNotMatch(JSON.stringify(receipts), /#publish|NEVER_SECRET/);
  assert.match(receipts[0].note, /不代表已保存或发布/);
  const unknown = browserExecutionReceipts([{ ...action, result: "{}" }])[0];
  assert.equal(unknown.completedActions, null);
  assert.deepEqual(unknown.completed, []);
  const bounded = browserExecutionReceipts(
    Array.from({ length: 30 }, (_, i) => ({ ...action, id: String(i) })),
  );
  assert.equal(bounded.length, 6);
});

test("the coordinator receives its durable browser receipts without another task's actions", (t) => {
  const f = controlFixture(t),
    own = f.root(),
    other = f.root();
  for (const task of [own, other])
    f.store.saveCall({
      id: task.id + ":write",
      taskId: task.id,
      name: "browser_action",
      status: "done",
      args: {
        actions: [
          {
            kind: "click",
            target: task === own ? "#create-own" : "#OTHER_PRIVATE_ACTION",
          },
        ],
      },
      result: JSON.stringify({
        url:
          task === own ? "https://site.test/395" : "https://other.test/private",
        completedActions: 1,
        remainingActions: 0,
      }),
    });
  for (let i = 0; i < 30; i++)
    f.store.saveCall({
      id: own.id + ":" + i,
      taskId: own.id,
      name: "browser_read",
      status: "done",
      args: {},
      result: "{}",
    });
  const context = f.runtime.executionContext(
    f.bot,
    f.store.get("tasks", own.id),
    undefined,
    true,
  );
  assert.match(context, /#create-own/);
  assert.match(context, /https:\/\/site.test\/395/);
  assert.doesNotMatch(context, /OTHER_PRIVATE_ACTION|other.test\/private/);
});
