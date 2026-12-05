import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import {
  taskToolCatalog,
  modelToolVisible,
} from "../server/model-tool-scope.mjs";
import { ModelError, modelRetryDelay } from "../server/model.mjs";

test("a private publication author continues after a plan-only reply and cannot finish with missing promised files", async (t) => {
  for (const delivers of [true, false]) {
    let turns = 0;
    const f = controlFixture(t, {
      complete: async () => {
        turns++;
        if (delivers && turns === 2)
          return {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "draft",
                type: "function",
                function: {
                  name: "file_write",
                  arguments: JSON.stringify({
                    path: "publications/new/article.json",
                    expectedHash: "",
                    content:
                      '{"en":{"title":"Verified","body":"Checked manuscript"}}',
                  }),
                },
              },
            ],
          };
        return {
          role: "assistant",
          content:
            turns > 2
              ? "Draft delivered."
              : "来源已齐，现在开始生成图片并写稿。",
        };
      },
    });
    const root = f.runtime.enqueue({
      botId: f.bot.id,
      siteOrigin: "https://example.test",
      goal: "自主派活写作并发布一篇文章。",
    });
    const writer = f.runtime.saveBot({ name: "Author", role: "writer" });
    const child = f.runtime.enqueue({
      botId: writer.id,
      parentId: root.id,
      source: "delegation",
      goal: "【交付目录】publications/new/（相对路径）\n交付文件 publications/new/article.json ，核查资料后写好英文稿。交稿时说明 article.json 。",
    });
    await f.runtime.run(child.id, new AbortController().signal);
    const done = f.store.get("tasks", child.id);
    assert.equal(done.status, delivers ? "completed" : "paused", done.error);
    assert.equal(turns, delivers ? 3 : 2);
    assert.equal(done.missingOutputAttempts, 1);
    if (!delivers) {
      assert.equal(done.pauseReason, "handoff");
      assert.match(done.stageDelivery.content, /稿件尚未交齐/);
    }
    assert(f.store.all("runtimeIssues").some((i) => i.taskId === child.id));
  }
});

test("a final stage declaration cannot bypass missing manuscript evidence and user corrections can change that contract", async (t) => {
  const f = controlFixture(t),
    writer = f.runtime.saveBot({ name: "Author", role: "writer" });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal: "自主派活发布一篇文章。",
  });
  const child = f.runtime.enqueue({
    botId: writer.id,
    parentId: root.id,
    source: "delegation",
    goal: "交付文件 article.json ，用 file_write 保存稿件。",
  });
  await f.exec(
    child,
    "submit_work",
    { content: "马上开始写稿。", finishTask: true },
    "premature",
  );
  const latest = {
    ...f.store.get("tasks", child.id),
    protocol: [{ role: "tool", tool_call_id: "premature" }],
  };
  assert.equal(
    f.runtime.deliveries.finalToolReply(latest, {
      tool_calls: [{ id: "premature", function: { name: "submit_work" } }],
    }),
    null,
  );
  const changed = {
    ...latest,
    protocol: [
      { role: "user", content: "用户补充/纠正：只需在聊天中给我三句话。" },
    ],
  };
  assert.deepEqual(f.runtime.deliveries.missingAssignedFiles(changed), []);
});

test("only an explicitly final, committed child handoff skips the paraphrase turn", async (t) => {
  const text =
    "Verified the selected source and delivered the actual notes with the checked quotation.";
  for (const finishTask of [true, false]) {
    let turns = 0;
    const f = controlFixture(t, {
      complete: async () =>
        ++turns === 1
          ? {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "handoff",
                  type: "function",
                  function: {
                    name: "submit_work",
                    arguments: JSON.stringify({ content: text, finishTask }),
                  },
                },
              ],
            }
          : { role: "assistant", content: "Finished the remaining work." },
    });
    const root = f.root(),
      worker = f.runtime.saveBot({ name: "Author" });
    const child = f.runtime.enqueue({
      botId: worker.id,
      parentId: root.id,
      source: "delegation",
      goal: "Deliver the checked notes",
    });
    await f.runtime.run(child.id, new AbortController().signal);
    const done = f.store.get("tasks", child.id);
    assert.equal(done.status, "completed", done.error);
    assert.equal(turns, finishTask ? 1 : 2);
    assert.equal(
      done.result,
      finishTask ? text : "Finished the remaining work.",
    );
    assert.equal(f.store.get("tasks", root.id).status, "queued");
  }
});

test("a writer can assemble measured draft text exactly once from its own persisted receipts", async (t) => {
  const f = controlFixture(t),
    writer = f.root(),
    other = f.root();
  const text = '## 梁鴻\n\n"First" & last.\n第𠀀段'.repeat(32);
  const stats = await f.exec(writer, "text_stats", { text });
  await f.restart();
  const doc = {
    path: "draft.json",
    expectedHash: "",
    content: '{"en":{"body":""},"note":"unchanged"}',
    draftFields: [{ pointer: "/en/body", textRef: stats.textRef }],
  };
  assert.match((await f.exec(other, "file_write", doc)).error, /本任务/);
  assert.match(
    (
      await f.exec(writer, "file_write", {
        ...doc,
        draftFields: [
          ...doc.draftFields,
          { pointer: "/note", textRef: stats.textRef },
        ],
      })
    ).error,
    /空字符串/,
  );
  const receipt = await f.exec(writer, "file_write", doc);
  assert.ok(receipt.sha256, receipt.error);
  const saved = await f.exec(writer, "file_read", { path: doc.path });
  assert.deepEqual(JSON.parse(saved.content), {
    en: { body: text },
    note: "unchanged",
  });
  assert.match(
    (await f.exec(writer, "file_write", doc)).error,
    /哈希|版本|修改|存在/i,
  );
});

test("deferred schemas are discoverable, task-local and obey revocation", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    other = f.root();
  const available = (task) => {
    const bot = f.runtime.getBot(task.botId);
    const all = [...f.runtime.tools.values()].filter(
      (v) =>
        f.runtime.groups.available(v, bot, task) &&
        modelToolVisible(v.name, bot, task),
    );
    return taskToolCatalog(all, bot, task);
  };
  assert.ok(available(root).deferred.includes("browser_action"));
  assert.deepEqual(
    (await f.exec(root, "enable_task_tools", { names: ["browser_action"] }))
      .enabled,
    ["browser_action"],
  );
  assert.ok(
    available(f.store.get("tasks", root.id)).active.some(
      (t) => t.name === "browser_action",
    ),
  );
  assert.ok(available(other).deferred.includes("browser_action"));
  f.runtime.saveBot({
    id: f.bot.id,
    permissions: { ...f.bot.permissions, browser: "deny" },
  });
  assert.ok(
    !available(f.store.get("tasks", root.id)).active.some(
      (t) => t.name === "browser_action",
    ),
  );
  assert.ok(
    (await f.exec(root, "enable_task_tools", { names: ["browser_action"] }))
      .error,
  );
});

test("temporary upstream outage backs off across restarts, does not replay effects and has a finite bound", async (t) => {
  let attempts = 0;
  const overload = Object.assign(new ModelError("upstream 503", true), {
    providerUnavailable: true,
    retryAfterMs: 65000,
  });
  const f = controlFixture(t, {
    complete: async () => {
      attempts++;
      if (attempts === 1)
        return {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "w",
              type: "function",
              function: {
                name: "file_write",
                arguments: JSON.stringify({
                  path: "once.txt",
                  content: "once",
                  expectedHash: "",
                }),
              },
            },
          ],
        };
      if (attempts <= 6)
        throw attempts === 5
          ? new ModelError("empty upstream reply", true)
          : overload;
      return { role: "assistant", content: "done" };
    },
  });
  const root = f.root();
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", root.id).status, "queued");
  assert.ok(f.store.get("tasks", root.id).nextRunAt > Date.now() + 63000);
  await f.restart();
  for (let n = 0; n < 5; n++)
    await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", root.id).status, "completed");
  assert.equal(
    f.store.calls(root.id).filter((c) => c.name === "file_write").length,
    1,
  );
  assert.equal(modelRetryDelay(overload, 7), null);
  assert.equal(modelRetryDelay(new ModelError("HTTP 402"), 0, true), null);
});

test("a revision privately receives only the sender's newer version of a file it already worked on", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    author = f.runtime.saveBot({ name: "Author" });
  const file = await f.exec(root, "file_write", {
    path: "story.json",
    expectedHash: "",
    content: '{"en":{"body":"First"}}',
  });
  const worker = f.runtime.enqueue({
    botId: author.id,
    parentId: root.id,
    source: "delegation",
    goal: "Write",
    inputArtifacts: await f.runtime.handoffArtifacts(root, [file.id]),
  });
  f.store.patch("tasks", worker.id, {
    status: "completed",
    result: "first draft",
  });
  const newer = await f.exec(root, "file_write", {
    path: file.path,
    expectedHash: file.sha256,
    content: '{"en":{"body":"Corrected"}}',
  });
  await f.exec(root, "file_write", {
    path: "private.md",
    expectedHash: "",
    content: "unrelated",
  });
  const next = await f.exec(root, "send_task_message", {
    taskId: worker.id,
    content: "Revise the existing story",
  });
  assert.equal(next.artifacts.length, 1, JSON.stringify(next));
  assert.equal(next.artifacts[0].id, newer.id);
  assert.ok(next.artifacts[0].jsonPointers.includes("/en/body"));
  assert.equal(
    (
      await f.exec(f.store.get("tasks", next.taskId), "file_read", {
        path: file.path,
      })
    ).sha256,
    newer.sha256,
  );
});

test("formal reviewer hands off concrete findings without an extra model call, and only unique short IDs resolve", async (t) => {
  let requests = 0,
    files;
  const findings = ["B1-date", "B2-first", "B2-second"].map((id) => ({
    id,
    level: "blocking",
    category: "fact",
    observed: "Wrong date",
    evidence: "first paragraph",
    requestedChange: "Correct date",
  }));
  const f = controlFixture(t, {
    complete: async () => {
      if (++requests > 1) throw Error("unnecessary model call");
      return {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "review",
            type: "function",
            function: {
              name: "submit_content_review",
              arguments: JSON.stringify({
                files,
                summary: "Correct the date",
                findings,
              }),
            },
          },
        ],
      };
    },
  });
  const reviewer = f.runtime.saveBot({ name: "Reviewer" });
  f.runtime.saveBot({ id: f.bot.id, reviewerId: reviewer.id });
  const root = f.root(),
    first = await f.exec(root, "file_write", {
      path: "article.json",
      expectedHash: "",
      content: '{"title":"First"}',
    });
  files = [{ path: first.path, sha256: first.sha256 }];
  const r = await f.exec(root, "request_content_review", {
    files,
    criteria: "Verify facts",
  });
  await f.runtime.run(r.taskId, new AbortController().signal);
  const task = f.store.get("tasks", r.taskId);
  assert.equal(task.status, "completed", task.error);
  assert.equal(requests, 1);
  assert.match(task.result, /B1-date/);
  const edit = await f.exec(root, "file_write", {
    path: first.path,
    expectedHash: first.sha256,
    content: '{"title":"New"}',
  });
  const next = {
    files: [{ path: edit.path, sha256: edit.sha256 }],
    criteria: "Verify revision",
    previousReviewId: task.contentReviewId,
  };
  assert.match(
    (
      await f.exec(root, "request_content_review", {
        ...next,
        requiredFindingIds: ["B2"],
      })
    ).error,
    /必须属于/,
  );
  const shortened = await f.exec(root, "request_content_review", {
    ...next,
    requiredFindingIds: ["B1"],
  });
  const exact = await f.exec(root, "request_content_review", {
    ...next,
    requiredFindingIds: ["B1-date"],
  });
  assert.ok(shortened.taskId, JSON.stringify(shortened));
  assert.equal(shortened.taskId, exact.taskId);
});
