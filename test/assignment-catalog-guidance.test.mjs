import test from "node:test";
import assert from "node:assert/strict";
import { legacyPublicationFixture as controlFixture } from "./control-fixture.mjs";
import {
  initialAssignmentGuidance,
  modelToolVisible,
  taskToolCatalog,
} from "../server/model-tool-scope.mjs";

const rootFor = (f) =>
  f.runtime.enqueue({
    botId: f.bot.id,
    goal: "自主派活，选题写作并发布一篇新文章，独立审核最终稿。",
    siteOrigin: "https://unrelated-publishing-system.test",
  });

test("first model request explains its actual phase catalog and can dispatch real work in one call", async (t) => {
  let calls = 0;
  const f = controlFixture(t, {
    complete: async (_bot, messages, tools) => {
      calls++;
      assert.equal(
        calls,
        1,
        "the coordinator must wait for actual work instead of polling",
      );
      const names = tools.map((s) => s.function.name);
      assert(names.includes("spawn_agent"));
      assert(!names.includes("web_read"));
      assert(!names.includes("file_read"));
      const system = messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n");
      assert.match(system, /当前是先派活阶段/);
      assert.match(system, /这是按阶段显示/);
      assert.match(system, /暂留后续阶段的工具：[^\n]*web_read/);
      assert.match(system, /先委派完整的实际写作任务/);
      assert.doesNotMatch(system, /把选题、查重或写作交给/);
      return {
        role: "assistant",
        content: "我先把选题与成稿交给作者。",
        tool_calls: [
          {
            id: "actual-writing",
            type: "function",
            function: {
              name: "spawn_agent",
              arguments: JSON.stringify({
                name: "作者",
                role: "文章作者",
                task: "查重、自主选题并写作，交付文件 article.json。",
                waitForResult: false,
              }),
            },
          },
        ],
      };
    },
  });
  const root = rootFor(f);
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(calls, 1);
  const children = f.store.all("tasks").filter((c) => c.parentId === root.id);
  assert.equal(children.length, 1);
  assert.equal(children[0].editorialAssignment, "manuscript");
  assert.equal(f.store.get("tasks", root.id).status, "waiting_children");
  assert.equal(f.store.all("approvals").length, 0);
});

test("phase guidance lists only permission-filtered deferred tools and does not bleed into other phases", (t) => {
  const f = controlFixture(t),
    root = rootFor(f);
  const bot = {
    ...f.bot,
    permissions: {
      ...f.bot.permissions,
      files: false,
      network: false,
      browser: "deny",
    },
  };
  const permitted = [...f.runtime.tools.values()].filter((tool) =>
    modelToolVisible(tool.name, bot, root),
  );
  const catalog = taskToolCatalog(permitted, bot, root, undefined, "assign");
  const guidance = initialAssignmentGuidance(catalog);
  const declared = guidance.split("暂留后续阶段的工具：")[1].split("。")[0];
  assert.doesNotMatch(
    declared,
    /web_read|web_search|file_read|file_write|browser_open/,
  );
  assert.match(guidance, /不授予新权限/);
  assert.equal(initialAssignmentGuidance({ ...catalog, phase: "review" }), "");
  assert.equal(initialAssignmentGuidance({ ...catalog, phase: undefined }), "");
});

test("a malformed optional issue citation does not lose an observation or reveal unrelated evidence", async (t) => {
  const f = controlFixture(t),
    task = rootFor(f);
  f.vault.set("issue-fixture-secret", "secret-fixture-value");
  const input = {
    category: "software",
    title: "工具目录疑问",
    observed: "本轮没有网页工具 secret-fixture-value",
    suggestion: "核对工具显示阶段与权限设置",
    evidenceRefs: [
      "context:task_fake",
      "https://example.test/?token=secret-fixture-value",
      "file:secret-fixture-value",
    ],
  };
  const result = await f.exec(task, "report_runtime_issue", input);
  assert.equal(result.recorded, true, JSON.stringify(result));
  assert.equal(result.ignoredEvidenceRefs, 3);
  assert.equal(result.verification, "unverified");
  let issue = f.store.get("runtimeIssues", result.issueId);
  assert.deepEqual(issue.evidenceRefs, []);
  assert.match(issue.evidenceWarning, /格式无效/);
  assert.doesNotMatch(
    JSON.stringify(issue),
    /secret-fixture-value|context:task_fake/,
  );
  const local = f.store.appendContext(task.id, {
    role: "assistant",
    content: "本任务实际观察",
  });
  const updated = await f.exec(task, "report_runtime_issue", {
    ...input,
    evidenceRefs: [`context:${local}`],
  });
  assert.equal(updated.issueId, result.issueId);
  issue = f.store.get("runtimeIssues", result.issueId);
  assert.equal(issue.count, 2);
  assert.deepEqual(issue.evidenceRefs, [`context:${local}`]);
  const message = f.store.message(
    task.conversationId,
    "assistant",
    "本次沟通记录",
    { taskId: task.id },
  );
  const withMessage = await f.exec(task, "report_runtime_issue", {
    ...input,
    evidenceRefs: [`message:${message.id}`],
  });
  assert.equal(withMessage.recorded, true);
  assert.deepEqual(f.store.get("runtimeIssues", result.issueId).evidenceRefs, [
    `context:${local}`,
    `message:${message.id}`,
  ]);
  const foreign = f.root();
  const foreignSeq = f.store.appendContext(foreign.id, {
    role: "assistant",
    content: "另一个任务的私有内容",
  });
  const denied = await f.exec(task, "report_runtime_issue", {
    ...input,
    evidenceRefs: [`context:${foreignSeq}`],
  });
  assert.match(denied.error, /授权|范围|当前任务|不能|无权/);
  assert.equal(f.store.get("runtimeIssues", result.issueId).count, 3);
  const foreignMessage = f.store.message(
    foreign.conversationId,
    "assistant",
    "另一个任务的私有内容",
    { taskId: foreign.id },
  );
  const deniedMessage = await f.exec(task, "report_runtime_issue", {
    ...input,
    evidenceRefs: [`message:${foreignMessage.id}`],
  });
  assert.match(deniedMessage.error, /授权|范围|当前任务|不能|无权/);
  assert.equal(f.store.get("runtimeIssues", result.issueId).count, 3);
  assert.doesNotMatch(
    JSON.stringify(f.runtime.issues.list({ taskId: task.id })),
    /另一个任务的私有内容/,
  );
});
