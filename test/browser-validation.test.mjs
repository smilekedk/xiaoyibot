import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import {
  observeBrowserPage,
  browserContextView,
} from "../server/browser-observation.mjs";
import { currentBrowserViews } from "../server/browser-context-views.mjs";
import { executionReceipts } from "../server/context-receipts.mjs";

test("empty upload/array validation and late non-ARIA errors survive long editors, field filtering and model projection", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = ["en", "ja", "zh-hant", "fr", "de", "es"].flatMap((lang) =>
    ["cover", "sources"].map((field) => ({
      lang,
      field,
      message:
        field === "cover"
          ? "正式文章需要封面图片。"
          : "正式文章至少需要一条可追溯的参考来源。",
    })),
  );
  await page.setContent(`<body><input id="title" value="Valid title"><div contenteditable="true">${"MANUSCRIPT ".repeat(15000)}</div>
    ${errors.map((e) => `<div id="field-${e.lang}__${e.field}"><label>${e.lang} · ${e.field}</label><button>Add existing</button><div class="field-error">${e.message}</div></div>`).join("")}
    <div id="field-secret" data-xiaoyi-private><label>PRIVATE</label><div class="field-error">PRIVATE_SECRET</div></div>
    <div class="field-error">Safe <input type="password" value="PASSWORD_SECRET"></div>
    <div class="field-error" hidden>HIDDEN_SECRET</div>
    <div class="Toastify__toast-body">The following fields are invalid (12): ${errors.map((e) => e.lang + " · " + e.field).join(", ")}</div></body>`);
  for (const options of [
    { includeElements: true },
    { includeElements: true, controlsOnly: true },
    { fields: ["title"] },
  ]) {
    const observed = await page.evaluate(observeBrowserPage, options);
    assert.equal(observed.validationErrors.length, 12);
    assert.equal(observed.validationErrorCount, 12);
    assert.deepEqual(
      observed.validationErrors.map((e) => e.fieldId),
      errors.map((e) => `field-${e.lang}__${e.field}`),
    );
    assert.ok(observed.notices[0].includes("es · sources"));
    assert.ok(!JSON.stringify(observed.validationErrors).includes("SECRET"));
    const projected = JSON.parse(
      browserContextView(
        {
          _toolName: "browser_publish_reviewed",
          _contextId: 1,
          content: JSON.stringify(observed),
        },
        10000,
      ).content,
    );
    assert.deepEqual(projected.validationErrors, observed.validationErrors);
    assert.deepEqual(projected.notices, observed.notices);
    assert.ok(!JSON.stringify(projected).includes("SECRET"));
    assert.ok(JSON.stringify(projected).length <= 10000);
  }
  await page
    .locator(".field-error,.Toastify__toast-body")
    .evaluateAll((nodes) => nodes.forEach((n) => n.remove()));
  const fixed = await page.evaluate(observeBrowserPage, { controlsOnly: true });
  assert.equal(fixed.validationErrors, undefined);
  assert.deepEqual(fixed.notices, []);
});

test("validation is bounded, deduplicated, and overflow is disclosed", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(
    `<body>${Array.from({ length: 30 }, (_, i) => `<div id="field-${i}"><label for="input-${i}">Field ${i}</label><input id="input-${i}" aria-invalid="true"><div class="field-error">${"Error ".repeat(1000)}</div></div>`).join("")}</body>`,
  );
  const r = await page.evaluate(observeBrowserPage, { controlsOnly: true });
  assert.equal(r.validationErrorCount, 30);
  assert.equal(r.validationErrors.length, 24);
  assert.equal(r.validationErrorsTruncated, true);
  assert.ok(r.validationErrors.every((e) => e.message.length <= 400));
  const v = JSON.parse(
    browserContextView(
      { _toolName: "browser_read", _contextId: 2, content: JSON.stringify(r) },
      6000,
    ).content,
  );
  assert.equal(v.validationErrorCount, 30);
  assert.equal(v.validationErrorsTruncated, true);
  assert.ok(v.validationErrors.length > 0);
  assert.ok(JSON.stringify(v).length <= 6000);
});

test("validation receipts remain available after newer page observations and execution compaction", () => {
  const invalid = {
    fieldId: "field-en__cover",
    message: "Cover is required",
    selector: "#field-en__cover",
  };
  const protocol = [];
  for (let i = 0; i < 16; i++) {
    const result = {
      pageId: "page",
      url: "https://site.test/edit/1",
      inputCount: 1,
      inputs: [{ selector: "#title", value: "Valid title" }],
      notices: [],
      text: "LONG ".repeat(1000),
      status: "completed",
      completedActions: 1,
      ...(i === 0
        ? {
            validationErrors: [invalid],
            validationErrorCount: 1,
            writeObservation: {
              state: "http_error",
              requests: [{ status: 400 }],
            },
          }
        : {}),
    };
    protocol.push(
      {
        role: "assistant",
        tool_calls: [
          {
            id: "call" + i,
            type: "function",
            function: {
              name: "browser_action",
              arguments: JSON.stringify({
                pageId: "page",
                actions: [{ kind: "click", target: "#tab" }],
              }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call" + i,
        _toolName: "browser_action",
        _contextId: i + 1,
        content: JSON.stringify(result),
      },
    );
  }
  const old = protocol[1],
    receipt = JSON.parse(currentBrowserViews(protocol).get(old).content);
  assert.deepEqual(receipt.validationErrors, [invalid]);
  const compact = executionReceipts(protocol);
  assert.ok(JSON.stringify(compact).includes("Cover is required"));
  assert.ok(JSON.stringify(compact).includes("http_error"));
  assert.ok(JSON.stringify(protocol).includes("LONG LONG LONG"));
});
