import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import {
  publicationFillPreparation,
  publicationFillExtras,
  publicationPhaseTask,
} from "../server/reviewed-publication.mjs";
import { taskToolCatalog } from "../server/model-tool-scope.mjs";
const origin = "https://site.example";
const read = (i, extra = {}) => ({
  role: "tool",
  _toolName: "browser_read",
  tool_call_id: "read-" + i,
  _contextId: 10 + i,
  content: JSON.stringify({
    pageId: "p",
    url: origin + "/edit/395",
    inputs: [
      {
        tag: "DIV",
        contentEditable: true,
        selector: "#body",
        visible: true,
        disabled: false,
      },
    ],
    ...extra,
  }),
});
const approved = {
  role: "tool",
  _toolName: "wait_for_tasks",
  _contextId: 2,
  content: JSON.stringify([
    {
      status: "completed",
      contentReview: {
        verdict: "pass",
        independent: true,
        files: [{ path: "draft.json", sha256: "a".repeat(64) }],
      },
    },
  ]),
};
const task = () => ({
  id: "root",
  botId: "main",
  rootId: "root",
  steps: 10,
  source: "chat",
  conversationId: "bot:main",
  goal: "自主派活写一篇文章，独立审核并发布",
  knowledgeContext: { siteOrigin: origin },
  protocol: [
    {
      role: "user",
      _contextId: 1,
      content: "自主派活写一篇文章，独立审核并发布",
    },
    approved,
    ...Array.from({ length: 6 }, (_, i) => read(i)),
  ],
});

test("opening and reading the same page cannot reset the supplemental observation allowance", () => {
  const current = task();
  const appendRead = (name, pageId, includePageId = true) => {
    const i = current.protocol.length + 100;
    const reply = read(i, { pageId: includePageId ? pageId : undefined });
    reply._toolName = name;
    current.protocol.push(
      {
        role: "assistant",
        _contextId: i,
        tool_calls: [
          {
            id: reply.tool_call_id,
            type: "function",
            function: {
              name,
              arguments: JSON.stringify(
                name === "browser_read"
                  ? { pageId }
                  : { url: origin + "/edit/395" },
              ),
            },
          },
        ],
      },
      reply,
    );
    return publicationFillPreparation(current);
  };
  const initial = publicationFillPreparation(current);
  current.publicationFillKey = initial.key;
  current.publicationFillReadStart = initial.reads;
  const opened = appendRead("browser_open", "p");
  assert.equal(opened.key, initial.key);
  // Older browser_read receipts omit pageId; the paired call still identifies it.
  const readBack = appendRead("browser_read", "p", false);
  assert.equal(readBack.key, initial.key);
  assert.equal(publicationFillExtras(current, readBack), false);
  const distinct = appendRead("browser_read", "another-page", false);
  assert.notEqual(
    distinct.key,
    initial.key,
    "different pages retain distinct observation scopes",
  );
});

test("a reviewed coordinator moves from six observations to filling before any body binding exists", (t) => {
  const f = controlFixture(t),
    current = task();
  const catalog = (next) =>
    taskToolCatalog([...f.runtime.tools.values()], f.bot, next);
  assert.equal(publicationFillPreparation(current).reads, 6);
  const focused = catalog(current);
  assert.equal(focused.phase, "publish_fill");
  assert.equal(
    taskToolCatalog(
      [...f.runtime.tools.values()],
      f.bot,
      current,
      undefined,
      "assign",
    ).phase,
    "publish_fill",
    "a restored final-review receipt takes precedence over an initial assignment hint",
  );
  for (const name of [
    "browser_fill_from_file",
    "browser_action",
    "enable_task_tools",
    "ask_user",
    "report_runtime_issue",
  ])
    assert.ok(
      focused.active.some((t) => t.name === name),
      name,
    );
  for (const name of [
    "history_search",
    "history_read",
    "browser_read",
    "file_read",
    "request_content_review",
    "browser_publish_reviewed",
  ])
    assert.ok(!focused.active.some((t) => t.name === name), name);
  assert.notEqual(
    catalog({
      ...current,
      protocol: current.protocol.filter((m) => m !== approved),
    }).phase,
    "publish_fill",
    "reads alone do not imply approved publication",
  );
  assert.equal(
    publicationFillPreparation({
      ...current,
      protocol: current.protocol.slice(0, -1),
    }),
    undefined,
  );
  for (const patch of [
    { parentId: "other" },
    { steering: [{ content: "change" }] },
    { teamInbox: [{}] },
    { publicationSubmissions: { one: { state: "responded" } } },
  ])
    assert.equal(
      publicationFillPreparation({ ...current, ...patch }),
      undefined,
    );
  for (const extra of [
    { inputs: [] },
    { inputs: [{ tag: "INPUT", visible: true, disabled: true }] },
    { activeOverlay: { label: "Login" } },
    { error: "page closed" },
    { url: "https://other.example/edit" },
  ])
    assert.equal(
      publicationFillPreparation({
        ...current,
        protocol: [...current.protocol, read(9, extra)],
      }),
      undefined,
    );
  assert.equal(
    publicationFillPreparation({
      ...current,
      protocol: [
        ...current.protocol,
        { role: "user", content: "不要修改或发布" },
      ],
    }),
    undefined,
  );
  assert.equal(current.reviewedPublicationDrafts, undefined);
  const original = task();
  original.goal += "。不要修改或发布已有的未完成稿件。";
  original.protocol[0].content = "当前目标：\n" + original.goal;
  assert.ok(
    publicationFillPreparation(original),
    "leaving old drafts alone is not a stop instruction for the new article",
  );
});

test("first-fill supplemental reads are bounded, checkpointing cannot renew them, and new actions restore observation", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  f.store.patch("tasks", root.id, {
    ...task(),
    id: root.id,
    rootId: root.id,
    botId: root.botId,
    conversationId: "bot:" + root.botId,
  });
  const current = () => f.store.get("tasks", root.id);
  const catalog = () =>
    taskToolCatalog([...f.runtime.tools.values()], f.bot, current());
  const enabled = await f.exec(current(), "enable_task_tools", {
    names: ["browser_read", "file_read"],
  });
  assert.deepEqual(enabled.enabled, ["browser_read", "file_read"]);
  assert.ok(catalog().active.some((t) => t.name === "browser_read"));
  f.store.patch("tasks", root.id, {
    protocol: [
      ...current().protocol,
      read(10),
      read(11),
      {
        role: "tool",
        _toolName: "context_checkpoint",
        content: '{"saved":true}',
      },
    ],
  });
  assert.ok(!catalog().active.some((t) => t.name === "browser_read"));
  const refused = await f.exec(current(), "enable_task_tools", {
    names: ["browser_read"],
  });
  assert.deepEqual(refused.enabled, []);
  assert.equal(refused.next, "browser_fill_from_file");
  f.store.patch("tasks", root.id, {
    protocol: [
      ...current().protocol,
      {
        role: "tool",
        _toolName: "browser_action",
        _contextId: 99,
        content: '{"completedActions":1}',
      },
    ],
  });
  assert.notEqual(catalog().phase, "publish_fill");
  assert.ok(catalog().active.some((t) => t.name === "browser_read"));
});

test("first-fill routing uses durable task-local observations after compaction and restart", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  f.store.patch("tasks", root.id, {
    ...task(),
    id: root.id,
    rootId: root.id,
    botId: root.botId,
    conversationId: "bot:" + root.botId,
    protocol: [],
  });
  f.runtime.contexts.append(
    root.id,
    task().protocol.map(({ _contextId, ...m }) => m),
  );
  const state = () =>
    publicationPhaseTask(f.store.get("tasks", root.id), f.store);
  const key = publicationFillPreparation(state()).key;
  f.store.patch("tasks", root.id, {
    protocol: f.store.get("tasks", root.id).protocol.slice(-2),
  });
  await f.restart();
  assert.equal(publicationFillPreparation(state()).key, key);
  const other = f.root();
  f.store.patch("tasks", other.id, {
    knowledgeContext: { siteOrigin: origin },
  });
  assert.equal(
    publicationFillPreparation(
      publicationPhaseTask(f.store.get("tasks", other.id), f.store),
    ),
    undefined,
  );
});
