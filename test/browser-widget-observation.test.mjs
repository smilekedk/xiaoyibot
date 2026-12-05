import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import { browserContextView } from "../server/browser-observation.mjs";
import { observeBrowserPage } from "../server/browser-observation.mjs";
import { chromium } from "playwright";

test("compound selections keep their displayed value apart from search input and live-region chatter", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<body>
    <div id="field-period"><label for="period-input">Period</label>
      <span aria-live="polite">${"Use arrows to navigate options. ".repeat(40)}</span>
      <div><span>Period Alpha</span><button aria-label="Remove Period Alpha">Remove</button></div>
      <input id="period-input" role="combobox" aria-controls="choices">
      <div id="choices" role="listbox"><div id="beta" role="option">Period Beta</div></div>
    </div>
    <div data-field-name="topic"><label>Topic</label><span>Technology</span><input role="combobox"></div>
    <div id="field-secret"><span data-xiaoyi-private>NEVER_EXPOSE</span><input role="combobox"></div>
  </body>`);
  const result = await page.evaluate(observeBrowserPage, {
    controlsOnly: true,
  });
  const period = result.inputs.find((i) => i.id === "period-input");
  assert.equal(
    period.valueLength,
    0,
    "empty search box is not an empty selection",
  );
  assert.match(period.fieldContext, /Period Alpha/);
  assert.doesNotMatch(period.fieldContext, /Use arrows|Period Beta/);
  assert.ok(
    period.options.some((o) => o.label === "Period Beta"),
    "available choices remain observable",
  );
  assert.ok(
    result.notices.some((n) => n.includes("Use arrows")),
    "live status remains in its own channel",
  );
  assert.ok(!JSON.stringify(result).includes("NEVER_EXPOSE"));
  const view = JSON.parse(
    browserContextView(
      {
        _toolName: "browser_read",
        _contextId: 1,
        content: JSON.stringify(result),
      },
      6000,
    ).content,
  );
  assert.match(
    view.fields.find((f) => f.selector === "#period-input").fieldContext,
    /Period Alpha/,
  );
  assert.match(
    view.fields.find((f) => /Technology/.test(f.fieldContext || ""))
      .fieldContext,
    /Technology/,
  );
  assert.doesNotMatch(
    view.widgets.find((w) => w.fieldId === "field-period").summary,
    /Use arrows/,
  );
});

async function editor(t) {
  const submissions = [];
  const server = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/save") {
      let data = "";
      for await (const part of req) data += part;
      submissions.push(data);
      res.statusCode = data === "ai" ? 200 : 400;
      res.end(data === "ai" ? "Saved" : "Missing image kind");
      return;
    }
    res.end(`<!doctype html><body><h1>Media editor</h1>
   <div id="field-imageKind"><label for="field-imageKind">图片性质*</label>
    <input id="generated-input-27" role="combobox" aria-required="true" aria-invalid="true" aria-controls="media-options" aria-expanded="false" onclick="openOptions()">
    <div class="field-error">该字段为必填项目。</div></div>
   <div id="media-options" role="listbox" hidden>
    <div id="image-ai" role="option" onclick="choose('ai',this)">AI illustration</div>
    <div id="image-photo" role="option" onclick="choose('photo',this)">Photograph</div>
    <div data-xiaoyi-private><div role="option">NEVER_EXPOSE_PRIVATE</div></div></div>
   <div data-field-name="audience"><button role="combobox" type="button">Readers</button></div>
   <div data-xiaoyi-private><label>NEVER_EXPOSE_PRIVATE</label><input role="combobox"></div>
   <button><span data-xiaoyi-private>NEVER_EXPOSE_NESTED_PRIVATE</span></button>
   <input type="password" value="NEVER_EXPOSE_PASSWORD"><input type="file" hidden>
   <button id="save" onclick="save()">Save image</button><p role="status" id="result"></p>
   <script>let choice='';function openOptions(){document.querySelector('#media-options').hidden=false;document.querySelector('#generated-input-27').setAttribute('aria-expanded','true')}
   function choose(v,e){choice=v;e.setAttribute('aria-selected','true');document.querySelector('#generated-input-27').value=e.textContent;document.querySelector('#generated-input-27').setAttribute('aria-invalid','false');document.querySelector('.field-error').hidden=true;document.querySelector('#media-options').hidden=true}
   async function save(){const r=await fetch('/save',{method:'POST',body:choice});document.querySelector('#result').textContent=await r.text()}</script></body>`);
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
  return { ...f, task, pageId: opened.pageId, submissions };
}

test("an observed custom field can be selected and saved without guessing generated IDs or submitting an incomplete form", async (t) => {
  const f = await editor(t);
  const read = await f.exec(f.task, "browser_read", {
    pageId: f.pageId,
    fields: ["imageKind"],
    inputOffset: 18,
  });
  assert.deepEqual(read.missingFields, []);
  assert.equal(read.inputOffset, 0);
  assert.equal(read.requestedInputOffset, 18);
  assert.equal(read.inputs.length, 1);
  const field = read.inputs[0];
  assert.equal(field.label, "图片性质*");
  assert.equal(field.role, "combobox");
  assert.equal(field.constraints.required, true);
  assert.equal(field.invalid, true);
  assert.deepEqual(field.validationMessages, ["该字段为必填项目。"]);
  assert.equal(
    field.options,
    undefined,
    "closed menu must not invent available choices",
  );
  await f.exec(f.task, "browser_action", {
    pageId: f.pageId,
    actions: [{ kind: "click", target: field.selector, value: "" }],
  });
  const expanded = await f.exec(f.task, "browser_read", {
    pageId: f.pageId,
    fields: ["field-imageKind"],
  });
  const ai = expanded.inputs[0].options.find(
    (o) => o.label === "AI illustration",
  );
  assert.ok(ai?.selector);
  assert.equal(expanded.inputs[0].optionCount, 2);
  assert.ok(!JSON.stringify(expanded).includes("NEVER_EXPOSE"));
  const view = JSON.parse(
    browserContextView(
      {
        _toolName: "browser_read",
        _contextId: "widget",
        content: JSON.stringify(expanded),
      },
      6000,
    ).content,
  );
  assert.equal(view.fields[0].role, "combobox");
  assert.equal(view.fields[0].invalid, true);
  assert.equal(view.fields[0].options[0].selector, ai.selector);
  await f.exec(f.task, "browser_action", {
    pageId: f.pageId,
    actions: [{ kind: "click", target: ai.selector, value: "" }],
  });
  const page = await f.exec(f.task, "browser_read", { pageId: f.pageId });
  const save = page.elements.find((e) => e.text === "Save image" && e.visible);
  assert.ok(save?.selector);
  const receipt = await f.exec(f.task, "browser_action", {
    pageId: f.pageId,
    actions: [{ kind: "click", target: save.selector, value: "" }],
  });
  assert.deepEqual(f.submissions, ["ai"]);
  assert.deepEqual(
    receipt.writeObservation.requests.map((r) => r.status),
    [200],
  );
  assert.deepEqual(receipt.notices, ["Saved"]);
  assert.equal(f.store.all("approvals").length, 0);
});

test("widget observation preserves privacy and returns a stable unique file input selector", async (t) => {
  const f = await editor(t);
  const page = await f.exec(f.task, "browser_read", { pageId: f.pageId });
  assert.ok(!JSON.stringify(page).includes("NEVER_EXPOSE"));
  assert.equal(
    page.inputs.find((i) => i.type === "file").selector,
    'input[type="file"]',
  );
  const audience = await f.exec(f.task, "browser_read", {
    pageId: f.pageId,
    fields: ["audience"],
  });
  assert.equal(audience.inputs.length, 1);
  assert.equal(audience.inputs[0].role, "combobox");
  const media = page.inputs.find((i) => i.fieldId === "field-imageKind");
  await f.exec(f.task, "browser_action", {
    pageId: f.pageId,
    actions: [{ kind: "click", target: media.selector, value: "" }],
  });
  const expanded = await f.exec(f.task, "browser_read", { pageId: f.pageId });
  const options = expanded.elements.filter(
    (e) => e.role === "option" && e.visible,
  );
  assert.deepEqual(
    options.map((e) => e.text),
    ["AI illustration", "Photograph"],
  );
  assert.ok(!JSON.stringify(expanded).includes("NEVER_EXPOSE"));
});

test("long editors retain language controls without reading hidden menus or manuscript text", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const tabs = [
    "简体中文",
    "English",
    "日本語",
    "繁體中文",
    "Français",
    "Deutsch",
    "Español",
  ];
  await page.setContent(`<body><div hidden>${Array.from({ length: 150 }, (_, i) => `<button>Hidden ${i}</button>`).join("")}</div>
    <div class="editor-toolbar">${Array.from({ length: 70 }, (_, i) => `<button>Format ${i}</button>`).join("")}</div>
    ${tabs.map((name, i) => `<button id="tab-${i}" onclick="document.querySelector('#active').value=this.textContent">${name}</button>`).join("")}
    <input id="active"><label for="body">正文</label><div id="field-body"><div contenteditable="true" id="body">${"LONG_MANUSCRIPT ".repeat(10000)}</div></div>
    <button id="publish">Publish</button><p role="status">Draft saved</p></body>`);
  const result = await page.evaluate(observeBrowserPage, {
    includeElements: true,
  });
  const view = JSON.parse(
    browserContextView(
      {
        _toolName: "browser_read",
        _contextId: 1,
        content: JSON.stringify(result),
      },
      6000,
    ).content,
  );
  for (const name of [...tabs, "Publish"])
    assert.ok(
      view.controls.some((c) => c.text === name),
      name,
    );
  assert.ok(!view.controls.some((c) => c.text.startsWith("Hidden")));
  assert.deepEqual(view.notices, ["Draft saved"]);
  const compact = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    controlsOnly: true,
  });
  assert.equal(compact.text, undefined);
  assert.equal(compact.elements, undefined);
  assert.ok(
    !JSON.stringify(compact).includes(
      "LONG_MANUSCRIPT LONG_MANUSCRIPT LONG_MANUSCRIPT LONG_MANUSCRIPT LONG_MANUSCRIPT LONG_MANUSCRIPT",
    ),
  );
  const body = compact.inputs.find((c) => c.id === "body");
  assert.equal(body.value, undefined);
  assert.ok(body.valueLength > 100000);
  const french = compact.controls.find((c) => c.text === "Français");
  await page.locator(french.selector).click();
  assert.equal(await page.locator("#active").inputValue(), "Français");
  const exact = await page.evaluate(observeBrowserPage, { fields: ["body"] });
  assert.ok(exact.inputs[0].value.length > 100000);
});
