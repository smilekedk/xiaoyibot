import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import { browserContextView } from "../server/browser-observation.mjs";
import { executionReceipts } from "../server/context-receipts.mjs";

async function fixture(t, { dynamic = false } = {}) {
  let publications = 0;
  const server = http.createServer(async (req, res) => {
    res.setHeader("content-type", "text/html;charset=utf-8");
    if (req.url === "/publish") {
      publications++;
      return res.end("published");
    }
    if (req.url === "/media/9")
      return res.end('<label>Media alt<input id="alt" name="alt"></label>');
    res.end(`<!doctype html><body>
      <input name="slug" value="example-article">
      <button id="lang-0" onclick="tab(0)">English${dynamic ? "3" : ""}</button>
      <button id="lang-1" onclick="tab(1)">Français${dynamic ? "3" : ""}</button>
      <section id="editor"></section>
      <label>Write count<input id="write-count" name="writes" value="0" readonly></label>
      <div data-xiaoyi-private><label>Private<input id="private" value="private-test-value"></label></div>
      <button id="publish" onclick="publish()">发布文章</button><div role="status" id="status"></div>
      <script>
      const data=[{title:'',body:''},{title:'',body:''}]; let active=0;
      if(location.pathname==='/articles/saved')data[0]={title:'Title 0',body:'Final body 0'};
      function written(){document.querySelector('#write-count').value++}
      function tab(n){active=n;const editor=document.querySelector('#editor');
        editor.innerHTML='<label>Title<input id="title" name="title"></label><label>Body<textarea id="body" name="body"></textarea></label>';
        const title=editor.querySelector('#title'),body=editor.querySelector('#body');
        title.value=data[n].title;body.value=data[n].body;
        title.oninput=e=>{data[n].title=e.target.value;written()};
        body.oninput=e=>{data[n].body=e.target.value;written();if(${dynamic})document.querySelector('#lang-'+n).textContent=['English0','Français0'][n]};
      }
      async function publish(){await fetch('/publish',{method:'POST'});document.querySelector('#status').textContent='发布成功'}
      tab(0);</script></body>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", {
    allowLocalNetwork: true,
    operationPolicy: "workspace_auto",
  });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const task = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: origin,
    goal: "发布一篇双语文章，核验后交付。",
  });
  const files = [];
  for (let i = 0; i < 2; i++) {
    const artifact = await f.exec(task, "file_write", {
      path: `draft-${i}.json`,
      content: JSON.stringify({
        slug: "example-article",
        title: `Title ${i}`,
        body: `Final body ${i}`,
        alt: "Reviewed cover",
      }),
      expectedHash: "",
    });
    assert.ok(artifact.sha256, JSON.stringify(artifact));
    files.push({ path: artifact.path, sha256: artifact.sha256 });
  }
  const reviewer = f.runtime.saveBot({ name: "Independent reviewer" });
  f.runtime.saveBot({ id: task.botId, reviewerId: reviewer.id });
  const request = await f.exec(task, "request_content_review", {
    files,
    criteria: "核对全部最终稿。",
  });
  const review = await f.exec(
    f.store.get("tasks", request.taskId),
    "submit_content_review",
    { files, summary: "Verified final manuscripts", findings: [] },
  );
  assert.equal(review.verdict, "pass", JSON.stringify(review));
  f.store.patch("tasks", request.taskId, { status: "completed" });
  const page = await f.exec(task, "browser_open", {
    url: `${origin}/articles/4`,
  });
  for (let i = 0; i < 2; i++) {
    const before = [
      `button:text-is(${JSON.stringify(["English", "Français"][i] + (dynamic ? "3" : ""))})`,
    ];
    const result = await f.exec(task, "browser_fill_from_file", {
      pageId: page.pageId,
      ...files[i],
      fields: [
        { target: "#title", pointer: "/title", before },
        { target: "#body", pointer: "/body" },
      ],
    });
    assert.equal(result.status, "completed", JSON.stringify(result));
  }
  const bindingKey = JSON.stringify([origin, "example-article"]);
  return {
    ...f,
    task,
    files,
    origin,
    pageId: page.pageId,
    binding: () =>
      f.store.get("tasks", task.id).reviewedPublicationDrafts[bindingKey],
    publications: () => publications,
  };
}

const publish = (f) =>
  f.exec(f.task, "browser_publish_reviewed", {
    pageId: f.pageId,
    slug: "example-article",
    target: "#publish",
  });
const writes = async (f) => {
  const result = await f.exec(f.task, "browser_read", {
    pageId: f.pageId,
    fields: ["writes"],
  });
  return result.inputs.find((input) => input.name === "writes").value;
};

test("expired count-bearing tabs yield exact repair batches; verification repairs bindings without rewriting or repeating review", async (t) => {
  const f = await fixture(t, { dynamic: true });
  const before = await writes(f);
  for (let i = 0; i < 2; i++) {
    const blocked = await publish(f);
    assert.equal(
      blocked.fieldMismatch.reason,
      "navigation_unavailable",
      JSON.stringify(blocked),
    );
    assert.equal(f.publications(), 0);
    const group = blocked.fieldMismatch.relatedFields;
    assert.equal(group.length, 2);
    assert.ok(group.every((field) => field.path === f.files[i].path));
    const repaired = await f.exec(f.task, "browser_fill_from_file", {
      pageId: f.pageId,
      ...f.files[i],
      verifyOnly: true,
      fields: group.map((field, index) => ({
        target: field.target,
        pointer: field.pointer,
        replaceBefore: field.replaceBefore,
        ...(index === 0 ? { before: [`#lang-${i}`] } : {}),
      })),
    });
    assert.equal(repaired.status, "completed", JSON.stringify(repaired));
    assert.equal(repaired.fieldsWritten, 0);
    assert.equal(repaired.verifiedFields.length, 2);
    assert.equal(repaired.filledFields, undefined);
    assert.equal(await writes(f), before);
  }
  assert.equal(f.store.all("contentReviews").length, 1);
  assert.equal(f.binding().fields.length, 4);
  const published = await publish(f);
  assert.equal(published.status, "completed", JSON.stringify(published));
  assert.equal(f.publications(), 1);
  await publish(f);
  assert.equal(f.publications(), 1);
  assert.equal(f.store.all("approvals").length, 0);
});

test("pure verification uses read policy, retires legacy empty prompts, and keeps ask-all and real clicks gated", async (t) => {
  const f = await fixture(t);
  const before = await writes(f);
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  const args = {
    pageId: f.pageId,
    ...f.files[1],
    verifyOnly: true,
    bindingScope: "auxiliary",
    fields: [{ target: "#body", pointer: "/body" }],
  };
  const id = `${f.task.id}:legacy-empty-verification`;
  f.store.saveCall({
    id,
    taskId: f.task.id,
    name: "browser_fill_from_file",
    args,
    effect: true,
    status: "pending",
  });
  f.store.put("approvals", {
    id: `approval:${id}`,
    taskId: f.task.id,
    type: "action",
    name: "browser_action",
    args: { pageId: f.pageId, actions: [] },
    status: "pending",
  });
  const checked = await f.exec(
    f.task,
    "browser_fill_from_file",
    args,
    "legacy-empty-verification",
  );
  assert.equal(checked.status, "completed", JSON.stringify(checked));
  assert.equal(checked.fieldsWritten, 0);
  assert.equal(checked.verifiedFields.length, 1);
  assert.equal(await writes(f), before);
  assert.equal(f.publications(), 0);
  assert.equal(f.store.get("approvals", `approval:${id}`).status, "superseded");
  assert.equal(
    f.store.all("approvals").filter((a) => a.status === "approved").length,
    0,
  );
  await assert.rejects(
    f.exec(
      f.task,
      "browser_fill_from_file",
      {
        ...args,
        fields: [{ target: "#body", pointer: "/body", before: ["#lang-1"] }],
      },
      "click-still-gated",
    ),
  );
  assert.equal(
    f.store.get("approvals", `approval:${f.task.id}:click-still-gated`).args
      .actions[0].kind,
    "click",
  );
  f.store.patch("settings", "global", { operationPolicy: "ask_all" });
  await assert.rejects(
    f.exec(f.task, "browser_fill_from_file", args, "all-ask-read"),
  );
  assert.equal(
    f.store.get("approvals", `operation:${f.task.id}:all-ask-read`).name,
    "browser_read",
  );
  f.store.patch("settings", "global", { operationPolicy: "workspace_auto" });
  f.store.put("approvals", {
    id: `approval:${f.task.id}:rejected-read`,
    taskId: f.task.id,
    name: "browser_action",
    args: { pageId: f.pageId, actions: [] },
    status: "rejected",
  });
  assert.match(
    (await f.exec(f.task, "browser_fill_from_file", args, "rejected-read"))
      .error,
    /拒绝/,
  );
  assert.equal(f.publications(), 0);
});

test("a pending browser call whose page closed retires only its own unanswered prompt without executing or granting it", async (t) => {
  const f = await fixture(t);
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  const args = {
    pageId: f.pageId,
    ...f.files[1],
    verifyOnly: true,
    bindingScope: "auxiliary",
    fields: [{ target: "#body", pointer: "/body", before: ["#lang-1"] }],
  };
  await assert.rejects(
    f.exec(f.task, "browser_fill_from_file", args, "stale-read"),
  );
  const approvalId = `approval:${f.task.id}:stale-read`;
  assert.equal(f.store.get("approvals", approvalId).status, "pending");
  f.store.put("approvals", {
    id: "approval:unrelated",
    taskId: f.task.id,
    name: "browser_action",
    status: "pending",
    args: {
      pageId: f.pageId,
      actions: [{ kind: "click", target: "#publish", value: "" }],
    },
  });
  await f.runtime.releaseTaskBrowser(f.task.id);
  const ended = await f.exec(
    f.task,
    "browser_fill_from_file",
    args,
    "stale-read",
  );
  assert.match(ended.error, /标签页已失效/);
  assert.equal(f.store.get("approvals", approvalId).status, "superseded");
  assert.equal(
    f.store.get("approvals", "approval:unrelated").status,
    "pending",
  );
  assert.equal(f.store.call(`${f.task.id}:stale-read`).status, "done");
  assert.equal(f.publications(), 0);
});

test("verify-only refuses changed, private and falsely targeted content and never publishes via a before click", async (t) => {
  const f = await fixture(t);
  const original = structuredClone(f.binding());
  await f.exec(f.task, "browser_action", {
    pageId: f.pageId,
    actions: [{ kind: "fill", target: "#body", value: "Unreviewed text" }],
  });
  const before = await writes(f);
  const changed = await f.exec(f.task, "browser_fill_from_file", {
    pageId: f.pageId,
    ...f.files[1],
    verifyOnly: true,
    fields: [
      {
        target: "#body",
        pointer: "/body",
        before: ["#lang-1"],
        replaceBefore: original.fields.find(
          (field) => field.path === f.files[1].path,
        ).before,
      },
    ],
  });
  assert.equal(
    changed.fieldMismatch.reason,
    "value_differs",
    JSON.stringify(changed),
  );
  assert.equal(await writes(f), before);
  assert.deepEqual(f.binding(), original);
  const privateRead = await f.exec(f.task, "browser_fill_from_file", {
    pageId: f.pageId,
    ...f.files[1],
    verifyOnly: true,
    bindingScope: "auxiliary",
    fields: [{ target: "#private", pointer: "/alt" }],
  });
  assert.equal(
    privateRead.fieldMismatch.reason,
    "control_unavailable",
    JSON.stringify(privateRead),
  );
  assert.ok(!JSON.stringify(privateRead).includes("private-test-value"));
  const submit = await f.exec(f.task, "browser_fill_from_file", {
    pageId: f.pageId,
    ...f.files[1],
    verifyOnly: true,
    fields: [{ target: "#body", pointer: "/body", before: ["#publish"] }],
  });
  assert.match(submit.error, /发布按钮/);
  assert.equal(f.publications(), 0);
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "deny" } });
  const denied = await f.exec(f.task, "browser_fill_from_file", {
    pageId: f.pageId,
    ...f.files[1],
    verifyOnly: true,
    fields: [{ target: "#body", pointer: "/body", before: ["#lang-1"] }],
  });
  assert.match(denied.error, /未获准|关闭|禁用/);
});

test("auxiliary media fields stay separate; a changed article URL needs successful body verification before relocating", async (t) => {
  const f = await fixture(t);
  const original = structuredClone(f.binding());
  const media = await f.exec(f.task, "browser_open", {
    url: `${f.origin}/media/9`,
  });
  const args = {
    pageId: media.pageId,
    ...f.files[0],
    fields: [{ target: "#alt", pointer: "/alt" }],
  };
  const blocked = await f.exec(f.task, "browser_fill_from_file", args);
  assert.match(blocked.error, /辅助页面/);
  assert.deepEqual(f.binding(), original);
  const auxiliary = await f.exec(f.task, "browser_fill_from_file", {
    ...args,
    bindingScope: "auxiliary",
  });
  assert.equal(auxiliary.status, "completed", JSON.stringify(auxiliary));
  assert.equal(auxiliary.publicationBindingChanged, false);
  assert.deepEqual(f.binding(), original);
  const saved = await f.exec(f.task, "browser_open", {
    url: `${f.origin}/articles/saved`,
  });
  const oldBefore = original.fields.find(
    (field) => field.path === f.files[0].path,
  ).before;
  const incomplete = await f.exec(f.task, "browser_fill_from_file", {
    pageId: saved.pageId,
    ...f.files[0],
    verifyOnly: true,
    fields: [
      {
        target: "#body",
        pointer: "/body",
        before: ["#lang-0"],
        replaceBefore: oldBefore,
      },
      {
        target: "#title",
        pointer: "/title",
        before: ["#lang-1"],
        replaceBefore: oldBefore,
      },
    ],
  });
  assert.equal(incomplete.status, "partial", JSON.stringify(incomplete));
  assert.equal(incomplete.publicationBindingChanged, false);
  assert.deepEqual(f.binding(), original);
  const fields = original.fields
    .filter((field) => field.path === f.files[0].path)
    .map(({ target, pointer, before }) => ({
      target,
      pointer,
      before,
      replaceBefore: before,
    }));
  const verified = await f.exec(f.task, "browser_fill_from_file", {
    pageId: saved.pageId,
    ...f.files[0],
    fields,
    verifyOnly: true,
  });
  assert.equal(verified.status, "completed", JSON.stringify(verified));
  assert.equal(verified.fieldsWritten, 0);
  assert.equal(f.binding().editorUrl, `${f.origin}/articles/saved`);
  assert.equal(f.binding().fields.length, original.fields.length);
  assert.equal(f.publications(), 0);
});

test("verification receipts survive bounded context without becoming writes; long repair lists retain an archive and explicit truncation", () => {
  const fields = Array.from({ length: 40 }, (_, i) => ({
    target: `#field-${i}`,
    pointer: `/edition/field-${i}`,
  }));
  const result = {
    pageId: "p",
    url: "https://cms.example/editor",
    inputs: [],
    status: "completed",
    completedActions: 40,
    sourceFile: { path: "draft.json", sha256: "a".repeat(64) },
    fieldsWritten: 0,
    verifiedFields: fields,
    remainingFields: [],
    bindingScope: "auxiliary",
    publicationBindingChanged: false,
  };
  const protocol = [
    {
      role: "assistant",
      _contextId: 1,
      tool_calls: [
        {
          id: "a",
          type: "function",
          function: {
            name: "browser_fill_from_file",
            arguments: JSON.stringify({
              pageId: "p",
              verifyOnly: true,
              ...result.sourceFile,
              fields,
            }),
          },
        },
      ],
    },
    {
      role: "tool",
      _contextId: 2,
      _toolName: "browser_fill_from_file",
      tool_call_id: "a",
      content: JSON.stringify(result),
    },
  ];
  const original = JSON.stringify(protocol);
  const view = JSON.parse(browserContextView(protocol[1], 6000).content);
  assert.equal(view.fieldsWritten, 0);
  assert.equal(view.verifiedFieldsCount, 40);
  assert.equal(view.verifiedFieldsTruncated, true);
  assert.equal(view.publicationBindingChanged, false);
  const receipt = JSON.stringify(
    executionReceipts(protocol, 0, undefined, true),
  );
  assert.match(receipt, /fieldsWritten\\?":0/);
  assert.match(receipt, /draft.json/);
  assert.match(receipt, /verifiedFields/);
  const failed = {
    ...result,
    error: "tab missing",
    fieldMismatch: {
      reason: "navigation_unavailable",
      failedTarget: "#old-tab",
      relatedFields: fields.map((f) => ({
        ...f,
        path: "draft.json",
        sha256: "a".repeat(64),
        replaceBefore: ["#old-tab" + "x".repeat(120)],
      })),
    },
  };
  const repair = JSON.parse(
    browserContextView(
      { ...protocol[1], content: JSON.stringify(failed) },
      6000,
    ).content,
  );
  assert.ok(JSON.stringify(repair).length <= 6000);
  assert.equal(repair.fieldMismatch.relatedFieldsTruncated, true);
  assert.ok(repair.fieldMismatch.relatedFields.length > 0);
  assert.equal(repair.historyRef, "context:2");
  assert.equal(JSON.stringify(protocol), original);
});
