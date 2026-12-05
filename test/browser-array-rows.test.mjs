import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import {
  observeBrowserPage,
  browserContextView,
} from "../server/browser-observation.mjs";

async function pageFixture(t) {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  return browser.newPage();
}

test("lazy array rows are counted before their inputs mount; compact observations retain counts and the actual add button", async (t) => {
  const page = await pageFixture(t);
  await page.setContent(
    `<div class="array-field" id="field-sources"><label class="field-label">参考来源</label><button>Collapse</button>${Array.from({ length: 8 }, (_, i) => `<div id="sources-row-${i}"><div class="array-field__row"><button><span>展开</span></button><span class="row-label">Source ${i + 1}</span>${i === 0 ? '<input id="source-0" value="known">' : ""}</div></div>`).join("")}<button id="add"><span>添加 Source</span></button></div><div id="field-body" contenteditable="true">${"Long manuscript ".repeat(2000)}</div>`,
  );
  const observe = () =>
    page.evaluate(observeBrowserPage, {
      includeElements: true,
      controlsOnly: true,
      fields: ["sources"],
    });
  const before = await observe();
  const widget = before.widgets[0];
  assert.equal(widget.rowCount, 8);
  assert.equal(widget.inputCount, 1);
  assert.equal(widget.rows.filter((r) => r.inputCount === 0).length, 7);
  assert.ok(widget.controls.some((c) => c.selector === "#add"));
  for (const row of widget.rows)
    assert.equal(await page.locator(row.selector).count(), 1);
  await page.evaluate(() => {
    for (let i = 1; i < 8; i++)
      document
        .querySelector(`#sources-row-${i} .array-field__row`)
        .insertAdjacentHTML(
          "beforeend",
          `<input id="source-${i}" value="value ${i}">`,
        );
  });
  const after = await observe();
  assert.equal(after.widgets[0].rowCount, 8);
  assert.equal(after.widgets[0].inputCount, 8);
  for (const result of [before, after]) {
    const view = JSON.parse(
      browserContextView(
        {
          _toolName: "browser_read",
          _contextId: 7,
          content: JSON.stringify(result),
        },
        4500,
      ).content,
    );
    assert.equal(view.widgets[0].rowCount, 8);
    assert.ok(view.widgets[0].controls.some((c) => c.selector === "#add"));
    assert.ok(JSON.stringify(view).length <= 4500);
    assert.ok(!JSON.stringify(view).includes("Long manuscript"));
  }
});

test("row counts do not include nested arrays, unrelated fields or private content", async (t) => {
  const page = await pageFixture(t);
  await page.setContent(
    '<div class="array-field" id="field-outer"><div class="array-field__row"><div class="array-field" id="field-inner"><div class="array-field__row"><input></div><div class="array-field__row"><input></div></div></div></div><div class="array-field" id="field-secret" data-xiaoyi-private><div class="array-field__row">SECRET</div></div>',
  );
  const r = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    fields: ["outer", "inner", "secret"],
  });
  assert.equal(r.widgets.find((w) => w.fieldId === "field-outer").rowCount, 1);
  assert.equal(r.widgets.find((w) => w.fieldId === "field-inner").rowCount, 2);
  assert.ok(!JSON.stringify(r).includes("SECRET"));
  assert.ok(!r.widgets.some((w) => w.fieldId === "field-secret"));
});
