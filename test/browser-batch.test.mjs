import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import { Suspend } from "../server/runtime.mjs";

async function editor(t) {
  const events = [],
    published = [],
    submissions = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/event") {
      events.push(body);
      return res.end("ok");
    }
    if (req.url === "/publish") {
      published.push(JSON.parse(body));
      return res.end("ok");
    }
    if (req.url.startsWith("/reject?")) {
      res.statusCode = 422;
      return res.end("PRIVATE_RESPONSE_BODY");
    }
    if (req.url === "/validate") {
      submissions.push(body);
      await new Promise((resolve) => setTimeout(resolve, 180));
      res.statusCode = body ? 200 : 422;
      return res.end(body ? "OK" : "Incomplete zh-cn edition");
    }
    if (req.url === "/slow") {
      res.writeHead(200);
      res.flushHeaders();
      await new Promise((resolve) => setTimeout(resolve, 3500));
      return res.end("SLOW_OK");
    }
    res.end(`<!doctype html><title>三语稿件编辑器</title><body>
      <button id="en-tab" role="tab" aria-controls="en" aria-selected="true" onclick="tab('en')">English</button>
      <button id="zh-tab" role="tab" aria-controls="zh" aria-selected="false" onclick="tab('zh')">简体中文</button>
      <section id="en" role="tabpanel"><input name="en:title" value="Existing draft"><textarea name="en:body">${"已完成正文。".repeat(5000)}</textarea>
        <details><summary>SEO 设置</summary><input name="en:extraSeo"></details>
        <details><summary>SEO 设置</summary><input name="en:otherSeo"></details></section>
      <section id="zh" role="tabpanel" hidden><input name="zh-cn:title"><textarea name="zh-cn:body"></textarea>
        <details id="seo"><summary>SEO 设置</summary><input name="zh-cn:seoTitle"></details></section>
      <button id="publish" onclick="publish()">发布</button><p id="status"></p>
      <input name="publicEn" type="checkbox" checked><input name="noindex" type="checkbox">
      <button id="reject" onclick="fetch('/reject?opaque=PRIVATE_QUERY',{method:'POST',body:'PRIVATE_REQUEST_BODY'})">提交未完成稿</button>
      <div data-xiaoyi-private><input value="NEVER_EXPOSE_PRIVATE"></div>
      <form id="edition"><input name="translation"><button id="validate" type="button" onclick="validateEdition()">提交译稿</button>
      <button type="button" id="later" onclick="document.body.dataset.extra='ran'">下一项</button></form>
      <div role="alert" id="validation-result"></div>
      <button id="slow" onclick="fetch('/slow',{method:'POST'}).then(r=>r.text()).then(text=>document.querySelector('#validation-result').textContent=text)">慢速保存</button>
      <script>
      async function validateEdition(){await fetch('/event',{method:'PUT',body:'save-draft'});const r=await fetch('/validate',{method:'POST',body:document.querySelector('[name=translation]').value});document.querySelector('#validation-result').textContent=await r.text();}
      function tab(id) { for (const p of document.querySelectorAll('[role=tabpanel]')) p.hidden=p.id!==id; for(const b of document.querySelectorAll('[role=tab]')) b.setAttribute('aria-selected',b.getAttribute('aria-controls')===id); }
      document.addEventListener('input',e=>fetch('/event',{method:'POST',body:e.target.name}));
      async function publish(){const data=Object.fromEntries([...document.querySelectorAll('input[name],textarea[name]')].map(e=>[e.name,e.value]));await fetch('/publish',{method:'POST',body:JSON.stringify(data)});document.querySelector('#status').textContent='发布成功 /story/first';}
      </script></body>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", {
    allowLocalNetwork: true,
    operationPolicy: "balanced",
  });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const task = f.root();
  const opened = await f.exec(task, "browser_open", {
    url: `http://127.0.0.1:${server.address().port}`,
  });
  assert.ok(opened.pageId, JSON.stringify(opened));
  return { ...f, task, opened, events, published, submissions };
}

test("a delayed validation error reaches the same turn, prevents an unchanged repeat and allows a corrected form immediately", async (t) => {
  const f = await editor(t),
    pageId = f.opened.pageId;
  const submit = { kind: "click", target: "#validate", value: "" };
  const first = await f.exec(f.task, "browser_action", {
    pageId,
    actions: [submit, { kind: "click", target: "#later", value: "" }],
  });
  assert.deepEqual(
    first.writeObservation.requests.map((r) => r.status),
    [200, 422],
  );
  assert.equal(first.status, "partial");
  assert.equal(first.nextActionIndex, 1);
  assert.deepEqual(first.notices, ["Incomplete zh-cn edition"]);
  const archived = f.runtime.contexts.archive(f.task.id, {
    role: "tool",
    tool_call_id: "failure",
    _toolName: "browser_action",
    content: JSON.stringify(first),
  });
  const preview = JSON.parse(archived.content);
  assert.deepEqual(preview.notices, first.notices);
  assert.equal(preview.writeObservation.state, "http_error");
  assert.equal(preview.notExecuted[0].target, "#later");
  const again = await f.exec(f.task, "browser_action", {
    pageId,
    actions: [{ ...submit, target: "role=button:提交译稿" }],
  });
  assert.equal(again.writeObservation.state, "unchanged_rejected_form");
  assert.equal(again.completedActions, 0);
  assert.deepEqual(f.submissions, [""]);
  const focused = await f.exec(f.task, "browser_read", {
    pageId,
    fields: ["translation", "other"],
  });
  assert.deepEqual(focused.missingFields, ["other"]);
  assert.deepEqual(
    focused.inputs.map((x) => x.name),
    ["translation"],
  );
  assert.equal(focused.text, undefined);
  assert.ok(!JSON.stringify(focused).includes("已完成正文"));
  const fixed = await f.exec(f.task, "browser_action", {
    pageId,
    actions: [
      { kind: "fill", target: "[name=translation]", value: "已审核" },
      submit,
    ],
  });
  assert.equal(fixed.writeObservation.state, "responded");
  assert.deepEqual(fixed.notices, ["OK"]);
  assert.deepEqual(f.submissions, ["", "已审核"]);
});

test("idless same-label details expose unique usable selectors without an invented button role", async (t) => {
  const f = await editor(t),
    pageId = f.opened.pageId;
  const fields = await f.exec(f.task, "browser_read", {
    pageId,
    fields: ["en:extraSeo", "en:otherSeo"],
  });
  const [first, second] = fields.inputs;
  const control = first.revealControls[0];
  assert.equal(control.tag, "SUMMARY");
  assert.equal(control.role, null);
  assert.ok(control.selector);
  assert.notEqual(control.selector, second.revealControls[0].selector);
  const applied = await f.exec(f.task, "browser_action", {
    pageId,
    actions: [
      { kind: "click", target: control.selector, value: "" },
      { kind: "fill", target: first.selector, value: "Accurate SEO" },
    ],
  });
  assert.equal(applied.completedActions, 2, JSON.stringify(applied));
  const after = await f.exec(f.task, "browser_read", {
    pageId,
    fields: ["en:extraSeo", "en:otherSeo"],
  });
  assert.equal(after.inputs[0].value, "Accurate SEO");
  assert.equal(after.inputs[1].visible, false);
  assert.equal(after.inputs[1].value, "");
});

test("HTTP headers alone do not complete a submission and a pending request stops later batch actions", async (t) => {
  const f = await editor(t),
    pageId = f.opened.pageId;
  const result = await f.exec(f.task, "browser_action", {
    pageId,
    actions: [
      { kind: "click", target: "#slow", value: "" },
      { kind: "click", target: "#publish", value: "" },
    ],
  });
  assert.equal(result.status, "partial");
  assert.equal(result.completedActions, 1);
  assert.equal(result.writeObservation.state, "pending");
  assert.equal(result.writeObservation.requests[0].status, 200);
  assert.equal(result.writeObservation.requests[0].bodyPending, true);
  assert.equal(result.error, undefined);
  assert.equal(f.published.length, 0);
});

test("hidden language/SEO fields return a completed prefix and the rest can publish once", async (t) => {
  const f = await editor(t),
    pageId = f.opened.pageId;
  const initial = await f.exec(f.task, "browser_read", { pageId });
  const title = initial.inputs.find((e) => e.name === "zh-cn:title");
  assert.equal(title.visible, false);
  assert.equal(title.revealControls[0].selector, "#zh-tab");
  assert.equal(initial.elements.find((e) => e.id === "zh-tab").role, "tab");
  assert.ok(!JSON.stringify(initial).includes("NEVER_EXPOSE_PRIVATE"));
  // The editor is large: the active context must still preserve controls and visibility.
  const archived = f.runtime.contexts.archive(f.task.id, {
    role: "tool",
    tool_call_id: "read",
    _toolName: "browser_read",
    content: JSON.stringify(initial),
  });
  const preview = JSON.parse(archived.content);
  assert.equal(
    preview.fields.find((e) => e.selector === 'input[name="zh-cn:title"]')
      .visible,
    false,
  );
  assert.ok(preview.controls.some((e) => e.selector === "#zh-tab"));
  assert.ok(archived.content.length <= 16000);
  assert.equal(preview.archiveOffset, 0);
  assert.equal(preview.nextOffset, initial.nextOffset);
  let restored = "",
    archiveOffset = preview.archiveOffset;
  do {
    const chunk = f.runtime.contexts.read(
      { ref: preview.historyRef, offset: archiveOffset },
      f.task,
    );
    restored += chunk.content;
    archiveOffset = chunk.nextOffset;
  } while (archiveOffset !== null);
  assert.deepEqual(JSON.parse(restored), initial);
  await f.exec(f.task, "browser_action", {
    pageId,
    actions: [{ kind: "click", target: "role=tab:简体中文", value: "" }],
  });
  const args = {
    pageId,
    actions: [
      { kind: "fill", target: 'input[name="zh-cn:title"]', value: "钗头凤" },
      {
        kind: "fill",
        target: 'textarea[name="zh-cn:body"]',
        value: "已审核中文稿",
      },
      {
        kind: "fill",
        target: 'input[name="zh-cn:seoTitle"]',
        value: "陆游与唐琬",
      },
      { kind: "click", target: "#publish", value: "" },
    ],
  };
  const result = await f.exec(f.task, "browser_action", args, "fill-batch");
  assert.equal(result.status, "partial");
  assert.equal(result.completedActions, 2);
  assert.equal(result.nextActionIndex, 2);
  assert.equal(result.notExecuted.length, 2);
  assert.equal(
    result.inputs.find((e) => e.name === "zh-cn:seoTitle").visible,
    false,
  );
  assert.ok(
    result.inputs
      .find((e) => e.name === "zh-cn:seoTitle")
      .revealControls.some((e) => e.selector === "#seo > summary"),
  );
  assert.equal(f.published.length, 0);
  assert.notEqual(f.store.get("tasks", f.task.id).status, "needs_attention");
  // Replaying an already acknowledged tool call only returns its receipt.
  assert.deepEqual(
    await f.exec(f.task, "browser_action", args, "fill-batch"),
    result,
  );
  const prefixEvents = f.events.length;
  const done = await f.exec(
    f.task,
    "browser_action",
    {
      pageId,
      actions: [
        { kind: "click", target: "#seo > summary", value: "" },
        ...args.actions.slice(2),
      ],
    },
    "finish",
  );
  assert.equal(done.completedActions, 3);
  assert.equal(done.status, "completed");
  assert.equal(done.writeObservation.trigger.recognizedPublication, true);
  assert.equal(done.writeObservation.trigger.control.text, "发布");
  for (let i = 0; i < 40 && !f.published.length; i++)
    await new Promise((r) => setTimeout(r, 25));
  assert.equal(f.published.length, 1);
  assert.equal(f.published[0]["zh-cn:title"], "钗头凤");
  assert.equal(f.published[0]["zh-cn:seoTitle"], "陆游与唐琬");
  assert.equal(f.events.filter((e) => e === "zh-cn:title").length, 1);
  assert.equal(f.events.filter((e) => e === "zh-cn:body").length, 1);
  assert.ok(f.events.length >= prefixEvents);
  const read = await f.exec(f.task, "browser_read", { pageId });
  assert.match(read.text, /发布成功/);
  await f.restart();
  const call = f.store.call(`${f.task.id}:finish`);
  assert.deepEqual(
    await f.exec(f.task, "browser_action", call.args, "finish"),
    done,
  );
  assert.equal(f.published.length, 1);
});

test("native checkbox state survives compaction, setting a state twice changes it once, and failed writes are visible without payloads", async (t) => {
  const f = await editor(t);
  const { pageId } = f.opened;
  const read = () => f.exec(f.task, "browser_read", { pageId });
  const initial = await read();
  assert.equal(initial.inputs.find((x) => x.name === "noindex").checked, false);
  assert.equal(initial.inputs.find((x) => x.name === "publicEn").checked, true);
  const compact = f.runtime.contexts.archive(f.task.id, {
    role: "tool",
    tool_call_id: "state",
    _toolName: "browser_read",
    content: JSON.stringify(initial),
  });
  assert.equal(
    JSON.parse(compact.content).fields.find(
      (x) => x.selector === 'input[name="noindex"]',
    ).checked,
    false,
  );
  const checked = await f.exec(f.task, "browser_action", {
    pageId,
    actions: ["check", "check", "uncheck", "uncheck"].map((kind) => ({
      kind,
      target: 'input[name="noindex"]',
      value: "",
    })),
  });
  assert.equal(checked.completedActions, 4);
  assert.equal(checked.inputs.find((x) => x.name === "noindex").checked, false);
  await f.exec(f.task, "browser_action", {
    pageId,
    actions: [{ kind: "click", target: "#reject", value: "" }],
  });
  let observed;
  for (let i = 0; i < 12; i++) {
    observed = await read();
    if (observed.recentWriteRequests?.some((r) => r.status === 422)) break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.equal(f.events.filter((name) => name === "noindex").length, 2);
  const rejected = observed.recentWriteRequests.find((r) => r.status === 422);
  assert.equal(rejected.method, "POST");
  assert.deepEqual(Object.keys(rejected).sort(), [
    "method",
    "sequence",
    "status",
  ]);
  assert.doesNotMatch(
    JSON.stringify(observed),
    /PRIVATE_QUERY|PRIVATE_REQUEST_BODY|PRIVATE_RESPONSE_BODY/,
  );
});

test("recovery returns only acknowledged prefixes; in-flight actions and legacy unknown batches still need reconciliation", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  const args = {
    pageId: "gone",
    actions: [
      { kind: "click", target: "#publish", value: "" },
      { kind: "fill", target: "#title", value: "next" },
    ],
  };
  const save = (key, progress) =>
    f.store.saveCall({
      id: `${task.id}:${key}`,
      taskId: task.id,
      name: "browser_action",
      args,
      effect: true,
      status: "started",
      ...(progress ? { browserProgress: progress } : {}),
    });
  save("prefix", { phase: "settled", completedActions: 1 });
  await f.restart();
  assert.equal(f.store.get("tasks", task.id).status, "queued");
  const r = await f.exec(task, "browser_action", args, "prefix");
  assert.equal(r.recovered, true);
  assert.equal(r.completedActions, 1);
  assert.equal(r.notExecuted[0].target, "#title");
  save("uncertain", { phase: "acting", completedActions: 0 });
  save("old", null);
  for (const key of ["uncertain", "old"])
    await assert.rejects(
      f.exec(task, "browser_action", args, key),
      (e) => e instanceof Suspend && e.status === "needs_attention",
    );
  save("before", { phase: "preflight", completedActions: 0 });
  assert.equal(
    (await f.exec(task, "browser_action", args, "before")).status,
    "blocked",
  );
});

test("navigation during a later action preflight cannot retarget the approved batch", async (t) => {
  const website = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      req.url === "/other"
        ? '<input id="later" value="OTHER_PAGE_UNCHANGED">'
        : '<button id="go" onclick="setTimeout(()=>location.href=\'/other\',180)">转到另一页</button>',
    );
  });
  await new Promise((r) => website.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => website.close(r)));
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", {
    allowLocalNetwork: true,
    operationPolicy: "balanced",
  });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const task = f.root();
  const opened = await f.exec(task, "browser_open", {
    url: `http://127.0.0.1:${website.address().port}/`,
  });
  const result = await f.exec(task, "browser_action", {
    pageId: opened.pageId,
    actions: [
      { kind: "click", target: "#go", value: "" },
      { kind: "fill", target: "#later", value: "WRONG_PAGE_WRITE" },
    ],
  });
  assert.equal(result.status, "partial");
  assert.equal(result.completedActions, 1);
  assert.equal(result.notExecuted[0].target, "#later");
  assert.match(result.url, /\/other$/);
  assert.equal(result.inputs[0].value, "OTHER_PAGE_UNCHANGED");
});
