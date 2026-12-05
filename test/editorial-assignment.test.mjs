import test from "node:test";
import assert from "node:assert/strict";
// Replay historical free-text assignments with their persisted protocol.
// structured-workflow.test.mjs exercises new capability-based assignments.
import { legacyPublicationFixture as controlFixture } from "./control-fixture.mjs";
import {
  editorialRole,
  manuscriptAssignment,
} from "../server/work-instructions.mjs";

const goal =
  "自主派活，选题写作并发布一篇新文章，独立审核最终稿，生成本篇配图。";
const rootFor = (f, suffix = "") => {
  const task = f.runtime.enqueue({
    botId: f.bot.id,
    goal: goal + suffix,
    siteOrigin: "https://another-publishing-system.test",
  });
  // These assignment tests begin after the observed editor preflight.
  return task.executionVersion === 2
    ? f.store.patch("tasks", task.id, {
        publicationPlan: {
          revision: "assignment-fixture",
          languages: ["en"],
          fields: [
            { key: "title", required: true },
            { key: "body", required: true },
          ],
        },
      })
    : task;
};
const probe =
  "测试通道：请仅回复“通道可用”，不要读取文件、不要写作、不要新建任何文件。";
const write = (f, root, name = "作者") =>
  f.exec(root, "spawn_agent", {
    name,
    role: "文章作者",
    task: "查重、自主选题并写作，交付文件 article.json。",
    waitForResult: false,
  });

test("real-run replay: a placeholder or connectivity reply cannot count as the first author assignment", async (t) => {
  let modelCalls = 0;
  const f = controlFixture(t, {
    complete: async () => {
      modelCalls++;
      throw Error("rejected assignments must not reach a child model");
    },
  });
  const root = rootFor(f);
  const writer = await f.exec(root, "create_bot", {
    name: "英文作者",
    role: "article writer",
  });
  assert(writer.botId, JSON.stringify(writer));
  for (const task of ["占位：暂不执行，等待主 Bot 下一条指令。", probe]) {
    for (const tool of ["spawn_agent", "delegate_task"]) {
      const args =
        tool === "spawn_agent"
          ? { name: "占位作者", role: "article writer", task }
          : { botId: writer.botId, task };
      const result = await f.exec(root, tool, args);
      assert.equal(result.notExecuted, true, JSON.stringify(result));
      assert.match(result.error, /占位或通道测试/);
    }
  }
  assert.equal(
    f.store.all("tasks").filter((c) => c.parentId === root.id).length,
    0,
  );
  assert.equal(f.store.all("agents").length, 0);
  assert.equal(f.store.all("mediaJobs").length, 0);
  assert.equal(f.store.all("approvals").length, 0);
  assert.equal(modelCalls, 0);
  assert.equal(f.runtime.editorial.phase(root), "assign");
  const valid = await f.exec(root, "delegate_task", {
    botId: writer.botId,
    task: "自主选题、查重并写作，交付文件 article.json。",
    deliveryContract: {
      outputs: [{ path: "article.json", language: "en" }],
      languages: ["en"],
    },
  });
  assert(valid.taskId, JSON.stringify(valid));
  const child = f.store.get("tasks", valid.taskId);
  assert.equal(child.editorialAssignment, "manuscript");
  assert.equal(child.deliveryContract.imageRequired, true);
  assert.equal(f.runtime.editorial.needsInitialAuthor(root), false);
});

test("user-requested preflight assigned to a writer stays a preflight, completes, and survives restart without becoming an image job", async (t) => {
  const f = controlFixture(t, {
    complete: async () => ({ role: "assistant", content: "通道可用" }),
  });
  const root = rootFor(f, "先完成连通性预检，然后派活。");
  const r = await f.exec(root, "spawn_agent", {
    name: "预检",
    role: "文章作者",
    task: probe,
  });
  assert(r.taskId, JSON.stringify(r));
  let child = f.store.get("tasks", r.taskId);
  assert.equal(child.editorialAssignment, "support");
  assert.equal(child.goal, probe);
  assert(!child.deliveryContract?.imageRequired);
  assert.equal(editorialRole(child, f.runtime.getBot(child.botId)), undefined);
  assert.equal(f.runtime.editorial.next(root), undefined);
  await f.runtime.run(child.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", child.id).status, "completed");
  await f.restart();
  child = f.store.taskSummary(child.id);
  assert.equal(child.editorialAssignment, "support");
  assert.equal(editorialRole(child, f.runtime.getBot(child.botId)), undefined);
  const writer = await write(f, root);
  assert(writer.taskId, JSON.stringify(writer));
  assert.match(
    f.store.get("tasks", writer.taskId).goal,
    /稿件与新配图由当前作者一起交付/,
  );
  assert.equal(f.store.all("mediaJobs").length, 0);
  assert.equal(f.store.all("approvals").length, 0);
});

test("cancelled or failed author does not permanently unlock main-Bot research; paused author is not duplicated", async (t) => {
  for (const status of [
    "cancelled",
    "failed",
    "paused",
    "waiting_user",
    "waiting_approval",
    "running",
    "completed",
  ]) {
    const f = controlFixture(t),
      root = rootFor(f);
    const result = await write(f, root);
    assert(result.taskId, JSON.stringify(result));
    f.store.patch("tasks", result.taskId, { status });
    await f.restart();
    const replace = ["cancelled", "failed"].includes(status);
    assert.equal(f.runtime.editorial.needsInitialAuthor(root), replace, status);
    if (replace) {
      assert.equal(f.runtime.editorial.phase(root), "assign");
      f.store.patch("tasks", root.id, {
        assignmentOffer: {
          callIds: ["research-after-cancel"],
          tools: ["spawn_agent"],
        },
      });
      const denied = await f.exec(
        root,
        "file_list",
        { path: "." },
        "research-after-cancel",
      );
      assert.equal(denied.notExecuted, true);
      const replacement = await write(f, root, "替补作者");
      assert(replacement.taskId, JSON.stringify(replacement));
      assert.equal(f.runtime.editorial.needsInitialAuthor(root), false);
      assert.match(
        f.store.get("tasks", replacement.taskId).goal,
        /稿件与新配图由当前作者一起交付/,
      );
    } else {
      assert.equal(
        f.store.all("tasks").filter((c) => c.parentId === root.id).length,
        1,
      );
    }
  }
});

test("a legacy probe with appended cover instructions is not a real author, even if marked completed", async (t) => {
  const f = controlFixture(t),
    root = rootFor(f);
  const writer = await f.exec(root, "create_bot", {
    name: "旧作者",
    role: "文章作者",
  });
  const legacy = f.runtime.enqueue({
    botId: writer.botId,
    parentId: root.id,
    source: "delegation",
    goal:
      probe +
      "\n执行器本篇分工约定（不新增权限）：本篇稿件与新配图由当前作者一起交付。",
  });
  const record = { ...legacy, status: "completed" };
  delete record.editorialAssignment;
  f.store.put("tasks", record);
  await f.restart();
  assert.equal(f.runtime.editorial.needsInitialAuthor(root), true);
  assert.equal(
    f.runtime.editorial.next(f.store.get("tasks", root.id)),
    undefined,
  );
  const actual = await write(f, root);
  assert(actual.taskId, JSON.stringify(actual));
  assert.match(
    f.store.get("tasks", actual.taskId).goal,
    /稿件与新配图由当前作者一起交付/,
  );
});

test("assignment kind uses the original request and contract, and remains isolated to this site and workspace", async (t) => {
  const f = controlFixture(t),
    root = rootFor(f);
  const contract = {
    outputs: [{ path: "draft.json", language: "en", bodyPointer: "/body" }],
    languages: ["en"],
  };
  const denied = await f.exec(root, "spawn_agent", {
    name: "测试",
    role: "文章作者",
    task: probe,
    deliveryContract: contract,
  });
  assert.equal(
    denied.notExecuted,
    true,
    "a contradictory contract must not turn a no-writing task into writing",
  );
  const r = await f.exec(root, "spawn_agent", {
    name: "作者",
    role: "article writer",
    task: "按交付约定完成本次分工。",
    deliveryContract: contract,
  });
  assert(r.taskId, JSON.stringify(r));
  const child = f.store.get("tasks", r.taskId);
  assert.equal(child.editorialAssignment, "manuscript");
  assert(child.deliveryContract.imageRequired);
  for (const changes of [
    { botWorkspaceId: "another-workspace" },
    {
      knowledgeContext: {
        ...child.knowledgeContext,
        siteOrigin: "https://another-site.test",
      },
    },
    { rootId: "another-root" },
    { parentId: "another-parent" },
  ]) {
    f.store.put("tasks", { ...child, ...changes });
    assert.equal(
      f.runtime.editorial.needsInitialAuthor(root),
      true,
      JSON.stringify(changes),
    );
  }
  f.store.put("tasks", child);
  assert.equal(f.runtime.editorial.needsInitialAuthor(root), false);
});

test("ordinary diagnostic and software tasks retain their own workflow", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const r = await f.exec(root, "spawn_agent", {
    name: "连通检查",
    role: "writer",
    task: probe,
  });
  assert(r.taskId, JSON.stringify(r));
  const child = f.store.get("tasks", r.taskId);
  assert.equal(child.editorialAssignment, undefined);
  assert.equal(child.goal, probe);
  assert(!child.deliveryContract?.imageRequired);
  assert.equal(f.runtime.editorial.needsInitialAuthor(root), false);
});

test("saving a work kind does not override independent review or a later change of the reusable Bot role", async (t) => {
  const f = controlFixture(t),
    root = rootFor(f);
  const bot = await f.exec(root, "create_bot", {
    name: "作者",
    role: "文章作者",
  });
  const result = await f.exec(root, "delegate_task", {
    botId: bot.botId,
    task: "写作并交付 article.json。",
  });
  assert(result.taskId, JSON.stringify(result));
  f.store.patch("bots", bot.botId, { role: "图片生成助手" });
  await f.restart();
  assert.equal(f.runtime.editorial.needsInitialAuthor(root), false);
  const review = f.runtime.enqueue({
    botId: bot.botId,
    parentId: root.id,
    source: "content-review",
    goal: "独立审核稿件。",
  });
  assert.equal(review.editorialAssignment, undefined);
  assert.equal(
    editorialRole(
      {
        ...review,
        contentReviewRequestId: "review",
        articleReview: true,
        editorialAssignment: "support",
      },
      {},
    ),
    "reviewer",
  );
  assert.equal(
    manuscriptAssignment(
      "Write article.json; do not write extra notes or reports.",
    ),
    true,
  );
  assert.equal(
    manuscriptAssignment(
      "Connection test only. Do not write an article. Reply ready.",
    ),
    false,
  );
  assert.equal(
    manuscriptAssignment("Only reply ready, do not write any files."),
    false,
  );
});

test("a finished replacement goes to exact-version review instead of waiting forever for the cancelled author", async (t) => {
  for (const continuation of [false, true]) {
    const f = controlFixture(t);
    const root = f.runtime.enqueue({
      botId: f.bot.id,
      goal: "自主派活，写作并发布一篇新文章，独立审核最终稿。",
      siteOrigin: "https://different-blog.test",
    });
    f.store.patch("tasks", root.id, {
      publicationPlan: {
        revision: "replacement-fixture",
        languages: ["en"],
        fields: [{ key: "body", required: true }],
      },
    });
    const old = await write(f, root, "原作者");
    assert(old.taskId, JSON.stringify(old));
    f.store.patch("tasks", old.taskId, {
      status: continuation ? "failed" : "cancelled",
    });
    const replacement = await write(f, root, "替补作者");
    assert(replacement.taskId, JSON.stringify(replacement));
    let child = f.store.get("tasks", replacement.taskId);
    if (continuation)
      child = f.store.patch("tasks", child.id, { followsTaskId: old.taskId });
    const file = await f.exec(child, "file_write", {
      path: "article.json",
      expectedHash: "",
      content: JSON.stringify({
        en: { title: "Replacement", body: "Completed replacement manuscript." },
      }),
    });
    assert(file.sha256, JSON.stringify(file));
    f.store.patch("tasks", child.id, {
      status: "completed",
      result: "已交稿",
      completedAt: new Date().toISOString(),
    });
    await f.exec(root, "wait_for_tasks", { taskIds: [child.id] });
    await f.restart();
    const state = f.runtime.editorial.state(f.store.get("tasks", root.id));
    assert.equal(state?.phase, "review");
    assert.equal(state.author.id, child.id);
    assert.equal(state.artifact.sha256, file.sha256);
    assert.equal(
      f.store.get("tasks", old.taskId).status,
      continuation ? "failed" : "cancelled",
    );
  }
});
