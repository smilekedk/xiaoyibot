import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";

test("a completed author and its revision finish once without recreating the assigned input evidence", async (t) => {
  let calls = 0;
  const f = controlFixture(t, {
    complete: async () => ({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: `delivery-${++calls}`,
          type: "function",
          function: {
            name: "submit_work",
            arguments: JSON.stringify({
              content:
                "正文已按分工落盘，来源与文件版本已经交回。配图和发布由主 Bot 负责。",
              finishTask: true,
            }),
          },
        },
      ],
    }),
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal: "自主派活写作并发布一篇文章。",
  });
  const author = f.runtime.saveBot({ name: "Author", role: "writer" });
  const input = await f.exec(root, "file_write", {
    path: "research/notes.md",
    expectedHash: "",
    content: "Verified source evidence, read only.",
  });
  const child = f.runtime.enqueue({
    botId: author.id,
    parentId: root.id,
    source: "delegation",
    goal: "请只写一个文件：publication/article.json\n\n## 必读证据包\nresearch/notes.md\n\n## 交付\n用 file_write 保存稿件，返回当前哈希。",
  });
  assert.deepEqual(f.runtime.deliveries.missingAssignedFiles(child), [
    "publication/article.json",
  ]);
  const written = await f.exec(child, "file_write", {
    path: "publication/article.json",
    expectedHash: "",
    content: '{"en":{"body":"First version"}}',
  });
  assert.ok(written.sha256, JSON.stringify(written));
  assert.deepEqual(f.runtime.deliveries.missingAssignedFiles(child), []);
  await f.runtime.run(child.id, new AbortController().signal);
  const done = f.store.get("tasks", child.id);
  assert.equal(done.status, "completed", done.error);
  assert.equal(done.missingOutputAttempts, undefined);
  assert.equal(calls, 1);
  const received = await f.exec(root, "wait_for_tasks", {
    taskIds: [child.id],
  });
  assert.equal(received[0].status, "completed");
  assert.equal(received[0].artifacts.length, 1);

  const revision = await f.exec(root, "send_task_message", {
    taskId: child.id,
    content: "只修改英文正文，交付修订版本。",
    artifactIds: [written.id],
  });
  assert.ok(revision.taskId, JSON.stringify(revision));
  const next = f.store.get("tasks", revision.taskId);
  const revised = await f.exec(next, "file_write", {
    path: written.path,
    expectedHash: written.sha256,
    jsonEdits: [{ pointer: "/en/body", value: "Corrected version" }],
  });
  assert.ok(revised.sha256, JSON.stringify(revised));
  assert.deepEqual(f.runtime.deliveries.missingAssignedFiles(next), []);
  await f.runtime.run(next.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", next.id).status, "completed");
  assert.equal(calls, 2);
  assert.equal(
    (await f.exec(root, "file_read", { path: input.path })).sha256,
    input.sha256,
  );
  assert.equal(
    f.store.all("artifacts").filter((a) => a.path === input.path).length,
    1,
  );
});

test("follow-ups do not promote quoted delivery errors into new output contracts", async (t) => {
  for (const padding of ["", "旧交付背景".repeat(650)]) {
    let models = 0;
    const f = controlFixture(t, {
      complete: async () => ({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `done-${++models}`,
            type: "function",
            function: {
              name: "submit_work",
              arguments: JSON.stringify({
                content:
                  "已按本次要求修改英文正文并交付复核记录，实际文件版本已经交回主任务。",
                finishTask: true,
              }),
            },
          },
        ],
      }),
    });
    const root = f.runtime.enqueue({
      botId: f.bot.id,
      siteOrigin: "https://example.test",
      goal: "自主派活写作并发布一篇新文章。",
    });
    const author = f.runtime.saveBot({ name: "Writer", role: "writer" });
    const child = f.runtime.enqueue({
      botId: author.id,
      parentId: root.id,
      source: "delegation",
      goal: "结构参考（只借字段结构）：old/article.json。\n用 file_write 写入 current/article.json。",
    });
    const first = await f.exec(child, "file_write", {
      path: "current/article.json",
      expectedHash: "",
      content: '{"en":{"body":"first version"}}',
    });
    f.store.patch("tasks", child.id, {
      status: "completed",
      result: `稿件尚未交齐，缺少文件 old/article.json。\n${padding}`,
    });
    const continued = await f.exec(root, "send_task_message", {
      taskId: child.id,
      content:
        "只修改 current/article.json 的英文正文；另用 file_write 写入 followup/checks.md。",
      artifactIds: [first.id],
    });
    assert(continued.taskId, JSON.stringify(continued));
    const next = f.store.get("tasks", continued.taskId);
    assert.deepEqual(f.runtime.deliveries.missingAssignedFiles(next), [
      "followup/checks.md",
    ]);
    const revised = await f.exec(next, "file_write", {
      path: first.path,
      expectedHash: first.sha256,
      jsonEdits: [{ pointer: "/en/body", value: "corrected" }],
    });
    assert(revised.sha256, JSON.stringify(revised));
    assert.deepEqual(
      f.runtime.deliveries.missingAssignedFiles(f.store.get("tasks", next.id)),
      ["followup/checks.md"],
    );
    await f.exec(next, "file_write", {
      path: "followup/checks.md",
      expectedHash: "",
      content: "The assigned change was applied.",
    });
    assert.deepEqual(
      f.runtime.deliveries.missingAssignedFiles(f.store.get("tasks", next.id)),
      [],
    );
    await f.runtime.run(next.id, new AbortController().signal);
    const after = f.store.get("tasks", next.id);
    assert.equal(
      after.status,
      "completed",
      JSON.stringify({
        models,
        status: after.status,
        error: after.error,
        pauseReason: after.pauseReason,
      }),
    );
    assert.equal(models, 1);
    assert(
      !f.store.all("artifacts").some((a) => a.path === "old/article.json"),
    );
  }
});

test("legacy input sections stay separate while multiple promised outputs must all exist", async (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal: "发布一篇文章。",
  });
  const author = f.runtime.saveBot({ name: "Author", role: "writer" });
  for (const heading of [
    "必读证据包",
    "输入",
    "参考资料",
    "Input files",
    "Reference",
  ]) {
    const task = f.runtime.enqueue({
      botId: author.id,
      parentId: root.id,
      source: "delegation",
      goal: `用 file_write 交付文件。\n## ${heading}\nresearch/notes.md\nread-only.json\n## 输出\nout/first.json\nout/second.md`,
    });
    assert.deepEqual(f.runtime.deliveries.missingAssignedFiles(task), [
      "out/first.json",
      "out/second.md",
    ]);
  }
  const work = f.runtime.enqueue({
    botId: author.id,
    parentId: root.id,
    source: "delegation",
    goal: "用 file_write 交付文件 out/first.json 和 out/second.md。",
  });
  assert.deepEqual(
    f.runtime.deliveries.missingAssignedFiles({
      ...work,
      goal: "用 file_write 交付。不要只写一个文件 out/first.json，还要交付 out/second.md。",
    }),
    ["out/first.json", "out/second.md"],
  );
  const first = await f.exec(work, "file_write", {
    path: "out/first.json",
    expectedHash: "",
    content: "{}",
  });
  assert.ok(first.sha256, JSON.stringify(first));
  assert.deepEqual(f.runtime.deliveries.missingAssignedFiles(work), [
    "out/second.md",
  ]);
  assert.equal(
    await f.runtime.deliveries.continueIncompleteAuthor(work, {
      content: "全部完成",
    }),
    true,
  );
  assert.equal(f.store.get("tasks", work.id).missingOutputAttempts, 1);
});

test("inferred manuscript assignments do not treat a display role as a declared writing capability", (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal: "自主派活，写作并独立审核后发布一篇文章。",
  });
  const author = f.runtime.saveBot({ name: "Writer", role: "writer" });
  assert.throws(
    () =>
      f.runtime.enqueue({
        botId: author.id,
        parentId: root.id,
        source: "delegation",
        goal: "Write the manuscript to out/en.json using file_write.",
      }),
    /capability-not-declared/,
  );
  assert.equal(
    f.store.db
      .prepare(
        "SELECT COUNT(*) n FROM task_summaries WHERE root_id=? AND id!=?",
      )
      .get(root.id, root.id).n,
    0,
  );
});

test("schema references in either word order and inline clauses never strand a completed author", async (t) => {
  let turns = 0;
  const f = controlFixture(t, {
    complete: async () => ({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: `done-${++turns}`,
          type: "function",
          function: {
            name: "submit_work",
            arguments: JSON.stringify({
              finishTask: true,
              content:
                "指派的新稿已写入并交回当前版本；参考文件保持原样，待主 Bot 安排独立审核。",
            }),
          },
        },
      ],
    }),
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: "https://example.test",
    goal: "自主派活，写作并独立审核后发布一篇文章。",
  });
  const author = f.runtime.saveBot({
    name: "Writer",
    role: "writer",
    workCapabilities: { kinds: ["writing"] },
  });
  const variants = [
    "结构参考（只借字段结构，不继承题材）：old/en.json，用 file_read(jsonOutline=true) 看结构即可。\n用 file_write 写入 out/en.json，返回 sha256。",
    "参考结构：old/en.json。用 file_write 写入 out/en.json，返回 sha256。",
    "字段模板：old/en.json，只读；用 file_write 写入 out/en.json。",
    "只读参考 old/en.json，写入 out/en.json。用 file_write 交付文件。",
    "Read-only schema reference: old/en.json, write the file out/en.json using file_write.",
    "参考 old/en.json；交付文件 out/en.json。使用 file_write。",
  ];
  for (const [index, goal] of variants.entries()) {
    const folder = `case-${index}/`;
    const task = f.runtime.enqueue({
      botId: author.id,
      parentId: root.id,
      source: "delegation",
      goal: goal
        .replaceAll("out/en.json", folder + "out.json")
        .replaceAll("old/en.json", folder + "reference.json"),
    });
    assert.deepEqual(
      f.runtime.deliveries.missingAssignedFiles(task),
      [folder + "out.json"],
      goal,
    );
    await f.exec(task, "file_write", {
      path: folder + "out.json",
      expectedHash: "",
      content: '{"en":{"body":"Actual deliverable"}}',
    });
    await f.runtime.run(task.id, new AbortController().signal);
    assert.equal(f.store.get("tasks", task.id).status, "completed", goal);
    assert.equal(
      f.store.get("tasks", task.id).missingOutputAttempts,
      undefined,
    );
  }
  assert.equal(
    turns,
    variants.length,
    "each writer finishes with a single handoff instead of rereading templates",
  );
  assert.equal(
    f.store.all("artifacts").filter((a) => /reference\.json$/.test(a.path))
      .length,
    0,
  );
});
