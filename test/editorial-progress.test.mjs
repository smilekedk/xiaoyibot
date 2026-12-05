import test from "node:test";
import assert from "node:assert/strict";
import { legacyPublicationFixture as controlFixture } from "./control-fixture.mjs";
import { taskToolCatalog } from "../server/model-tool-scope.mjs";
import { fileReadProgress } from "../server/file-read-progress.mjs";
import { executionReceipts } from "../server/context-receipts.mjs";

const goal =
  "自主派活，选题写作并发布一篇三语新文章，独立审核最终稿，生成本篇配图。";
const rootFor = (f) =>
  f.runtime.enqueue({
    botId: f.bot.id,
    goal,
    siteOrigin: "https://unrelated-cms.test",
  });
const writerFor = async (f, root, name, languages = ["en"]) => {
  const result = await f.exec(root, "spawn_agent", {
    name,
    role: "article writer",
    task: `交付文件 ${name}.json。`,
    deliveryContract: { outputs: [{ path: `${name}.json` }], languages },
  });
  assert.ok(result.taskId, JSON.stringify(result));
  return f.store.get("tasks", result.taskId);
};
const exchange = (f, task, name, args, result, id) =>
  f.runtime.contexts.append(task.id, [
    {
      role: "assistant",
      _internal: true,
      content: null,
      tool_calls: [
        {
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: id,
      _toolName: name,
      content: JSON.stringify(result),
    },
  ]);

test("initial author dispatch cannot be bypassed by persisted or requested tool loading; explicit preflight order remains available", async (t) => {
  const f = controlFixture(t),
    root = rootFor(f);
  f.store.patch("tasks", root.id, {
    steps: 5,
    enabledToolNames: ["web_read", "file_list", "browser_read"],
  });
  const task = f.store.get("tasks", root.id);
  const before = taskToolCatalog(
    [...f.runtime.tools.values()],
    f.bot,
    task,
    undefined,
    f.runtime.editorial.phase(task),
  );

  assert.equal(before.phase, "assign");
  for (const name of [
    "web_read",
    "file_list",
    "browser_read",
    "enable_task_tools",
  ])
    assert.ok(!before.active.some((tool) => tool.name === name), name);
  const denied = await f.exec(root, "enable_task_tools", {
    names: ["web_search"],
  });
  assert.deepEqual(denied.enabled, []);
  assert.ok(
    !f.store.get("tasks", root.id).enabledToolNames.includes("web_search"),
  );
  await writerFor(f, root, "first");
  const allowed = await f.exec(root, "enable_task_tools", {
    names: ["web_search"],
  });
  assert.ok(allowed.enabled.includes("web_search"));
  const explicit = f.runtime.enqueue({
    botId: f.bot.id,
    goal: goal + "先检查网站后台，然后派活。",
    siteOrigin: "https://unrelated-cms.test",
  });
  assert.ok(
    (
      await f.exec(explicit, "enable_task_tools", { names: ["web_read"] })
    ).enabled.includes("web_read"),
  );
});

test("a real model turn cannot execute an unoffered query before its first author assignment", async (t) => {
  let requests = 0;
  const f = controlFixture(t, {
    complete: async (_bot, messages, tools) => {
      requests++;
      assert(!tools.some((s) => s.function.name === "file_list"));
      if (requests === 1)
        return {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "unoffered",
              type: "function",
              function: {
                name: "file_list",
                arguments: JSON.stringify({ path: "." }),
              },
            },
          ],
        };
      assert.equal(requests, 2);
      assert(JSON.stringify(messages).includes("notExecuted"));
      return {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "stop-fixture",
            type: "function",
            function: {
              name: "ask_user",
              arguments: JSON.stringify({ question: "本地回归到此结束" }),
            },
          },
        ],
      };
    },
  });
  const root = rootFor(f);
  await f.runtime.run(root.id, new AbortController().signal);
  assert.equal(requests, 2);
  assert.equal(f.store.get("tasks", root.id).status, "waiting_user");
  const query = f.store
    .recentCalls(root.id, 10)
    .find((c) => c.name === "file_list");
  assert.equal(JSON.parse(query.result).notExecuted, true);
  assert.equal(query.effect, false);
  assert.equal(
    f.store.all("tasks").filter((c) => c.parentId === root.id).length,
    0,
  );
});

test("the first assignment offer survives restart, preserves committed results, and unlocks preparation after actual delegation", async (t) => {
  const f = controlFixture(t),
    root = rootFor(f);
  const prior = await f.exec(root, "file_list", { path: "." }, "committed");
  f.store.patch("tasks", root.id, {
    assignmentOffer: {
      callIds: ["query", "later", "committed"],
      tools: ["spawn_agent"],
    },
  });
  await f.restart();
  const rejected = await f.exec(root, "file_list", { path: "." }, "query");
  assert.equal(rejected.notExecuted, true);
  assert.deepEqual(
    await f.exec(root, "file_list", { path: "." }, "committed"),
    prior,
  );
  await writerFor(f, root, "writer");
  const later = await f.exec(root, "file_list", { path: "." }, "later");
  assert.equal(later.notExecuted, undefined);
  assert.equal(later.error, undefined);
  const explicit = f.runtime.enqueue({
    botId: f.bot.id,
    goal: goal + "先检查后台，然后派活。",
    siteOrigin: "https://unrelated-cms.test",
  });
  f.store.patch("tasks", explicit.id, {
    assignmentOffer: { callIds: ["preflight"], tools: ["spawn_agent"] },
  });
  assert.equal(
    (await f.exec(explicit, "file_list", { path: "." }, "preflight")).error,
    undefined,
  );
});

test("first completed writer gets a coordination turn across restart while another writer is still running", async (t) => {
  const f = controlFixture(t),
    root = rootFor(f);
  const first = await writerFor(f, root, "first"),
    second = await writerFor(f, root, "second", ["zh", "ja"]);
  const artifact = await f.exec(first, "file_write", {
    path: "first.json",
    expectedHash: "",
    content: JSON.stringify({
      en: { title: "Title", body: "A complete manuscript." },
    }),
  });
  f.store.patch("tasks", first.id, {
    status: "completed",
    result: "English draft delivered",
    completedAt: new Date().toISOString(),
  });
  f.store.patch("tasks", second.id, { status: "running" });
  const args = { taskIds: [first.id, second.id] },
    id = "first-writer-wake";
  const receipt = await f.exec(root, "wait_for_tasks", args, id);
  assert.equal(receipt[0].status, "completed");
  assert.equal(receipt[1].status, "running");
  exchange(f, root, "wait_for_tasks", args, receipt, id);
  assert.equal(
    f.runtime.editorial.next(f.store.get("tasks", root.id)),
    undefined,
  );
  await f.restart();
  assert.equal(
    f.runtime.editorial.next(f.store.get("tasks", root.id)),
    undefined,
  );
  assert.equal(
    f.runtime.handoffInputs(f.store.get("tasks", root.id))[0].sha256,
    artifact.sha256,
  );
  // A real coordinator response consumes the wakeup. Normal durable waiting
  // resumes instead of generating endless coordination/model turns.
  f.runtime.contexts.append(root.id, [
    { role: "assistant", content: "已安排可先做的部分，现在等待剩余稿件。" },
  ]);
  const next = f.runtime.editorial.next(f.store.get("tasks", root.id));
  assert.equal(next.tool_calls[0].function.name, "wait_for_tasks");
  assert.deepEqual(JSON.parse(next.tool_calls[0].function.arguments).taskIds, [
    second.id,
  ]);
});

test("cover wait cannot park an author with missing prose; remaining languages continue after the first file write", async (t) => {
  const f = controlFixture(t),
    root = rootFor(f),
    writer = await writerFor(f, root, "draft", ["en", "fr"]);
  const bot = f.runtime.saveBot({ name: "Cover", role: "image generation" });
  const image = f.runtime.enqueue({
    botId: bot.id,
    parentId: writer.id,
    source: "temporary-agent",
    goal: "Cover",
    agent: { taskType: "image_generation" },
  });
  f.store.patch("tasks", image.id, { agent: { taskType: "image_generation" } });
  const wait = await f.exec(writer, "wait_for_tasks", { taskIds: [image.id] });
  assert.equal(wait[0].waitDeferred, true);
  assert.equal(f.store.get("tasks", image.id).status, "queued");
  assert.equal(f.store.get("tasks", image.id).agentResultCollected, undefined);
  const draft = await f.exec(writer, "file_write", {
    path: "draft.json",
    expectedHash: "",
    content: JSON.stringify({ en: { body: "Actual draft" } }),
  });
  assert.ok(draft.sha256);
  assert.equal(
    f.runtime.deliveries.waitToFinish(f.store.get("tasks", writer.id)),
    undefined,
  );
  const more = await f.exec(writer, "wait_for_tasks", { taskIds: [image.id] });
  assert.equal(more[0].waitDeferred, true);
  await f.exec(writer, "file_write", {
    path: "draft.json",
    expectedHash: draft.sha256,
    content: JSON.stringify({
      en: { body: "Actual draft" },
      fr: { body: "Texte réel" },
    }),
  });
  assert.ok(f.runtime.deliveries.waitToFinish(f.store.get("tasks", writer.id)));
  f.store.patch("tasks", image.id, { status: "paused", pauseReason: "user" });
  const paused = await f.exec(writer, "wait_for_tasks", {
    taskIds: [image.id],
  });
  assert.equal(paused[0].status, "paused");
  assert.equal(paused[0].waitDeferred, undefined);
  assert.equal(f.store.get("tasks", image.id).pauseReason, "user");
});

test("image-led user instructions keep their requested dependency order", async (t) => {
  const f = controlFixture(t),
    root = rootFor(f);
  f.store.patch("tasks", root.id, {
    goal: goal + "根据图片写作，先生成图片然后写正文。",
  });
  const writer = await writerFor(f, root, "draft");
  const bot = f.runtime.saveBot({ name: "Cover", role: "image generation" });
  const image = f.runtime.enqueue({
    botId: bot.id,
    parentId: writer.id,
    source: "temporary-agent",
    goal: "Cover",
    agent: { taskType: "image_generation" },
  });
  f.store.patch("tasks", image.id, { agent: { taskType: "image_generation" } });
  assert.equal(
    f.runtime.deliveries.deferImageWait(writer, [
      f.store.get("tasks", image.id),
    ]),
    undefined,
  );
});

test("writer context preserves actual field paths with exact input versions without copying another task's records", async (t) => {
  const f = controlFixture(t),
    root = rootFor(f),
    writer = await writerFor(f, root, "source");
  const artifact = await f.exec(writer, "file_write", {
    path: "source.json",
    expectedHash: "",
    content: JSON.stringify({
      en: { title: "Title", body: "Actual manuscript" },
      sources: [],
      era: "Song",
    }),
  });
  f.store.patch("tasks", writer.id, {
    status: "completed",
    result: "Delivered",
  });
  await f.exec(root, "wait_for_tasks", { taskIds: [writer.id] });
  const delegated = await f.exec(root, "spawn_agent", {
    name: "Translator",
    role: "translator",
    task: "翻译此稿，只交付文件 translated.json。",
    deliveryContract: {
      outputs: [{ path: "translated.json", language: "fr" }],
      languages: ["fr"],
    },
  });
  assert.ok(delegated.taskId, JSON.stringify(delegated));
  const translator = f.store.get("tasks", delegated.taskId);
  const prompt = f.runtime.executionContext(
    f.runtime.getBot(translator.botId),
    translator,
    "writer",
  );
  assert.ok(prompt.includes(artifact.sha256));
  assert.match(prompt, /jsonPointers/);
  assert.match(prompt, /\/en\/body/);
  assert.match(prompt, /\/sources/);
  assert.ok(!prompt.includes("/zh/body"));
});

test("read progress describes retained exact-version ranges, preserves gaps and drops omitted or replaced versions", () => {
  const sha = "a".repeat(64),
    next = "b".repeat(64);
  const view = (data) => ({
    role: "tool",
    _toolName: "file_read",
    content: JSON.stringify({ path: "draft.json", sha256: sha, ...data }),
  });
  const part = (offset, content) => ({
    selectedPointer: "/en/body",
    offset,
    content,
    totalCharacters: 10,
    nextOffset: offset + content.length === 10 ? null : offset + content.length,
  });
  const gap = fileReadProgress(
    [view(part(0, "abcd")), view(part(6, "ghij"))],
    ".",
  );
  assert.match(gap, /"ranges":\[\[0,4\],\[6,10\]\]/);
  assert.match(gap, /"complete":false/);
  const complete = fileReadProgress(
    [view(part(0, "abcd")), view(part(4, "efghij"))],
    ".",
  );
  assert.match(complete, /"ranges":\[\[0,10\]\]/);
  assert.match(complete, /"complete":true/);
  assert.equal(
    fileReadProgress([view({ ...part(0, ""), contentOmitted: true })], "."),
    "",
  );
  assert.equal(
    fileReadProgress(
      [
        view(part(0, "abcdefghij")),
        view({
          sha256: next,
          fields: [{ pointer: "/en/body", type: "string" }],
        }),
      ],
      ".",
    ),
    "",
  );
  // Archived text is not present in the projected messages and must never be
  // labelled as available, even when a reference and word counts remain.
  assert.equal(
    fileReadProgress(
      [
        view({
          selectedPointer: "/en/body",
          historyRef: "context:4",
          totalCharacters: 10,
        }),
      ],
      ".",
    ),
    "",
  );
});

test("retained read coverage survives editorial projection without claiming archived text or leaking duplicate payloads", () => {
  const sha = "d".repeat(64);
  const group = (id, name, data) => [
    {
      role: "assistant",
      _contextId: id * 2,
      reasoning_content: "trace ".repeat(2000),
      tool_calls: [
        {
          id: String(id),
          type: "function",
          function: {
            name,
            arguments: JSON.stringify({
              path: "draft.json",
              jsonPointer: "/en/body",
            }),
          },
        },
      ],
    },
    {
      role: "tool",
      _toolName: name,
      _contextId: id * 2 + 1,
      tool_call_id: String(id),
      content: JSON.stringify(data),
    },
  ];
  const source = {
    path: "draft.json",
    sha256: sha,
    selectedPointer: "/en/body",
    offset: 0,
    content: "whole manuscript",
    totalCharacters: 16,
    nextOffset: null,
  };
  const protocol = [
    ...group(1, "file_read", source),
    ...group(2, "file_list", { exists: true }),
  ];
  const views = executionReceipts(protocol, 1, ".", false, true);
  assert.ok(views[0]._fileReadViews?.length);
  assert.match(fileReadProgress(views, "."), /"complete":true/);
  assert.ok(!JSON.stringify(views).includes("_fileReadViews"));
  const archivedOnly = executionReceipts(
    [
      ...group(1, "file_read", {
        ...source,
        content: undefined,
        contentOmitted: true,
      }),
      ...group(2, "file_list", { exists: true }),
    ],
    1,
    ".",
    false,
    true,
  );
  assert.equal(fileReadProgress(archivedOnly, "."), "");
  assert.equal(
    fileReadProgress(
      [
        ...views,
        ...group(3, "file_delete", { path: "draft.json", deleted: true }),
      ],
      ".",
    ),
    "",
  );
  assert.equal(
    fileReadProgress(
      [
        ...views,
        ...group(3, "file_move", {
          source: "draft.json",
          destination: "moved.json",
          operation: "move",
        }),
      ],
      ".",
    ),
    "",
  );
  assert.equal(
    fileReadProgress(
      [
        ...views,
        ...group(3, "file_copy", {
          source: "new.json",
          destination: "draft.json",
          operation: "copy",
        }),
      ],
      ".",
    ),
    "",
  );
});

test("article-only user scope does not inherit coordinator side-report blockers; explicit user reports stay required", async (t) => {
  const f = controlFixture(t),
    root = rootFor(f);
  const contract = {
    outputs: [
      { path: "story.json", language: "en" },
      { path: "sources.md" },
      { path: "notes.txt" },
    ],
    languages: ["en"],
  };
  const made = await f.exec(root, "spawn_agent", {
    name: "Writer",
    role: "article writer",
    task: "交付 story.json、sources.md 和 notes.txt。",
    deliveryContract: contract,
  });
  assert.ok(made.taskId, JSON.stringify(made));
  const writer = f.store.get("tasks", made.taskId);
  assert.deepEqual(
    writer.deliveryContract.outputs.map((o) => o.path),
    ["story.json"],
  );
  assert.equal(writer.deliveryContract.imageRequired, true);
  assert.deepEqual(made.deliveryContractAdjustment.omittedOutputs, [
    "sources.md",
    "notes.txt",
  ]);
  assert.match(made.deliveryContractAdjustment.note, /不会生成/);
  assert.deepEqual(made.deliveryContract, writer.deliveryContract);
  await f.restart();
  assert.deepEqual(
    f.store.get("tasks", writer.id).deliveryContractAdjustment,
    made.deliveryContractAdjustment,
  );
  const explicit = f.runtime.enqueue({
    botId: f.bot.id,
    goal: goal + "另附 sources.md 报告。",
    siteOrigin: "https://unrelated-cms.test",
  });
  const kept = await f.exec(explicit, "spawn_agent", {
    name: "Writer",
    role: "article writer",
    task: "交付 story.json、sources.md 和 notes.txt。",
    deliveryContract: contract,
  });
  assert.ok(kept.taskId, JSON.stringify(kept));
  assert.equal(
    f.store.get("tasks", kept.taskId).deliveryContract.outputs.length,
    3,
  );
  assert.equal(kept.deliveryContractAdjustment, undefined);
});

test("fixed Bot dispatch returns the exact omitted side-report notice and keeps it on idempotent reuse", async (t) => {
  const f = controlFixture(t),
    root = rootFor(f);
  const writer = await f.exec(root, "create_bot", {
    name: "Writer",
    role: "文章作者",
  });
  const args = {
    assignmentId: "article-with-brief",
    botId: writer.botId,
    task: "查重、自主选题并写作，交付 publications/en.json 和 publications/topic-brief.md。",
    deliveryContract: {
      outputs: [
        { path: "publications/en.json", language: "en" },
        { path: "publications/topic-brief.md" },
      ],
      languages: ["en"],
    },
  };
  const made = await f.exec(root, "delegate_task", args);
  assert(made.taskId, JSON.stringify(made));
  assert.deepEqual(
    made.deliveryContract.outputs.map((o) => o.path),
    ["publications/en.json"],
  );
  assert.deepEqual(made.deliveryContractAdjustment.omittedOutputs, [
    "publications/topic-brief.md",
  ]);
  await f.restart();
  const again = await f.exec(root, "delegate_task", args);
  assert.equal(again.taskId, made.taskId);
  assert.equal(again.reused, true);
  assert.deepEqual(
    again.deliveryContractAdjustment,
    made.deliveryContractAdjustment,
  );
  for (const name of ["delegate_task", "spawn_agent"]) {
    const protocol = [
      {
        role: "assistant",
        _contextId: 1,
        reasoning_content: "Prior dispatch reasoning. ".repeat(200),
        tool_calls: [
          {
            id: "dispatch",
            type: "function",
            function: {
              name,
              arguments: JSON.stringify(args),
            },
          },
        ],
      },
      {
        role: "tool",
        _contextId: 2,
        tool_call_id: "dispatch",
        content: JSON.stringify(made),
      },
      {
        role: "assistant",
        _contextId: 3,
        tool_calls: [
          {
            id: "latest",
            type: "function",
            function: {
              name: "file_list",
              arguments: "{}",
            },
          },
        ],
      },
      {
        role: "tool",
        _contextId: 4,
        tool_call_id: "latest",
        content: '{"exists":true}',
      },
    ];
    const projected = executionReceipts(protocol, 1, ".", true);
    assert(
      projected.length < protocol.length,
      "old assignment must actually be compacted",
    );
    const rows = JSON.parse(
      projected[0].content.slice(projected[0].content.indexOf("[")),
    );
    const receipt = rows.find((row) => row[0] === name)[2];
    assert.deepEqual(receipt.deliveryContract, made.deliveryContract);
    assert.deepEqual(
      receipt.deliveryContractAdjustment,
      made.deliveryContractAdjustment,
    );
    assert.equal(receipt.deliveryContract.outputs.length, 1);
  }
});

test("a writer shares exact provisional prose before its live cover wait, without completing the writer or bypassing review", async (t) => {
  const f = controlFixture(t),
    root = rootFor(f),
    writer = await writerFor(f, root, "draft", ["en"]);
  const output = await f.exec(writer, "file_write", {
    path: "draft.json",
    expectedHash: "",
    content: JSON.stringify({
      en: { title: "Draft", body: "Existing authored prose" },
    }),
  });
  const bot = f.runtime.saveBot({ name: "Cover", role: "image generation" });
  const image = f.runtime.enqueue({
    botId: bot.id,
    parentId: writer.id,
    source: "temporary-agent",
    goal: "Cover",
  });
  f.store.patch("tasks", image.id, {
    agent: { taskType: "image_generation" },
  });
  await assert.rejects(
    f.exec(writer, "wait_for_tasks", { taskIds: [image.id] }),
    (e) => e.status === "waiting_children",
  );
  const stage = f.store.get("tasks", writer.id).stageDelivery;
  assert.ok(stage.waitingImage);
  assert.equal(stage.completionAllowed, false);
  assert.ok(stage.gaps.some((g) => /图片/.test(g)));
  assert.equal(stage.manifest[0].sha256, output.sha256);
  f.store.patch("tasks", writer.id, {
    status: "waiting_children",
    waitingChildren: [image.id],
  });
  const receipt = await f.exec(
    root,
    "wait_for_tasks",
    { taskIds: [writer.id] },
    "receive-stage",
  );
  assert.equal(receipt[0].partial, true);
  assert.equal(receipt[0].assignmentRole, "writer");
  exchange(
    f,
    root,
    "wait_for_tasks",
    { taskIds: [writer.id] },
    receipt,
    "receive-stage",
  );
  assert.equal(
    f.runtime.editorial.next(f.store.get("tasks", root.id)),
    undefined,
  );
  assert.equal(
    f.runtime.editorial.phase(f.store.get("tasks", root.id)),
    "assemble",
  );
  assert.equal(
    f.runtime.handoffInputs(f.store.get("tasks", root.id))[0].sha256,
    output.sha256,
  );
  // Tool loading and reading site metadata can take several turns. Neither
  // turn must re-park the coordinator while translations remain unassigned.
  for (const tool of ["enable_task_tools", "browser_read"]) {
    f.runtime.contexts.append(root.id, [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `prepare-${tool}`,
            type: "function",
            function: {
              name: tool,
              arguments: "{}",
            },
          },
        ],
      },
    ]);
    assert.deepEqual(
      f.runtime.editorial.unassignedLanguages(f.store.get("tasks", root.id)),
      {
        count: 2,
        languages: [],
      },
    );
    assert.equal(
      f.runtime.editorial.next(f.store.get("tasks", root.id)),
      undefined,
    );
  }
  await f.restart();
  assert.equal(
    f.runtime.editorial.next(f.store.get("tasks", root.id)),
    undefined,
  );
  await f.runtime.deliveries.shareBeforeImageWait(
    f.store.get("tasks", writer.id),
    [f.store.get("tasks", image.id)],
  );
  assert.equal(f.store.get("tasks", writer.id).stageDelivery.ref, stage.ref);
  await assert.rejects(
    f.exec(root, "wait_for_tasks", { taskIds: [writer.id] }),
    (e) => e.status === "waiting_children",
  );
  assert.equal(f.store.get("tasks", image.id).status, "queued");
  assert.equal(f.store.all("contentReviews").length, 0);
  const translated = await f.exec(root, "spawn_agent", {
    name: "Translator",
    role: "translator",
    task: "按已交接 draft.json 翻译，独立输出 fr.json。",
    deliveryContract: {
      outputs: [{ path: "fr.json", language: "fr" }],
      languages: ["fr"],
    },
  });
  assert.ok(translated.taskId, JSON.stringify(translated));
  const translator = f.store.get("tasks", translated.taskId);
  assert.equal(translator.inputArtifacts[0].sha256, output.sha256);
  const assembling = f.runtime.editorial.state(f.store.get("tasks", root.id));
  assert.equal(assembling.phase, "assemble");
  assert.equal(assembling.review, undefined);
  assert.equal(assembling.request, undefined);
  assert.equal(
    f.runtime.editorial.unassignedLanguages(f.store.get("tasks", root.id))
      .count,
    1,
  );
  await writerFor(f, root, "last-language", ["ja"]);
  assert.equal(
    f.runtime.editorial.unassignedLanguages(f.store.get("tasks", root.id)),
    undefined,
  );
  assert.equal(
    f.runtime.editorial.next(f.store.get("tasks", root.id)).tool_calls[0]
      .function.name,
    "wait_for_tasks",
  );
  assert.equal(
    f.runtime.deliveries.canSubmitWrittenWork(f.store.get("tasks", writer.id)),
    false,
    "sharing prose never completes a writer that still owes a cover",
  );
  assert.ok(
    (
      await f.exec(translator, "file_read", { path: "draft.json" })
    ).content.includes("Existing authored prose"),
  );
  await f.exec(writer, "file_write", {
    path: "draft.json",
    expectedHash: output.sha256,
    content: JSON.stringify({ en: { body: "Later changed prose" } }),
  });
  assert.match(
    (await f.exec(translator, "file_read", { path: "draft.json" })).error,
    /变化|版本|修改/,
  );
});

test("read protection preserves a partial manuscript while cover work is pending instead of discarding the handoff", async (t) => {
  const f = controlFixture(t),
    root = rootFor(f),
    writer = await writerFor(f, root, "partial", ["en"]);
  await f.exec(writer, "file_write", {
    path: "partial.json",
    expectedHash: "",
    content: JSON.stringify({ en: { body: "Written manuscript" } }),
  });
  const childBot = f.runtime.saveBot({
    name: "Image",
    role: "image generation",
  });
  f.runtime.enqueue({
    botId: childBot.id,
    parentId: writer.id,
    goal: "Generate image",
    source: "delegation",
  });
  f.store.patch("tasks", writer.id, {
    status: "running",
    deliveryReview: { attempts: 1 },
  });
  assert.equal(
    f.runtime.deliveries.canSubmitWrittenWork(f.store.get("tasks", writer.id)),
    false,
  );
  await assert.rejects(
    f.runtime.deliveries.acceptReview(f.store.get("tasks", writer.id), {
      tool_calls: [{ function: { name: "file_read", arguments: "{}" } }],
    }),
    (e) => e.status === "paused" && e.detail?.pauseReason === "handoff",
  );
  const stage = f.store.get("tasks", writer.id).stageDelivery;
  assert.ok(stage?.manifest[0].sha256);
  assert.equal(stage.completionAllowed, false);
});

test("provisional cover-wait sharing respects user corrections and image-led writing order", async (t) => {
  const f = controlFixture(t);
  for (const kind of ["steering", "processed", "image-led"]) {
    const root = f.runtime.enqueue({
      botId: f.bot.id,
      goal: goal + (kind === "image-led" ? "先生成图片再写正文。" : ""),
      siteOrigin: "https://unrelated-cms.test",
    });
    const writer = await writerFor(f, root, kind);
    await f.exec(writer, "file_write", {
      path: `${kind}.json`,
      expectedHash: "",
      content: JSON.stringify({ en: { body: "Existing provisional draft" } }),
    });
    const imageBot = f.runtime.saveBot({
      name: `Cover ${kind}`,
      role: "image generation",
    });
    const image = f.runtime.enqueue({
      botId: imageBot.id,
      parentId: writer.id,
      source: "temporary-agent",
      goal: "Cover",
    });
    f.store.patch("tasks", image.id, {
      agent: { taskType: "image_generation" },
    });
    if (kind === "steering")
      f.store.patch("tasks", writer.id, {
        steering: [{ content: "先不要交给翻译" }],
      });
    if (kind === "processed")
      f.runtime.contexts.append(writer.id, [
        { role: "user", content: "用户补充/纠正：先不要交给翻译" },
      ]);
    await f.runtime.deliveries.shareBeforeImageWait(
      f.store.get("tasks", writer.id),
      [f.store.get("tasks", image.id)],
    );
    assert.equal(
      f.store.get("tasks", writer.id).stageDelivery,
      undefined,
      kind,
    );
    assert.equal(
      f.runtime.handoffInputs(f.store.get("tasks", root.id)).length,
      0,
    );
  }
});

test("translation dispatch uses scoped, collected prose and distinct language assignments without inventing a count-only language list", async (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: goal.replace("三语", "七语种"),
    siteOrigin: "https://different-publisher.test",
  });
  const writer = await writerFor(f, root, "seven-source", ["en-US"]);
  await f.exec(writer, "file_write", {
    path: "seven-source.json",
    expectedHash: "",
    content: JSON.stringify({ en: { body: "Versioned source manuscript" } }),
  });
  assert.equal(
    f.runtime.editorial.unassignedLanguages(f.store.get("tasks", root.id)),
    undefined,
    "writing a file does not deliver it to the coordinator",
  );
  f.store.patch("tasks", writer.id, {
    status: "completed",
    result: "Source ready",
  });
  await f.exec(root, "wait_for_tasks", { taskIds: [writer.id] });
  const current = () => f.store.get("tasks", root.id);
  assert.deepEqual(f.runtime.editorial.unassignedLanguages(current()), {
    count: 6,
    languages: [],
  });
  const others = await writerFor(f, root, "translations", [
    "zh-Hans",
    "zh-Hant",
    "fr",
    "de",
    "ja",
  ]);
  await writerFor(f, root, "same-language", ["en-GB"]);
  assert.equal(
    f.runtime.editorial.unassignedLanguages(current()).count,
    1,
    "English aliases do not count as two translations",
  );
  const foreign = rootFor(f);
  await writerFor(f, foreign, "foreign-spanish", ["es"]);
  assert.equal(
    f.runtime.editorial.unassignedLanguages(current()).count,
    1,
    "another root's assigned Spanish cannot complete this root's coverage",
  );
  const last = await writerFor(f, root, "spanish", ["es"]);
  assert.equal(f.runtime.editorial.unassignedLanguages(current()), undefined);
  f.store.patch("tasks", last.id, { status: "paused" });
  assert.equal(
    f.runtime.editorial.unassignedLanguages(current()),
    undefined,
    "paused work must not be dispatched twice",
  );
  f.store.patch("tasks", last.id, { status: "cancelled" });
  assert.equal(f.runtime.editorial.unassignedLanguages(current()).count, 1);
  f.store.patch("tasks", others.id, {
    knowledgeContext: {
      ...others.knowledgeContext,
      siteOrigin: "https://other-site.test",
    },
  });
  assert.equal(f.runtime.editorial.unassignedLanguages(current()).count, 6);
  assert.equal(
    f.runtime.editorial.unassignedLanguages({
      ...current(),
      steering: [{ content: "先等图片" }],
    }),
    undefined,
  );
  assert.equal(
    f.runtime.editorial.unassignedLanguages({
      ...current(),
      goal: current().goal + "先生成图片再翻译。",
    }),
    undefined,
  );
  const named = { ...current(), deliveryContract: { languages: ["en", "es"] } };
  assert.deepEqual(f.runtime.editorial.unassignedLanguages(named), {
    count: 1,
    languages: ["es-Latn"],
  });
});
