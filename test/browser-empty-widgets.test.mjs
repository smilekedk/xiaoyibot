import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import {
  observeBrowserPage,
  browserContextView,
} from "../server/browser-observation.mjs";
import { controlFixture } from "./control-fixture.mjs";
import http from "node:http";

const markup = `<!doctype html><body><div id="field-en__cover" class="field-type upload"><label class="field-label" for="field-en__cover">封面图片</label><button id="choose-existing"><span>从现有中选择</span></button></div>
<div id="field-en__sources" class="field-type array-field"><span class="field-label" for="field-en__sources">参考来源</span><button id="add-source" onclick="add()"><span>添加 Source</span></button></div>
<div id="field-ja__sources" hidden><label>Japanese sources</label><button>HIDDEN_BUTTON</button></div>
<div data-field-name="other"><button id="other">OTHER_ACTION</button></div><div data-field-name="current"><button id="current">CURRENT_ACTION</button></div>
<div id="field-private" data-xiaoyi-private><button>PRIVATE_SECRET</button><input value="PRIVATE_SECRET"></div>
<input type="password" id="field-password" value="PASSWORD_SECRET">
<script>function add(){const group=document.querySelector('#field-en__sources');const row=document.createElement('div');row.innerHTML='<div id="field-en__sources__0__citation"><label>Citation</label><input id="citation" value="Source title"></div><div id="field-en__sources__0__url"><label>URL</label><input id="url" value="https://source.example/reference"></div>';group.appendChild(row);}</script></body>`;

test("actual upload/array containers report their existing buttons before the first input, and grouped reads include newly added rows", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(markup);
  const r = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    fields: ["en__cover", "field-en__sources"],
    controlsOnly: true,
  });
  assert.deepEqual(r.missingFields, []);
  assert.equal(r.inputs.length, 0);
  assert.equal(r.widgets.length, 2);
  const cover = r.widgets.find((w) => w.fieldId === "field-en__cover"),
    sources = r.widgets.find((w) => w.fieldId === "field-en__sources");
  assert.equal(sources.label, "参考来源");
  assert.equal(sources.inputCount, 0);
  assert.deepEqual(
    sources.controls.map((c) => c.text),
    ["添加 Source"],
  );
  assert.deepEqual(
    cover.controls.map((c) => c.text),
    ["从现有中选择"],
  );
  const projected = JSON.parse(
    browserContextView(
      { _toolName: "browser_read", _contextId: 1, content: JSON.stringify(r) },
      6000,
    ).content,
  );
  assert.deepEqual(projected.widgets, r.widgets);
  assert.ok(projected.controls.some((c) => c.selector === "#add-source"));
  assert.ok(!JSON.stringify(projected).includes("SECRET"));
  assert.ok(!JSON.stringify(projected).includes("OTHER_ACTION"));
  await page.locator(sources.controls[0].selector).click();
  const filled = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    fields: ["en__sources"],
  });
  assert.deepEqual(
    filled.inputs.map((x) => x.value),
    ["Source title", "https://source.example/reference"],
  );
  assert.equal(filled.widgets[0].inputCount, 2);
  assert.deepEqual(filled.missingFields, []);
  const individual = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    fields: ["field-en__sources__0__url"],
  });
  assert.equal(individual.inputs.length, 1);
  assert.equal(individual.inputs[0].value, "https://source.example/reference");
  const unknown = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    fields: ["missing", "password", "private"],
  });
  assert.deepEqual(unknown.missingFields, ["missing", "password", "private"]);
  assert.ok(!JSON.stringify(unknown).includes("SECRET"));
  const idless = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    fields: ["other", "current"],
  });
  assert.deepEqual(
    idless.widgets.map((w) => w.controls.map((c) => c.text)),
    [["OTHER_ACTION"], ["CURRENT_ACTION"]],
  );
});

test("production browser_read can discover and operate an empty source array without a guessed input selector or a full manuscript read", async (t) => {
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(markup);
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
  const before = await f.exec(task, "browser_read", {
    pageId: opened.pageId,
    fields: ["en__sources"],
    controlsOnly: true,
  });
  assert.deepEqual(before.missingFields, []);
  const button = before.widgets[0].controls.find(
    (c) => c.text === "添加 Source",
  );
  assert.ok(button?.selector);
  await f.exec(task, "browser_action", {
    pageId: opened.pageId,
    actions: [{ kind: "click", target: button.selector, value: "" }],
  });
  const after = await f.exec(task, "browser_read", {
    pageId: opened.pageId,
    fields: ["en__sources"],
    controlsOnly: true,
  });
  assert.equal(after.inputCount, 2);
  assert.equal(after.widgets[0].inputCount, 2);
  assert.equal(f.store.all("approvals").length, 0);
});
