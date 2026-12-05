import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { taskToolCatalog } from "../server/model-tool-scope.mjs";
import {
  publicationPreparation,
  publicationPhaseTask,
  mergeReviewedFields,
  assertUnambiguousReviewedFields,
} from "../server/reviewed-publication.mjs";

const signed = {
  [JSON.stringify(["https://site.example", "article"])]: {
    fields: [
      {
        path: "en.json",
        sha256: "a".repeat(64),
        pointer: "/en/body",
        target: "#body",
        before: ["#en"],
      },
    ],
  },
};
const protocol = [
  {
    role: "tool",
    _toolName: "browser_fill_from_file",
    tool_call_id: "signed-fill",
    _contextId: 1,
    content: JSON.stringify({ status: "completed" }),
  },
  ...Array.from({ length: 4 }, (_, i) => ({
    role: "tool",
    _toolName: "browser_read",
    tool_call_id: "read-" + i,
    content: "{}",
  })),
];

test("compacted observations still narrow publication via task-local durable history, with new corrections and writes taking precedence", async (t) => {
  const f = controlFixture(t);
  const root = f.root();
  f.store.patch("tasks", root.id, {
    knowledgeContext: { siteOrigin: "https://site.example" },
    reviewedPublicationDrafts: signed,
    publicationSubmissions: {
      one: {
        state: "rejected",
        status: 400,
        origin: "https://site.example",
        slug: "article",
        callId: "rejected",
      },
    },
  });
  f.runtime.contexts.append(root.id, [
    { role: "user", content: "修复实际缺项后继续发布同一篇" },
    ...protocol.slice(1),
    { role: "assistant", content: "刚切到最后一个页签" },
    {
      role: "tool",
      _toolName: "browser_action",
      content: '{"status":"completed"}',
    },
  ]);
  const saved = f.store.get("tasks", root.id);
  f.store.patch("tasks", root.id, {
    protocol: saved.protocol
      .filter((m) => m.role === "user")
      .concat(saved.protocol.slice(-2)),
  });
  const state = () =>
    publicationPhaseTask(f.store.get("tasks", root.id), f.store);
  assert.equal(
    publicationPreparation(f.store.get("tasks", root.id)),
    undefined,
  );
  const prepared = publicationPreparation(state());
  assert.equal(prepared.reads, 4);
  assert.equal(
    f.store.get("tasks", root.id).publicationPreparationProtocol,
    undefined,
    "archive tail is never persisted as model history",
  );
  await f.restart();
  assert.equal(publicationPreparation(state()).key, prepared.key);
  f.runtime.contexts.append(root.id, [{ role: "user", content: "先别发布" }]);
  assert.equal(publicationPreparation(state()), undefined);
  f.runtime.contexts.append(root.id, [
    { role: "user", content: "继续发布" },
    ...protocol.slice(1),
  ]);
  assert.ok(publicationPreparation(state()));
  f.runtime.contexts.append(root.id, [
    {
      role: "tool",
      _toolName: "file_write",
      content: '{"status":"completed"}',
    },
  ]);
  assert.equal(publicationPreparation(state()), undefined);
  const other = f.root();
  f.store.patch("tasks", other.id, {
    knowledgeContext: { siteOrigin: "https://site.example" },
    reviewedPublicationDrafts: signed,
  });
  assert.equal(
    publicationPreparation(
      publicationPhaseTask(f.store.get("tasks", other.id), f.store),
    ),
    undefined,
  );
});

test("explicit rejected publication has a fresh bounded preparation phase after resume, without unlocking uncertain submissions or a stop request", async (t) => {
  const user = {
    role: "user",
    _contextId: 50,
    content: "继续处理本篇的实际缺项并发布。",
  };
  const task = {
    knowledgeContext: { siteOrigin: "https://site.example" },
    reviewedPublicationDrafts: signed,
    publicationSubmissions: {
      one: {
        state: "rejected",
        status: 400,
        origin: "https://site.example",
        slug: "article",
        callId: "rejected-submit",
      },
    },
    protocol: [user, ...protocol.slice(1)],
  };
  const state = publicationPreparation(task);
  assert.ok(state);
  assert.equal(state.reads, 4);
  assert.equal(publicationPreparation(structuredClone(task)).key, state.key);
  assert.equal(
    publicationPreparation({ ...task, protocol: task.protocol.slice(0, -1) }),
    undefined,
  );
  for (const patch of [
    { state: "pending" },
    { state: "responded" },
    { state: "network_error" },
    { status: 500 },
    { origin: "https://other.example" },
    { slug: "other-article" },
  ]) {
    assert.equal(
      publicationPreparation({
        ...task,
        publicationSubmissions: {
          one: { ...task.publicationSubmissions.one, ...patch },
        },
      }),
      undefined,
    );
  }
  assert.equal(
    publicationPreparation({
      ...task,
      protocol: [{ ...user, content: "先别发布" }, ...protocol.slice(1)],
    }),
    undefined,
  );
  const retry = {
    role: "tool",
    _toolName: "browser_publish_reviewed",
    _contextId: 45,
    content: JSON.stringify({
      error: "Same rejected form",
      writeObservation: { state: "unchanged_rejected_form" },
    }),
  };
  assert.ok(
    publicationPreparation({
      ...task,
      protocol: [user, retry, ...protocol.slice(1)],
    }),
  );
  assert.equal(
    publicationPreparation({
      ...task,
      protocol: [
        user,
        retry,
        ...protocol.slice(1),
        { role: "tool", _toolName: "file_write", content: "{}" },
      ],
    }),
    undefined,
  );
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "发布一篇文章",
    siteOrigin: "https://site.example",
  });
  f.store.patch("tasks", root.id, task);
  await f.restart();
  const catalog = taskToolCatalog(
    [...f.runtime.tools.values()],
    f.runtime.getBot(root.botId),
    f.store.get("tasks", root.id),
  );
  assert.equal(catalog.phase, "publish_ready");
  assert.ok(catalog.active.some((t) => t.name === "browser_publish_reviewed"));
  assert.ok(
    catalog.active.some((t) => t.name === "browser_action"),
    "known form gaps and language tabs must not require another model turn just to load their action tool",
  );
  assert.ok(
    catalog.active.some((t) => t.name === "browser_select_uploaded_image"),
    "known uploaded-image selection remains available without another discovery call",
  );
  assert.ok(
    catalog.active.some((t) => t.name === "browser_read"),
    "explicit validation failures need a direct targeted observation tool, not another enable/reopen round",
  );
  assert.ok(!catalog.active.some((t) => t.name === "history_read"));
});

test("publication preparation stops repeated observation without losing explicit tool discovery or final validation", async (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "自主派活、独立审核并发布一篇文章",
    siteOrigin: "https://site.example",
  });
  f.store.patch("tasks", root.id, {
    reviewedPublicationDrafts: signed,
    protocol,
    enabledToolNames: ["history_read", "file_read"],
  });
  const current = () => f.store.get("tasks", root.id);
  const catalog = () =>
    taskToolCatalog(
      [...f.runtime.tools.values()],
      f.runtime.getBot(root.botId),
      current(),
    );
  assert.equal(catalog().phase, "publish_ready");
  assert.ok(
    catalog().active.some((t) => t.name === "browser_publish_reviewed"),
  );
  assert.ok(!catalog().active.some((t) => t.name === "browser_read"));
  assert.ok(!catalog().active.some((t) => t.name === "history_read"));
  await f.exec(root, "enable_task_tools", { names: ["browser_read"] });
  assert.ok(catalog().active.some((t) => t.name === "browser_read"));
  const key = publicationPreparation(current()).key;
  await f.restart();
  assert.equal(publicationPreparation(current()).key, key);
  assert.equal(catalog().phase, "publish_ready");
  const changed = {
    ...current(),
    protocol: [...protocol, { role: "user", content: "先别发布，补充说明" }],
  };
  assert.equal(publicationPreparation(changed), undefined);
  assert.equal(
    publicationPreparation({ ...current(), parentId: "other" }),
    undefined,
  );
  assert.equal(
    publicationPreparation({
      ...current(),
      knowledgeContext: { siteOrigin: "https://different.example" },
    }),
    undefined,
  );
  assert.equal(
    publicationPreparation({
      ...current(),
      publicationSubmissions: { one: { state: "responded" } },
    }),
    undefined,
  );
  assert.equal(
    publicationPreparation({
      ...current(),
      protocol: [
        ...protocol,
        {
          role: "tool",
          _toolName: "browser_publish_reviewed",
          content: JSON.stringify({ error: "Actual missing value" }),
        },
      ],
    }),
    undefined,
  );
  assert.equal(
    publicationPreparation({ ...current(), protocol: protocol.slice(0, -1) }),
    undefined,
  );
  const before = signed[Object.keys(signed)[0]].fields[0].sha256;
  const next = structuredClone(current());
  next.reviewedPublicationDrafts[Object.keys(signed)[0]].fields[0].sha256 =
    "b".repeat(64);
  assert.notEqual(publicationPreparation(next).key, key);
  assert.equal(signed[Object.keys(signed)[0]].fields[0].sha256, before);
});

test("extra publication queries expire after four actual reads and cannot be extended by reloading the same catalog", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  f.store.patch("tasks", root.id, {
    goal: "发布一篇文章",
    source: "chat",
    conversationId: "bot:" + root.botId,
    knowledgeContext: { siteOrigin: "https://site.example" },
    reviewedPublicationDrafts: signed,
    protocol,
  });
  const catalog = () =>
    taskToolCatalog(
      [...f.runtime.tools.values()],
      f.runtime.getBot(root.botId),
      f.store.get("tasks", root.id),
    );
  assert.equal(catalog().phase, "publish_ready");
  assert.deepEqual(
    (await f.exec(root, "enable_task_tools", { names: ["browser_read"] }))
      .enabled,
    ["browser_read"],
  );
  assert.ok(catalog().active.some((t) => t.name === "browser_read"));
  const task = f.store.get("tasks", root.id);
  f.store.patch("tasks", root.id, {
    protocol: [...task.protocol, ...protocol.slice(1)],
  });
  assert.ok(!catalog().active.some((t) => t.name === "browser_read"));
  const denied = await f.exec(root, "enable_task_tools", {
    names: ["browser_read"],
  });
  assert.deepEqual(denied.enabled, []);
  assert.equal(denied.next, "browser_publish_reviewed");
  assert.ok(!catalog().active.some((t) => t.name === "browser_read"));
  assert.ok(
    catalog().active.some((t) => t.name === "browser_publish_reviewed"),
  );
  assert.deepEqual(
    f.store.get("tasks", root.id).reviewedPublicationDrafts,
    signed,
  );
});

test("a real runtime rejects the whole unavailable publication batch before any side effect, then permits explicit discovery", async (t) => {
  let turns = 0,
    writes = 0;
  const call = (name, args, id) => ({
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  });
  const f = controlFixture(t, {
    complete: async (_bot, _messages, schemas) => {
      turns++;
      const names = schemas.map((s) => s.function.name);
      if (turns === 1) {
        assert.ok(!names.includes("file_delete"));
        return {
          role: "assistant",
          tool_calls: [
            call("file_delete", { path: "important.txt" }, "delete"),
            call("browser_fill_from_file", {}, "fill"),
          ],
        };
      }
      if (turns === 2)
        return {
          role: "assistant",
          tool_calls: [
            call("enable_task_tools", { names: ["file_read"] }, "enable"),
          ],
        };
      if (turns === 3) {
        assert.ok(names.includes("file_read"));
        return {
          role: "assistant",
          tool_calls: [call("file_read", { path: "missing.txt" }, "read")],
        };
      }
      if (turns > 4) throw Error("Unexpected loop");
      return {
        role: "assistant",
        content: "Actual missing file reported; nothing published.",
      };
    },
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "检查并发布一篇文章",
    siteOrigin: "https://site.example",
  });
  const original = f.runtime.tools.get("browser_fill_from_file").run;
  f.runtime.tools.get("browser_fill_from_file").run = async (...args) => {
    writes++;
    return original(...args);
  };
  f.store.patch("tasks", root.id, {
    reviewedPublicationDrafts: signed,
    protocol,
  });
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(turns, 4);
  assert.equal(
    writes,
    0,
    "even the available sibling must not execute in a rejected batch",
  );
  const calls = f.store.calls(root.id);
  assert.ok(
    !calls.some((c) =>
      ["file_delete", "browser_fill_from_file"].includes(c.name),
    ),
  );
  assert.ok(calls.some((c) => c.name === "file_read"));
  assert.ok(
    f.store
      .get("tasks", root.id)
      .protocol.some(
        (m) => m.role === "tool" && m.content?.includes("整批均未执行"),
      ),
  );
});

test("repeated unavailable publication tools stop after three replies without executing or publishing", async (t) => {
  let turns = 0;
  const f = controlFixture(t, {
    complete: async () => {
      if (++turns > 3) throw Error("Unbounded model retry");
      return {
        role: "assistant",
        tool_calls: [
          {
            id: "old-history",
            type: "function",
            function: {
              name: "history_read",
              arguments: JSON.stringify({ ref: "old" }),
            },
          },
        ],
      };
    },
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "发布一篇文章",
    siteOrigin: "https://site.example",
  });
  f.store.patch("tasks", root.id, {
    reviewedPublicationDrafts: signed,
    protocol,
  });
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(turns, 3);
  const stopped = f.store.get("tasks", root.id);
  assert.equal(stopped.status, "paused");
  assert.equal(stopped.pauseReason, "tool_catalog");
  assert.deepEqual(f.store.calls(root.id), []);
  assert.deepEqual(stopped.reviewedPublicationDrafts, signed);
});

test("explicit binding repair replaces only its recorded destination context, never another language or another copy", () => {
  const binding = {
    fields: [
      {
        path: "en.json",
        sha256: "a".repeat(64),
        pointer: "/title",
        target: "#title",
        before: ["#en"],
      },
      {
        path: "en.json",
        sha256: "a".repeat(64),
        pointer: "/title",
        target: "#title",
        before: ["#secondary"],
      },
      {
        path: "ja.json",
        sha256: "b".repeat(64),
        pointer: "/title",
        target: "#title",
        before: ["#ja"],
      },
    ],
  };
  const args = {
    path: "en.json",
    sha256: "a".repeat(64),
    fields: [
      {
        target: "#title",
        pointer: "/title",
        before: ["#en", "#seo"],
        replaceBefore: ["#en"],
      },
    ],
  };
  assert.doesNotThrow(() => assertUnambiguousReviewedFields(binding, args));
  const repaired = mergeReviewedFields(binding, args);
  assert.equal(repaired.fields.length, 3);
  assert.ok(
    repaired.fields.some(
      (f) => f.path === "en.json" && f.before[0] === "#secondary",
    ),
  );
  assert.ok(
    repaired.fields.some((f) => f.path === "ja.json" && f.before[0] === "#ja"),
  );
  assert.ok(repaired.fields.some((f) => f.before.join(",") === "#en,#seo"));
  assert.throws(
    () =>
      assertUnambiguousReviewedFields(binding, {
        ...args,
        fields: [{ ...args.fields[0], replaceBefore: ["#unknown"] }],
      }),
    /旧字段绑定不存在/,
  );
  const nextTask = {
    knowledgeContext: { siteOrigin: "https://site.example" },
    reviewedPublicationDrafts: signed,
    protocol: [
      {
        role: "tool",
        _toolName: "browser_publish_reviewed",
        _contextId: 10,
        content: JSON.stringify({
          status: "partial",
          fieldMismatch: { target: "#title" },
        }),
      },
      ...protocol.slice(1),
    ],
  };
  assert.ok(
    publicationPreparation(nextTask),
    "an actual rejected field check also has a bounded preparation phase",
  );
});
