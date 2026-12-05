import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { chromium } from "playwright";
import { controlFixture } from "./control-fixture.mjs";
import { hash } from "../server/runtime.mjs";
import {
  uploadedImageAction,
  mediaRecordForUrl,
} from "../server/browser-image-selection.mjs";
import {
  uploadedImageProgress,
  knownUploadedRecord,
} from "../server/upload-receipts.mjs";
import { browserContextView } from "../server/browser-observation.mjs";
import { executionReceipts } from "../server/context-receipts.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=",
  "base64",
);

test("verified uploads are reused across select, media cards, radio lists and table checkboxes", async (t) => {
  let uploads = 0,
    base;
  const layouts = {
    select:
      '<select id="pick" onchange="chosen()"><option value="">Choose</option><option value="/asset.png">New cover</option><option value="/old.png">Same name, old file</option></select>',
    cards:
      '<dialog open><button id="pick" onclick="chosen()"><img src="/asset.png">Use image</button><button id="old"><img src="/old.png">Use image</button></dialog>',
    list: '<ul><li><label><input id="pick" type="radio" name="photo" onchange="chosen()"><img src="/asset.png">Photo</label></li><li><img src="/old.png">Photo</li></ul>',
    table:
      '<table><tr><td><input id="pick" type="checkbox" onchange="chosen()"></td><td><img src="/asset.png">Photo</td><td><button id="remove">Delete</button></td></tr></table>',
    textTable:
      '<dialog open><table><tr data-id="new-record"><td><button id="pick" onclick="chosen()">New cover</button></td></tr><tr data-id="old-record"><td><button>New cover</button></td></tr></table></dialog>',
    idSelect:
      '<select id="pick" onchange="chosen()"><option value="">Choose</option><option value="old-record">New cover</option><option value="new-record">New cover</option></select>',
  };
  const web = http.createServer(async (req, res) => {
    if (req.url === "/upload") {
      for await (const part of req) {
      }
      uploads++;
      res.writeHead(201, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          image: { id: "new-record", alt: "New cover", url: "/asset.png" },
        }),
      );
    }
    if (req.url.endsWith(".png")) {
      res.setHeader("content-type", "image/png");
      return res.end(png);
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<input type="file" id="upload">${layouts[req.url.slice(1)]}<output id="state">Unselected</output><script>
   function chosen(){document.querySelector('#state').textContent='SELECTED_EXACT_IMAGE';document.querySelector('dialog[open]')?.close()}
   document.querySelector('#upload').onchange=async e=>{const d=new FormData();d.append('image',e.target.files[0]);await fetch('/upload',{method:'POST',body:d})};
  </script>`);
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => web.close(r)));
  base = `http://127.0.0.1:${web.address().port}`;
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  writeFileSync(path.join(f.runtime.workspace, "cover.png"), png);
  const task = f.root();
  for (const layout of Object.keys(layouts)) {
    const opened = await f.exec(task, "browser_open", {
      url: base + "/" + layout,
    });
    if (layout === "select") {
      const upload = await f.exec(task, "browser_action", {
        pageId: opened.pageId,
        actions: [{ kind: "upload", target: "#upload", value: "cover.png" }],
      });
      assert.equal(upload.completedActions, 1, JSON.stringify(upload));
    }
    const selected = await f.exec(task, "browser_select_uploaded_image", {
      pageId: opened.pageId,
      target: "#pick",
      sha256: hash(png),
    });
    assert.equal(selected.completedActions, 1, JSON.stringify(selected));
    assert.match(selected.text, /SELECTED_EXACT_IMAGE/);
    assert.equal(selected.imageSha256, hash(png));
    const scoped = { ...task, knowledgeContext: { siteOrigin: base } };
    assert.match(uploadedImageProgress(f.store, scoped), /asset\.png/);
    assert.equal(
      uploadedImageProgress(f.store, { ...scoped, rootId: "another-task" }),
      "",
    );
    assert.equal(
      uploadedImageProgress(f.store, {
        ...scoped,
        knowledgeContext: { siteOrigin: "https://other.test" },
      }),
      "",
    );
    if (layout === "select") await f.restart();
  }
  assert.equal(
    uploads,
    1,
    "the same image is uploaded once and reused in every layout",
  );
  assert.equal(f.store.all("approvals").length, 0);
});

test("text-only selection requires matching exact-URL record ID and label, never similar names or row action buttons", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(
    '<table><tr data-id="397"><td><button id="pick">New cover</button><button id="delete">Delete</button></td></tr><tr data-id="398"><td><button id="old">New cover</button></td></tr></table>',
  );
  const url = "https://media.test/exact.png",
    record = { id: "397", labels: ["New cover"] };
  assert.deepEqual(await uploadedImageAction(page, "#pick", url, record), {
    kind: "click",
    target: "#pick",
    value: "",
  });
  for (const target of ["#old", "#delete"])
    await assert.rejects(uploadedImageAction(page, target, url, record));
  await assert.rejects(uploadedImageAction(page, "#pick", url), /只有文字/);
  await assert.rejects(
    uploadedImageAction(page, "#pick", url, { id: "397", labels: ["file.jpg"] }),
    /已确认.*记录.*显示文字.*相同接口/s,
    "an exact known record with missing display text must not trigger the same API lookup",
  );
  await page
    .locator("#pick")
    .evaluate((e) => e.closest("tr").setAttribute("data-id", "changed"));
  await assert.rejects(uploadedImageAction(page, "#pick", url, record));
  const api = { docs: [{ id: 397, url, alt: "New cover" }] };
  assert.deepEqual(mediaRecordForUrl(api, url), record);
  assert.equal(mediaRecordForUrl({ id: 397, image: { url } }, url), undefined);
  assert.equal(
    mediaRecordForUrl(
      { error: true, doc: { id: 397, url, alt: "New cover" } },
      url,
    ),
    undefined,
  );
  assert.equal(
    mediaRecordForUrl({ id: 397, url: "exact.png", alt: "New cover" }, url),
    undefined,
  );
  assert.equal(
    mediaRecordForUrl(
      { docs: [...api.docs, { id: 398, url, alt: "New cover" }] },
      url,
    ),
    undefined,
  );
  assert.equal(
    mediaRecordForUrl(
      { id: 397, url: "https://media.test/old.png", alt: "New cover" },
      url,
    ),
    undefined,
  );
});

test("legacy media record evidence comes only from successful later GET receipts in the same task and origin", () => {
  const task = { id: "root", rootId: "root" };
  const receipt = {
    rootId: "root",
    origin: "https://media.test",
    url: "https://media.test/exact.png",
    confirmedAt: "2026-11-07T01:00:00Z",
  };
  const record = { id: 397, url: receipt.url, alt: "New cover" };
  const call = {
    taskId: "root",
    name: "http_request",
    args: { url: "https://media.test/library", method: "GET" },
    finishedAt: "2026-11-07T02:00:00Z",
    result: {
      url: "https://media.test/library",
      status: 200,
      text: JSON.stringify({ doc: record }),
    },
  };
  const store = (c) => ({ recentCalls: () => [c] });
  assert.deepEqual(knownUploadedRecord(store(call), task, receipt), {
    id: "397",
    labels: ["New cover"],
  });
  assert.deepEqual(
    knownUploadedRecord(store(call), task, {
      ...receipt,
      mediaRecord: { id: "397", labels: ["Old caption"] },
    }),
    { id: "397", labels: ["New cover"] },
  );
  for (const patch of [
    { taskId: "other" },
    { finishedAt: "2026-11-07T00:00:00Z" },
    { finishedAt: undefined },
    { args: { ...call.args, method: "POST" } },
    { args: { ...call.args, url: "https://foreign.test/library" } },
    { result: { ...call.result, status: 404 } },
    { result: { ...call.result, status: undefined } },
    { result: { ...call.result, url: "https://foreign.test/library" } },
  ])
    assert.equal(
      knownUploadedRecord(store({ ...call, ...patch }), task, receipt),
      undefined,
    );
});

test("media selection refuses wrong, ambiguous, private, disabled and changed items before a click", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const expected = "https://images.example/verified.png";
  await page.setContent(`<img id="good" src="${expected}">
  <button id="wrong"><img src="https://images.example/old.png">verified.png</button>
  <button id="many"><img src="${expected}"><img src="https://images.example/other.png"></button>
  <button id="disabled" disabled><img src="${expected}"></button>
  <div data-xiaoyi-private><button id="private"><img src="${expected}"></button></div>
  <button id="hidden" hidden><img src="${expected}"></button>
  <table><tr><td><img src="${expected}"></td><td><button id="delete">Delete</button></td></tr></table>`);
  assert.deepEqual(await uploadedImageAction(page, "#good", expected), {
    kind: "click",
    target: "#good",
    value: "",
  });
  for (const target of [
    "#wrong",
    "#many",
    "#disabled",
    "#private",
    "#hidden",
    "#delete",
    "img",
  ])
    await assert.rejects(
      uploadedImageAction(page, target, expected),
      undefined,
      target,
    );
  await page
    .locator("#good")
    .evaluate((e) => (e.src = "https://images.example/replaced.png"));
  await assert.rejects(uploadedImageAction(page, "#good", expected));
});

test("upload proof remains on compact browser views and historical receipts without claiming cover binding", () => {
  const upload = {
    status: "confirmed",
    sha256: "a".repeat(64),
    url: "https://site.example/exact.png",
    confirmedAt: "2026-11-07T00:00:00Z",
  };
  const result = {
    pageId: "p",
    url: "https://site.example/edit",
    inputCount: 1,
    inputs: [
      { selector: "#title", tag: "INPUT", visible: true, value: "Title" },
    ],
    notices: [],
    text: "Editor",
    uploads: [upload],
    status: "completed",
    completedActions: 1,
    totalActions: 1,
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
            name: "browser_action",
            arguments: JSON.stringify({
              pageId: "p",
              actions: [
                { kind: "upload", target: "#file", value: "cover.png" },
              ],
            }),
          },
        },
      ],
    },
    {
      role: "tool",
      _contextId: 2,
      _toolName: "browser_action",
      tool_call_id: "a",
      content: JSON.stringify(result),
    },
  ];
  const before = JSON.stringify(protocol);
  const view = JSON.parse(browserContextView(protocol[1], 6000).content);
  assert.equal(view.uploads[0].url, upload.url);
  assert.ok(JSON.stringify(view).length <= 6000);
  const receipt = executionReceipts(protocol, 0, undefined, true);
  assert.match(JSON.stringify(receipt), /exact\.png/);
  assert.equal(JSON.stringify(protocol), before, "original remains immutable");
  const task = {
    id: "r",
    rootId: "r",
    knowledgeContext: { siteOrigin: "https://site.example" },
  };
  const prompt = uploadedImageProgress(
    { all: () => [{ ...upload, rootId: "r", origin: "https://site.example" }] },
    task,
  );
  assert.match(prompt, /不等于各封面字段已绑定/);
  assert.doesNotMatch(prompt, /已发布/);
});
