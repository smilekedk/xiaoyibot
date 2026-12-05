import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import {
  browserContextView,
  browserBatchReceipt,
  observeBrowserPage,
} from "../server/browser-observation.mjs";

const languages = [
  "简体中文",
  "English",
  "日本語",
  "繁體中文",
  "Français",
  "Deutsch",
  "Español",
];
const project = (data, limit = 6000) =>
  JSON.parse(
    browserContextView(
      {
        _toolName: "browser_action",
        _contextId: 17,
        content: JSON.stringify(data),
      },
      limit,
    ).content,
  );

test("large widget descriptions do not evict the editor and non-ARIA language tabs", () => {
  const controls = [
    ...Array.from({ length: 12 }, (_, i) => ({
      tag: "BUTTON",
      text: `Navigation ${i}`,
      selector: `#nav-${i}`,
      visible: true,
    })),
    ...languages.map((text, i) => ({
      tag: "BUTTON",
      text,
      selector: `#language-${i}`,
      visible: true,
      formControl: true,
      tabControl: true,
    })),
    {
      tag: "BUTTON",
      text: "Publish",
      selector: "#publish",
      visible: true,
      formControl: true,
    },
  ];
  const bodySelector =
    "form > " + "div > ".repeat(25) + "div[contenteditable=true]";
  const inputs = [
    { selector: "#title", visible: true, label: "Title", value: "" },
    { selector: "#summary", visible: true, label: "Summary", value: "" },
    { selector: bodySelector, visible: true, contentEditable: true, value: "" },
    ...Array.from({ length: 15 }, (_, i) => ({
      selector: `#metadata-${i}`,
      visible: true,
      label: `Metadata ${i}`,
      value: "",
    })),
  ];
  const widgets = Array.from({ length: 9 }, (_, i) => ({
    selector: `#source-${i}`,
    fieldId: `source-${i}`,
    rowCount: 20,
    rowCountBasis: "existing_dom_rows",
    summary: "Long repeated description ".repeat(70),
    controls: Array.from({ length: 8 }, (_, j) => ({
      selector: `#source-${i}-control-${j}`,
      text: `Source action ${j}`,
    })),
    rows: Array.from({ length: 20 }, (_, j) => ({
      index: j,
      fieldId: `source-${i}-row-${j}`,
      selector: `#source-${i}-row-${j}`,
      label: `Source ${j}`,
    })),
  }));
  const data = {
    url: "https://example.test/editor",
    inputs,
    inputCount: inputs.length,
    controls,
    controlCount: controls.length,
    widgets,
  };
  const original = JSON.stringify(data);
  for (const limit of [6000, 10000]) {
    const view = project(data, limit);
    assert.ok(JSON.stringify(view).length <= limit);
    assert.ok(
      view.fields.some((f) => f.selector === bodySelector && f.contentEditable),
    );
    for (const name of [...languages, "Publish"])
      assert.ok(
        view.controls.some((c) => c.text === name),
        name,
      );
    assert.equal(view.widgets[0].rowCount, 20);
    assert.equal(view.widgets[0].rowsTruncated, true);
    if (view.widgets.length < widgets.length)
      assert.equal(view.widgetsTruncated, true);
  }
  assert.equal(JSON.stringify(data), original);
});

test("compact action receipts name executed fields without claiming unsent fields were filled", () => {
  const args = {
    pageId: "p",
    actions: [{ kind: "fill", target: "#internalTitle", value: "Title" }],
  };
  const receipt = browserBatchReceipt(args, { completedActions: 1 });
  const data = {
    ...receipt,
    url: "https://example.test/editor",
    inputs: [
      { selector: "#body", contentEditable: true, visible: true, value: "" },
    ],
    writeObservation: {
      state: "network_error",
      requests: [{ method: "POST", status: "failed" }],
    },
    error: "Background write interrupted",
  };
  const view = project(data);
  assert.deepEqual(view.completed, [
    { index: 0, kind: "fill", target: "#internalTitle" },
  ]);
  assert.equal(view.fields[0].valueLength, 0);
  assert.equal(view.writeObservation.state, "network_error");
  assert.equal(view.error, data.error);
  assert.match(receipt.note, /未列出的字段不能视为已填写/);
  assert.doesNotMatch(receipt.note, /剩余操作尚未执行/);
});

test("browser observation identifies an anonymous rich editor and native CSS tabs without exposing private fields", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<nav>${Array.from({ length: 12 }, (_, i) => `<button>Navigation ${i}</button>`).join("")}</nav>
    <form><div class="tabs-field__tabs">${languages.map((name, i) => `<button class="tabs-field__tab-button" id="language-${i}" type="button">${name}</button>`).join("")}</div>
      <label for="title">Title</label><input id="title">
      <section><div><div contenteditable="true">Body text</div></div></section>
      <button id="publish" type="button">Publish</button></form>
    <div data-xiaoyi-private><input value="NEVER_EXPOSE_PRIVATE"></div><input type="password" value="NEVER_EXPOSE_PASSWORD">`);
  const data = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    controlsOnly: true,
  });
  assert.ok(!JSON.stringify(data).includes("NEVER_EXPOSE"));
  const editor = data.inputs.find((i) => i.contentEditable);
  assert.ok(editor?.selector);
  assert.equal(editor.formControl, true);
  assert.equal(
    data.controls.find((c) => c.text === "Navigation 0").formControl,
    undefined,
  );
  for (const name of languages)
    assert.equal(data.controls.find((c) => c.text === name).tabControl, true);
  const view = project(data);
  for (const name of languages)
    assert.ok(view.controls.some((c) => c.text === name));
  await page
    .locator(view.fields.find((f) => f.contentEditable).selector)
    .fill("Verified editor target");
  assert.equal(
    await page.locator('[contenteditable="true"]').innerText(),
    "Verified editor target",
  );
});

test("a long completed batch keeps exact selectors and declares omitted execution receipts", () => {
  const actions = Array.from({ length: 40 }, (_, i) => ({
    kind: "fill",
    target: "form > " + "div > ".repeat(24) + `input:nth-of-type(${i + 1})`,
    value: "",
  }));
  const receipt = browserBatchReceipt(
    { pageId: "p", actions },
    { completedActions: actions.length },
  );
  const view = project({
    ...receipt,
    url: "https://example.test/editor",
    inputs: [
      { selector: "#body", contentEditable: true, visible: true, value: "" },
    ],
  });
  assert.ok(JSON.stringify(view).length <= 6000);
  assert.ok(view.fields.some((f) => f.selector === "#body"));
  assert.equal(view.completedActions, 40);
  assert.equal(view.completedCount, 40);
  assert.equal(view.completedTruncated, true);
  assert.equal(view.completed[0].target, actions[0].target);
  assert.equal(view.remainingActions, 0);
});

test("a missing named field is a scoped miss, not an empty or vanished form", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(
    `<form><input id="field-title" name="title" value="PUBLIC TITLE"><div contenteditable="true">PRIVATE_DRAFT_CONTENT</div><input type="password" value="NEVER_SECRET"><div data-xiaoyi-private><input value="NEVER_PRIVATE"></div></form>`,
  );
  const data = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    fields: ["body", "coverAlt"],
  });
  assert.equal(data.inputCount, 0);
  assert.equal(data.matchedInputCount, 0);
  assert.equal(data.availableInputCount, 2);
  assert.equal(data.fieldScope, "requested_fields");
  assert.deepEqual(data.missingFields, ["body", "coverAlt"]);
  assert.ok(
    data.fieldQueryCandidates.some((c) => c.contentEditable && c.selector),
  );
  assert.doesNotMatch(
    JSON.stringify(data),
    /NEVER_|PRIVATE_DRAFT_CONTENT|PUBLIC TITLE/,
  );
  assert.match(data.fieldQueryNote, /不表示表单消失/);
  const view = project(data);
  assert.equal(view.availableInputCount, 2);
  assert.equal(view.matchedInputCount, 0);
  assert.ok(view.fieldQueryCandidates.some((c) => c.contentEditable));
  await page.setContent(
    `<form><input name="background"></form><dialog open><input name="dialogInput"></dialog>`,
  );
  const overlay = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    fields: ["background"],
  });
  assert.equal(overlay.fieldScope, "active_overlay");
  assert.equal(overlay.availableInputCount, undefined);
  assert.equal(overlay.fieldQueryCandidates, undefined);
  assert.deepEqual(overlay.deferredFields, ["background"]);
});

test("missing-field candidates remain exact and explicitly truncate within the observation budget", () => {
  const data = {
    url: "https://example.test/editor",
    inputs: [],
    inputCount: 0,
    requestedFields: ["missing"],
    missingFields: ["missing"],
    availableInputCount: 20,
    matchedInputCount: 0,
    fieldQueryCandidates: Array.from({ length: 8 }, (_, i) => ({
      selector:
        "form > " + "div > ".repeat(150) + `input:nth-of-type(${i + 1})`,
    })),
  };
  const view = project(data);
  assert.ok(JSON.stringify(view).length <= 6000);
  assert.equal(view.fieldQueryCandidatesTruncated, true);
  assert.ok(view.fieldQueryCandidates.length < 8);
  for (let i = 0; i < view.fieldQueryCandidates.length; i++)
    assert.equal(
      view.fieldQueryCandidates[i].selector,
      data.fieldQueryCandidates[i].selector,
    );
  assert.equal(view.availableInputCount, 20);
});
