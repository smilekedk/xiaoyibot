import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import { browserContextView } from "../server/browser-observation.mjs";

test("a hash route waits for its data fetch before returning the new controls", async (t) => {
  const server = http.createServer(async (req, res) => {
    if (req.url === "/data") {
      await new Promise((r) => setTimeout(r, 400));
      return res.end("New editor");
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      `<body><div id="view">Old list</div><button id="go" onclick="location.hash='edit';fetch('/data').then(r=>r.text()).then(s=>document.querySelector('#view').innerHTML=s+'<input id=new-title>')">Edit</button></body>`,
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const root = f.root();
  const opened = await f.exec(root, "browser_open", {
    url: `http://127.0.0.1:${server.address().port}/`,
  });
  const result = await f.exec(root, "browser_action", {
    pageId: opened.pageId,
    actions: [{ kind: "click", target: "#go", value: "" }],
  });
  assert.match(result.url, /#edit$/);
  assert.match(result.text, /New editor/);
  assert.ok(result.inputs.some((i) => i.id === "new-title" && i.visible));
  assert.equal(result.renderPending, undefined);
});

test("browser open waits for a loading shell and returns real controls; hidden clicks have no effect", async (t) => {
  let writes = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/effect") {
      writes++;
      return res.end("ok");
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const html = `<h1>Editor</h1><button id="hidden" hidden onclick="fetch('/effect')">Hidden</button><button id="tab">日本語</button>`;
    res.end(
      `<body>正在打开编辑室…<script>setTimeout(()=>document.body.innerHTML=${JSON.stringify(html)},450)</script></body>`,
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const root = f.root();
  const opened = await f.exec(root, "browser_open", {
    url: `http://127.0.0.1:${server.address().port}/`,
  });
  assert.match(opened.text, /Editor/);
  assert.equal(opened.renderPending, undefined);
  assert.ok(opened.elements.some((e) => e.id === "tab" && e.visible));
  const start = Date.now();
  const result = await f.exec(root, "browser_action", {
    pageId: opened.pageId,
    actions: [{ kind: "click", target: "#hidden", value: "" }],
  });
  assert.match(result.error, /隐藏/);
  assert.equal(result.completedActions, 0);
  assert.ok(
    Date.now() - start < 5000,
    "must not spend the old 8-second action timeout",
  );
  assert.equal(writes, 0);
  assert.ok(result.elements.some((e) => e.id === "tab" && e.visible));
});

test("large file-fill receipts retain source hash, visible tabs, checked state and notices", () => {
  const inputs = Array.from({ length: 60 }, (_, i) => ({
    selector: `#field${i}`,
    visible: i < 8,
    value: "article".repeat(3000),
    options:
      i === 0
        ? Array.from({ length: 100 }, (_, n) => ({
            value: `/uploads/${n}.jpg`,
            label: `image ${n}`,
            selected: n === 99,
          }))
        : undefined,
  }));
  const data = {
    pageId: "editor",
    url: "https://example.com/edit",
    inputCount: 60,
    inputs,
    sourceFile: { path: "new.json", sha256: "verified-version" },
    completedActions: 8,
    status: "completed",
    notices: ["保存成功"],
    elements: [
      {
        tag: "BUTTON",
        visible: true,
        selector: "#ja",
        role: "tab",
        text: "日本語",
      },
    ],
    text: "article".repeat(3000),
  };
  const source = {
    role: "tool",
    _toolName: "browser_fill_from_file",
    _contextId: 13,
    content: JSON.stringify(data),
  };
  const view = browserContextView(source, 10000),
    result = JSON.parse(view.content);
  assert.ok(view.content.length <= 10000);
  assert.ok(view.content.length < source.content.length / 10);
  assert.equal(result.sourceFile.sha256, "verified-version");
  assert.equal(result.completedActions, 8);
  assert.deepEqual(result.notices, ["保存成功"]);
  assert.ok(result.controls.some((c) => c.selector === "#ja"));
  assert.ok(
    result.fields[0].options.some(
      (o) => o.value === "/uploads/99.jpg" && o.selected,
    ),
  );
  assert.equal(result.fields[0].optionsTruncated, true);
  assert.equal(result.historyRef, "context:13");
});

test("obsolete form snapshots are compacted before historical exchange receipts", (t) => {
  const f = controlFixture(t),
    root = f.root();
  const messages = [{ role: "user", content: "Keep my exact instructions" }];
  for (let i = 0; i < 5; i++)
    messages.push(
      {
        role: "assistant",
        reasoning_content: "thought ".repeat(900),
        tool_calls: [
          {
            id: `a${i}`,
            type: "function",
            function: {
              name: "browser_fill_from_file",
              arguments: JSON.stringify({
                pageId: "p",
                path: "draft.json",
                sha256: "hash",
                fields: [],
              }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: `a${i}`,
        _toolName: "browser_fill_from_file",
        content: JSON.stringify({
          pageId: "p",
          url: "https://example.com/edit",
          inputCount: 1,
          inputs: [
            {
              selector: "#body",
              visible: true,
              value: `snapshot-${i}-` + "body".repeat(500),
            },
          ],
          notices: [`receipt-${i}`],
          offset: 0,
          nextOffset: null,
          completedActions: 1,
          sourceFile: { path: "draft.json", sha256: "hash" },
        }),
      },
    );
  const task = f.runtime.contexts.append(root.id, messages);
  const wire = f.runtime.contexts.prepare(
    task,
    { ...f.bot, contextBudget: 200000 },
    "system",
    [],
  );
  const text = JSON.stringify(wire);
  assert.ok(!text.includes("snapshot-0-"));
  assert.ok(text.includes("snapshot-4-"));
  assert.ok(text.includes("receipt-0"));
  assert.ok(text.includes("Keep my exact instructions"));
  assert.ok(
    JSON.stringify(f.store.contextEntry(task.protocol[2]._contextId)).includes(
      "snapshot-0-",
    ),
  );
});
