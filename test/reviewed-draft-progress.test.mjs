import test from "node:test";
import assert from "node:assert/strict";
import {
  reviewedDraftProgress,
  publicationBindingRecovery,
  mergeReviewedFields,
  publicationRejectionEvidence,
} from "../server/reviewed-publication.mjs";
import { taskToolCatalog } from "../server/model-tool-scope.mjs";
import { controlFixture } from "./control-fixture.mjs";

test("the last actual rejection stays in compact progress after unrelated reads, scoped to this task/site", () => {
  const task = {
    id: "root",
    knowledgeContext: { siteOrigin: "https://site.example" },
    reviewedPublicationDrafts: {
      '["https://site.example","article"]': {
        editorUrl: "https://site.example/editor/123",
        fields: [
          {
            path: "en.json",
            sha256: "a".repeat(64),
            pointer: "/en/body",
            target: "#body",
            before: [],
          },
        ],
      },
    },
  };
  const rejection = {
    state: "rejected",
    status: 400,
    origin: "https://site.example",
    slug: "article",
    callId: "rejected",
  };
  const call = {
    name: "browser_publish_reviewed",
    taskId: "root",
    finishedAt: "2026-11-07T01:00:00Z",
    result: {
      url: "https://site.example/editor/123",
      notices: ["Missing translation confirmation"],
      validationErrors: [{ fieldId: "cover", message: "Cover required" }],
    },
  };
  const store = { call: () => call };
  task.publicationSubmissions = { one: rejection };
  task.protocol = [
    { role: "tool", _toolName: "browser_open", content: '{"notices":[]}' },
  ];
  const progress = reviewedDraftProgress(task, store);
  assert.match(progress, /Missing translation confirmation/);
  assert.match(progress, /Cover required/);
  assert.match(progress, /call:rejected/);
  for (const changed of [
    { ...call, taskId: "foreign" },
    { ...call, name: "file_read" },
    { ...call, result: { ...call.result, url: "https://foreign.test/editor" } },
  ])
    assert.equal(
      publicationRejectionEvidence(task, rejection, { call: () => changed }),
      undefined,
    );
  task.publicationSubmissions.one = { ...rejection, state: "responded" };
  assert.doesNotMatch(reviewedDraftProgress(task, store), /Cover required/);
});

test("progress includes independently reviewed editions not filled yet, without resurrecting older or foreign reviews", (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "发布新文章",
    siteOrigin: "https://site.example",
  });
  const files = [
    { path: "en.json", sha256: "a".repeat(64) },
    { path: "ja.json", sha256: "b".repeat(64) },
    { path: "other.json", sha256: "c".repeat(64) },
    { path: "another-site.json", sha256: "d".repeat(64) },
  ];
  const request = f.store.put("contentReviewRequests", {
    id: "request",
    rootId: root.id,
    taskId: root.id,
    childId: "child",
    reviewerId: "reviewer",
    reviewId: "review",
    status: "pass",
    files,
    articleSlugs: files.map((file, i) => ({
      path: file.path,
      slug: i === 2 ? "other" : "article",
      origin: i === 3 ? "https://foreign.example" : "https://site.example",
    })),
    fieldIndexes: files.map((file, i) => ({
      ...file,
      fields: [[`/${i === 1 ? "ja" : "en"}/body`, "hash"]],
    })),
  });
  f.store.put("contentReviews", {
    id: "review",
    rootId: root.id,
    taskId: "child",
    botId: "reviewer",
    requestId: request.id,
    independent: true,
    verdict: "pass",
    files,
  });
  const task = {
    ...root,
    reviewedPublicationDrafts: {
      '["https://site.example","article"]': {
        fields: [
          { ...files[0], target: "#en", pointer: "/en/body", before: [] },
        ],
      },
    },
  };
  let text = reviewedDraftProgress(task, f.store);
  assert.match(text, /"pendingReviewedFiles":\[\{"path":"ja.json"/);
  assert.match(text, /"bodyPointers":\["\/ja\/body"\]/);
  assert.match(text, /"bodyBindingsRecorded":false/);
  assert.doesNotMatch(text, /other.json|another-site.json/);
  f.store.put("contentReviewRequests", {
    ...request,
    id: "foreign-root",
    rootId: "another-root",
    files: [{ path: "leak.json", sha256: "e".repeat(64) }],
  });
  assert.doesNotMatch(reviewedDraftProgress(task, f.store), /leak.json/);
  f.store.put("contentReviewRequests", {
    ...request,
    id: "pending",
    status: "pending",
    reviewId: null,
    files: [files[1]],
  });
  assert.match(
    reviewedDraftProgress(task, f.store),
    /"pendingReviewedFiles":\[\]/,
    "latest pending decision supersedes an old pass",
  );
  f.store.patch("contentReviewRequests", "pending", {
    status: "pass",
    reviewId: "wrong-review",
  });
  f.store.put("contentReviews", {
    id: "wrong-review",
    rootId: "other-root",
    independent: true,
    verdict: "pass",
    files,
  });
  assert.match(
    reviewedDraftProgress(task, f.store),
    /"pendingReviewedFiles":\[\]/,
  );
});

test("signed draft locations survive later field fills and remain constrained to their website", () => {
  const args = {
    path: "draft.json",
    sha256: "a".repeat(64),
    fields: [{ target: "#body", pointer: "/en/body" }],
    editorUrl: "https://site.example/editor/42",
  };
  const first = mergeReviewedFields(undefined, args);
  const next = mergeReviewedFields(first, {
    ...args,
    editorUrl: undefined,
    fields: [{ target: "#title", pointer: "/en/title" }],
  });
  assert.equal(next.editorUrl, args.editorUrl);
  const task = {
    id: "root",
    knowledgeContext: { siteOrigin: "https://site.example" },
    reviewedPublicationDrafts: {
      [JSON.stringify(["https://site.example", "article"])]: next,
    },
  };
  assert.match(
    reviewedDraftProgress(task),
    /https:\/\/site\.example\/editor\/42/,
  );
  for (const url of [
    "https://foreign.example/editor/42",
    "https://user:password@site.example/editor/42",
    "javascript:alert(1)",
  ]) {
    const changed = structuredClone(task);
    Object.values(changed.reviewedPublicationDrafts)[0].editorUrl = url;
    assert.ok(!reviewedDraftProgress(changed).includes(url));
  }
});

test("legacy draft address recovery accepts only an executed matching signed fill from the current task", () => {
  const field = {
    path: "draft.json",
    sha256: "a".repeat(64),
    target: "#body",
    pointer: "/en/body",
  };
  const binding = { fields: [field] },
    task = {
      id: "root",
      knowledgeContext: { siteOrigin: "https://site.example" },
      reviewedPublicationDrafts: {
        [JSON.stringify(["https://site.example", "article"])]: binding,
      },
    };
  const good = {
    taskId: "root",
    name: "browser_fill_from_file",
    status: "done",
    args: { path: field.path, sha256: field.sha256, fields: [field] },
    result: JSON.stringify({
      url: "https://site.example/editor/42",
      completedActions: 1,
      sourceFile: { path: field.path, sha256: field.sha256 },
    }),
  };
  const store = {
    calls: (id) => {
      assert.equal(id, task.id);
      return [good];
    },
  };
  assert.match(
    reviewedDraftProgress(task, store),
    /https:\/\/site\.example\/editor\/42/,
  );
  for (const patch of [
    { taskId: "other" },
    { name: "browser_open" },
    { status: "started" },
    { args: { ...good.args, sha256: "b".repeat(64) } },
    {
      result: JSON.stringify({
        url: "https://site.example/editor/42",
        completedActions: 0,
        sourceFile: { sha256: field.sha256 },
      }),
    },
    {
      result: JSON.stringify({
        url: "https://foreign.example/editor/42",
        completedActions: 1,
        sourceFile: { sha256: field.sha256 },
      }),
    },
  ]) {
    assert.doesNotMatch(
      reviewedDraftProgress(task, { calls: () => [{ ...good, ...patch }] }),
      /https:\/\/[^" ]+\/editor\/42/,
    );
  }
  assert.equal(
    binding.editorUrl,
    undefined,
    "projection must not mutate legacy task data",
  );
});

test("publication progress distinguishes signed body bindings from visible text and stays in its root/site scope", () => {
  const key = JSON.stringify(["https://site.example", "article"]);
  const task = {
    knowledgeContext: { siteOrigin: "https://site.example" },
    reviewedPublicationDrafts: {
      [key]: {
        path: "zh.json",
        sha256: "a".repeat(64),
        fields: [
          {
            path: "zh.json",
            sha256: "a".repeat(64),
            pointer: "/zh/title",
            target: "#title",
          },
          {
            path: "hant.json",
            sha256: "b".repeat(64),
            pointer: "/zh-hant/body",
            target: "[role=textbox]",
          },
          {
            path: "en.json",
            sha256: "c".repeat(64),
            pointer: "/en/body",
            target: "[role=textbox]",
            before: ["#english"],
          },
        ],
      },
      [JSON.stringify(["https://other.example", "foreign"])]: {
        path: "PRIVATE_OTHER_SITE.json",
        sha256: "d".repeat(64),
        fields: [{ pointer: "/body", target: "#body" }],
      },
    },
  };
  const original = JSON.stringify(task);
  const text = reviewedDraftProgress(task);
  assert.ok(text.includes('"path":"hant.json"'));
  assert.ok(
    !text.includes('"path":"en.json"'),
    "do not ask for already scoped editions again",
  );
  assert.ok(text.includes("单纯切换页签或读取文字不会改变这份清单"));
  assert.ok(!text.includes("PRIVATE_OTHER_SITE"));
  assert.equal(
    reviewedDraftProgress({ ...task, parentId: "different-task" }),
    "",
  );
  assert.equal(JSON.stringify(task), original);
  task.publicationSubmissions = {
    otherKey: {
      origin: "https://site.example",
      slug: "article",
      state: "responded",
    },
  };
  assert.match(reviewedDraftProgress(task), /"submission":"responded"/);
  assert.equal(
    publicationBindingRecovery(task),
    undefined,
    "a dispatched article must go to verification, not another binding pass",
  );
});

test("an unscoped shared editor gets a focused recovery catalog, explicit discovery and normal tools after a signed refill", async (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "自主派活并独立审核，发布一篇新文章",
    siteOrigin: "https://site.example",
  });
  const key = JSON.stringify(["https://site.example", "article"]);
  const binding = {
    fields: [
      {
        path: "hant.json",
        sha256: "a".repeat(64),
        pointer: "/zh-hant/body",
        target: "#editor",
        before: [],
      },
      {
        path: "en.json",
        sha256: "b".repeat(64),
        pointer: "/en/body",
        target: "#editor",
        before: ["#en"],
      },
    ],
  };
  f.store.patch("tasks", root.id, {
    reviewedPublicationDrafts: { [key]: binding },
    enabledToolNames: ["history_read", "file_read"],
  });
  const all = [...f.runtime.tools.values()];
  const catalog = () =>
    taskToolCatalog(
      all,
      f.runtime.getBot(root.botId),
      f.store.get("tasks", root.id),
    );
  assert.equal(catalog().phase, "repair_binding");
  assert.ok(catalog().active.some((t) => t.name === "browser_fill_from_file"));
  assert.ok(!catalog().active.some((t) => t.name === "file_read"));
  assert.ok(!catalog().active.some((t) => t.name === "request_content_review"));
  assert.ok(
    !catalog().active.some((t) => t.name === "browser_publish_reviewed"),
  );
  const enabled = await f.exec(root, "enable_task_tools", {
    names: ["file_read"],
  });
  assert.deepEqual(enabled.enabled, ["file_read"]);
  assert.ok(catalog().active.some((t) => t.name === "file_read"));
  const repaired = mergeReviewedFields(binding, {
    path: "hant.json",
    sha256: "a".repeat(64),
    fields: [
      { target: "#editor", pointer: "/zh-hant/body", before: ["#hant"] },
    ],
  });
  f.store.patch("tasks", root.id, {
    reviewedPublicationDrafts: { [key]: repaired },
  });
  assert.equal(
    publicationBindingRecovery(f.store.get("tasks", root.id)),
    undefined,
  );
  assert.equal(
    catalog().phase,
    "publish",
    "a compacted reviewer exchange must not reset a signed draft to coordination",
  );
  assert.ok(
    repaired.fields.some((f) => f.path === "en.json" && f.before[0] === "#en"),
  );
  assert.equal(
    publicationBindingRecovery({
      ...root,
      parentId: "other",
      reviewedPublicationDrafts: { [key]: binding },
    }),
    undefined,
  );
  assert.equal(
    publicationBindingRecovery({
      ...root,
      knowledgeContext: { siteOrigin: "https://foreign.example" },
      reviewedPublicationDrafts: { [key]: binding },
    }),
    undefined,
  );
});

test("a unique already executed same-edition tab does not cause redundant binding recovery", () => {
  const fields = [
    {
      path: "zh.json",
      sha256: "a".repeat(64),
      pointer: "/zh/body",
      target: "#editor",
      before: [],
    },
    {
      path: "zh.json",
      sha256: "a".repeat(64),
      pointer: "/zh/title",
      target: "#title",
      before: ["#zh"],
    },
    {
      path: "en.json",
      sha256: "b".repeat(64),
      pointer: "/en/body",
      target: "#editor",
      before: ["#en"],
    },
  ];
  const task = {
    knowledgeContext: { siteOrigin: "https://site.example" },
    reviewedPublicationDrafts: {
      [JSON.stringify(["https://site.example", "article"])]: { fields },
    },
  };
  assert.equal(publicationBindingRecovery(task), undefined);
  fields[1].pointer = "/other/title";
  assert.equal(
    publicationBindingRecovery(task).fields.length,
    1,
    "another edition does not repair this one",
  );
});
