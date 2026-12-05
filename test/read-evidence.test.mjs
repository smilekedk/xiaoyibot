import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { controlFixture } from "./control-fixture.mjs";
import {
  observeRead,
  evidenceGuide,
  toolOutcome,
  readTarget,
} from "../server/read-evidence.mjs";

const request = (url) => ({
  name: "http_request",
  args: { url, method: "GET", body: "", connectionId: "" },
});
const response = (status = 200, text = "SOURCE original material") => ({
  status,
  text,
  contentType: "text/plain",
});
const observe = (state, call, result, step) =>
  observeRead(state, { ...call, id: `task:call-${step}` }, result, step);
const say = (content) => ({ role: "assistant", content });
const call = (tool) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: "read",
      type: "function",
      function: { name: tool.name, arguments: JSON.stringify(tool.args) },
    },
  ],
});
const run = (f, task) => f.runtime.run(task.id, new AbortController().signal);
async function source(t) {
  const visits = [];
  const server = http.createServer((req, res) => {
    visits.push({ method: req.method, url: req.url });
    res.writeHead(req.url === "/blocked" ? 403 : 200, {
      "Content-Type": "text/plain",
    });
    res.end(req.url === "/blocked" ? "Forbidden" : `SOURCE ${req.url}`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(
    () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(r);
      }),
  );
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    visits: (paths) =>
      paths
        ? visits.filter((r) => paths.includes(r.url)).length
        : visits.length,
    requests: () => visits,
  };
}

test("interleaved identical successful reads and forbidden pages receive usable receipts and can finish without pausing", async (t) => {
  const site = await source(t);
  let requests = 0,
    warned = false;
  const f = controlFixture(t, {
    complete: async (_bot, messages) => {
      requests++;
      if (
        messages
          .filter((m) => m.role === "system")
          .map((m) => m.content)
          .join("\n")
          .includes("执行器检测到重复读取且内容未变化")
      ) {
        warned = true;
        assert.match(
          messages
            .filter((m) => m.role === "system")
            .map((m) => m.content)
            .join("\n"),
          /call:task_/,
        );
        assert.match(
          messages
            .filter((m) => m.role === "system")
            .map((m) => m.content)
            .join("\n"),
          /403.*网站拒绝访问/,
        );
        return say(
          "依据已有资料交付阶段结论；被拒绝的来源未核实，不再重复请求。",
        );
      }
      return call(
        request(`${site.url}/${requests % 2 ? "article" : "blocked"}`),
      );
    },
  });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const task = f.root();
  await run(f, task);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  assert.equal(warned, true);
  assert.ok(requests <= 10);
  // Only the URLs this scenario requests count as repeated evidence reads.
  // Browser favicon/port-discovery traffic is unrelated to the model calls.
  assert.equal(
    site.visits(["/article", "/blocked"]),
    requests - 1,
    JSON.stringify(site.requests()),
  );
  const notices = f.store.messages(task.conversationId);
  assert.ok(notices.some((m) => /重复读取/.test(m.content)));
  assert.ok(
    notices.some((m) => m.role === "assistant" && /来源未核实/.test(m.content)),
  );
});

test("persistent read loops retain limits across automatic rounds and restart, while explicit steering can recover", async (t) => {
  const site = await source(t);
  const f = controlFixture(t, {
    complete: async () => call(request(`${site.url}/article`)),
  });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, maxSteps: 2, maxAutoRounds: 50 });
  const task = f.root();
  await run(f, task);
  await run(f, task);
  const ledger = f.store.get("tasks", task.id).flow.reads;
  assert.ok(ledger.stall);
  await f.restart();
  assert.deepEqual(f.store.get("tasks", task.id).flow.reads, ledger);
  for (
    let i = 0;
    i < 8 && f.store.get("tasks", task.id).status !== "paused";
    i++
  )
    await run(f, task);
  const stopped = f.store.get("tasks", task.id);
  assert.equal(stopped.pauseReason, "stalled");
  assert.ok(
    stopped.steps <= 11,
    "only two tool-free delivery attempts may extend the loop limit",
  );
  assert.ok(
    site.visits() <= 8,
    "delivery attempts must not execute returned tools",
  );
  assert.equal(
    f.store.events(task.id).filter((e) => e.type === "delivery_retry").length,
    2,
  );
  assert.match(stopped.error, /内容没有变化/);
  assert.match(stopped.error, /article/);
  assert.equal(f.store.all("artifacts").length, 0);
  const firstReceipt = stopped.flow.reads.entries[0].ref;
  f.runtime.control(
    task.id,
    "steer",
    "停止重复读取，交付已核实部分并列出缺失项。",
  );
  f.runtime.complete = async () => say("已核实部分与尚缺资料分别列出。");
  await run(f, task);
  assert.equal(f.store.get("tasks", task.id).status, "completed");
  assert.match(
    f.runtime.contexts.read(
      { ref: firstReceipt },
      f.store.get("tasks", task.id),
    ).content,
    /SOURCE/,
  );
});

test("new pages, changed responses, pagination and completed writes are productive; neutral reads do not erase a loop", () => {
  let state;
  const req = request("https://example.org/article");
  for (let step = 0; step < 20; step++)
    state = observe(state, req, response(200, `revision-${step}`), step);
  assert.equal(state.stall, null);
  for (let step = 20; step < 35; step++)
    state = observe(
      state,
      {
        name: "history_read",
        args: { ref: "context:1", offset: (step - 20) * 6000 },
      },
      { content: `PAGE ${step}`, offset: (step - 20) * 6000 },
      step,
    );
  assert.equal(state.stall, null);
  for (let step = 35; step < 40; step++)
    state = observe(state, req, response(), step);
  assert.ok(state.stall);
  state = observe(
    state,
    { name: "file_list", args: { path: "." } },
    { files: [] },
    40,
  );
  assert.ok(
    state.stall,
    "an unrelated successful query cannot clear repeated evidence",
  );
  for (let step = 41; step < 44; step++)
    state = observe(
      state,
      request(`https://example.org/fresh/${step}`),
      response(200, `FRESH-${step}`),
      step,
    );
  assert.ok(
    state.stall,
    "unrelated fresh pages do not erase an unresolved loop",
  );
  for (let step = 44; step < 48; step++)
    state = observe(state, req, response(), step);
  assert.ok(state.stall);
  state = observe(
    state,
    { name: "file_write", effect: true },
    { ok: true },
    48,
  );
  assert.equal(state.stall, null);
  state = observe(state, req, response(), 49);
  assert.equal(
    state.stall,
    null,
    "a read after a real write starts a fresh validation stage",
  );
});

test("file/editor cycles survive tab clicks and new page IDs while real edits and pagination remain productive", () => {
  let state;
  const input = { name: "zh:title", value: "稿件已经写好", visible: true };
  for (let step = 0; step < 18; step++) {
    state = observe(
      state,
      step % 2
        ? { name: "browser_read", args: { pageId: `page_${step}` } }
        : { name: "file_read", args: { path: "draft.md" } },
      step % 2
        ? {
            pageId: `page_${step}`,
            url: "https://site.test/editor#draft-1",
            inputs: [input],
            text: "编辑器",
          }
        : {
            sha256: "verified-draft",
            offset: 0,
            nextOffset: null,
            content: "已完成正文",
          },
      step,
    );
    state = observe(
      state,
      {
        name: "browser_action",
        effect: true,
        args: {
          actions: [{ kind: "click", target: "role=tab:中文", value: "" }],
        },
      },
      { completedActions: 1 },
      step,
    );
  }
  assert.ok(state.stall);
  assert.ok(state.stall.repeatedSteps.length >= 4);
  assert.equal(state.entries.length, 2);
  assert.match(evidenceGuide(state), /draft.md|editor/);
  const edited = observe(
    state,
    {
      name: "browser_action",
      effect: true,
      args: {
        actions: [
          {
            kind: "fill",
            target: 'input[name="zh:title"]',
            value: "新稿件标题",
          },
        ],
      },
    },
    { completedActions: 1 },
    20,
  );
  assert.equal(edited.stall, null);
  let fresh;
  for (let step = 0; step < 20; step++)
    fresh = observe(
      fresh,
      {
        name: "file_read",
        args: { path: "long.md", offset: step * 1000, limit: 1000 },
      },
      {
        sha256: "one-long-file",
        offset: step * 1000,
        nextOffset: (step + 1) * 1000,
        content: `segment-${step}`,
      },
      step,
    );
  assert.equal(fresh.stall, null);
  for (let step = 20; step < 40; step++)
    fresh = observe(
      fresh,
      { name: "browser_read", args: { pageId: "stable" } },
      {
        url: `https://site.test/editor#draft-${step}`,
        text: "新稿",
        inputs: [input],
      },
      step,
    );
  assert.equal(fresh.stall, null);
  for (let step = 40; step < 60; step++)
    fresh = observe(
      fresh,
      { name: "file_read", args: { path: "draft.md" } },
      { sha256: `revision-${step}`, offset: 0, content: `changed-${step}` },
      step,
    );
  assert.equal(fresh.stall, null);
});

test("reopening the same editor and listing fresh tab IDs do not invent new evidence", () => {
  let state;
  for (let step = 0; step < 18; step++) {
    const tabs = Array.from({ length: step + 1 }, (_, i) => ({
      id: `page-${i}`,
      url: "https://site.test/editor",
      title: "编辑器",
    }));
    state = observe(
      state,
      step % 2
        ? { name: "browser_tabs", args: {} }
        : { name: "browser_open", args: { url: "https://site.test/editor" } },
      step % 2
        ? tabs
        : {
            pageId: `page-${step}`,
            url: "https://site.test/editor",
            title: "编辑器",
            text: "同一份未改动草稿",
            inputs: [],
          },
      step,
    );
  }
  assert.ok(state.stall);
  assert.equal(state.entries.length, 2);
});

test("real file/editor loop with a paused child stops spending requests and retains completed drafts", async (t) => {
  const site = await source(t);
  let requests = 0,
    pageId;
  const f = controlFixture(t, {
    browserHeadless: true,
    complete: async () => {
      const index = requests++ % 6;
      return call(
        index < 3
          ? {
              name: "file_read",
              args: { path: ["en.md", "zh.md", "ja.md"][index] },
            }
          : index === 3
            ? { name: "browser_read", args: { pageId } }
            : index === 4
              ? { name: "file_list", args: { path: "." } }
              : { name: "browser_tabs", args: {} },
      );
    },
  });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({
    id: f.bot.id,
    permissions: { browser: "auto" },
    maxSteps: 100,
  });
  const task = f.root(),
    worker = f.runtime.saveBot({ name: "已经交稿的作者" });
  const pending = f.runtime.enqueue({
    botId: worker.id,
    parentId: task.id,
    source: "delegation",
    goal: "第二篇的缺口",
  });
  f.store.patch("tasks", pending.id, {
    status: "paused",
    pauseReason: "handoff",
  });
  for (const name of ["en.md", "zh.md", "ja.md"])
    writeFileSync(path.join(f.runtime.workspace, name), `FINAL_DRAFT_${name}`);
  pageId = (await f.exec(task, "browser_open", { url: site.url + "/editor" }))
    .pageId;
  await run(f, task);
  const stopped = f.store.get("tasks", task.id);
  assert.equal(stopped.pauseReason, "stalled");
  assert.equal(stopped.status, "paused");
  assert.ok(requests <= 28, `spent ${requests} model requests`);
  assert.equal(
    f.store.events(task.id).filter((e) => e.type === "delivery_retry").length,
    2,
  );
  assert.equal(f.store.get("tasks", pending.id).status, "paused");
  const receipt = f.store.calls(task.id).find((c) => c.name === "file_read");
  assert.match(
    f.runtime.contexts.read({ ref: `call:${receipt.id}` }, stopped).content,
    /FINAL_DRAFT/,
  );
  assert.ok(f.store.all("runtimeIssues").some((i) => i.taskId === task.id));
  await f.restart();
  assert.equal(f.store.get("tasks", task.id).status, "paused");
  assert.equal(requests <= 28, true);
});

test("equivalent query ordering is one read; different sites, parameters and credential bindings stay distinct", () => {
  let state;
  for (let step = 0; step < 8; step++)
    state = observe(
      state,
      request(
        `https://example.org/api?${step % 2 ? "b=2&a=1" : "a=1&b=2"}#section`,
      ),
      response(),
      step,
    );
  assert.equal(state.entries.length, 1);
  assert.ok(state.stall);
  for (const [i, url] of [
    "https://other.example.org/api?a=1&b=2",
    "https://example.org/api?a=2&b=2",
  ].entries())
    state = observe(state, request(url), response(), 10 + i);
  const credentialRequest = request("https://example.org/api?a=1&b=2");
  credentialRequest.args.connectionId = "other-connection";
  state = observe(state, credentialRequest, response(), 12);
  assert.equal(state.entries.length, 4);
  assert.doesNotMatch(
    readTarget(
      request("https://user:pass@example.org/api?token=PRIVATE#SECRET"),
    ),
    /user|pass|PRIVATE|SECRET/,
  );
  assert.doesNotMatch(evidenceGuide(state), /a=1|other-connection/);
  for (const code of [401, 403, 404, 429])
    assert.equal(
      toolOutcome(request("https://example.org"), response(code)).error,
      true,
    );
  assert.equal(
    toolOutcome(
      request("https://example.org"),
      response(200, '{"error":{"code":"invalidtitle"}}'),
    ).error,
    true,
  );
  assert.equal(
    toolOutcome(
      request("https://example.org"),
      response(200, '{"results":[{"error":"article about error handling"}]}'),
    ).error,
    false,
  );
});

test("task-specific original receipts survive context compaction and remain inaccessible to unrelated tasks", async (t) => {
  const f = controlFixture(t),
    task = f.root(),
    other = f.root();
  const entry = {
    ...request("https://example.org/evidence?token=private-value"),
    id: `${task.id}:first`,
    taskId: task.id,
    status: "done",
    result: JSON.stringify(response()),
    effect: false,
  };
  f.store.saveCall(entry);
  f.runtime.flow.result(task.id, entry);
  for (let i = 0; i < 20; i++)
    f.runtime.contexts.append(task.id, [
      { role: "assistant", content: `history-${i}:` + "X".repeat(4000) },
    ]);
  f.runtime.contexts.prepare(
    f.store.get("tasks", task.id),
    { ...f.bot, contextBudget: 20000 },
    "fixture",
    [],
  );
  const current = f.store.get("tasks", task.id),
    guide = f.runtime.flow.guidance(current);
  assert.match(guide, /已读资料索引/);
  assert.doesNotMatch(guide, /private-value/);
  assert.match(
    f.runtime.contexts.read({ ref: current.flow.reads.entries[0].ref }, current)
      .content,
    /SOURCE/,
  );
  assert.throws(
    () =>
      f.runtime.contexts.read(
        { ref: current.flow.reads.entries[0].ref },
        other,
      ),
    /无权读取/,
  );
  assert.doesNotMatch(f.runtime.flow.guidance(other), /example.org/);
});

test("old tasks reconstruct their bounded evidence index without issuing requests or changing completed receipts", (t) => {
  const f = controlFixture(t),
    task = f.root();
  for (let i = 0; i < 180; i++)
    f.store.saveCall({
      ...request("https://example.org/article"),
      id: `${task.id}:${i}`,
      taskId: task.id,
      status: "done",
      result: JSON.stringify(response()),
      effect: false,
    });
  const before = f.store.calls(task.id);
  f.runtime.flow.start(f.store.get("tasks", task.id));
  const current = f.store.get("tasks", task.id);
  assert.equal(current.flow.reads.entries[0].count, 160);
  assert.equal(
    current.flow.reads.stall.repeatedSteps.length,
    0,
    "upgrade allows corrective model turns before stopping",
  );
  assert.deepEqual(f.store.calls(task.id), before);
  f.runtime.flow.start(current);
  assert.deepEqual(
    f.store.get("tasks", task.id).flow.reads,
    current.flow.reads,
  );
});

test("progress targets redact credential-bearing paths as well as query strings", (t) => {
  const f = controlFixture(t),
    task = f.root();
  f.vault.rememberTransient("PRIVATE_PATH_SECRET");
  const tool = request(
    "https://example.org/PRIVATE_PATH_SECRET/resource?token=PRIVATE_QUERY",
  );
  for (let i = 0; i < 4; i++) {
    const entry = {
      ...tool,
      id: `${task.id}:read-${i}`,
      taskId: task.id,
      status: "done",
      effect: false,
      result: JSON.stringify(response(403)),
    };
    f.store.saveCall(entry);
    f.store.patch("tasks", task.id, { steps: i });
    f.runtime.flow.result(task.id, entry);
  }
  f.runtime.flow.plan(f.store.get("tasks", task.id), call(tool).tool_calls);
  const serialized = JSON.stringify({
    flow: f.store.get("tasks", task.id).flow,
    messages: f.store.messages(task.conversationId),
  });
  assert.doesNotMatch(serialized, /PRIVATE_PATH_SECRET|PRIVATE_QUERY/);
  assert.match(serialized, /REDACTED/);
});
