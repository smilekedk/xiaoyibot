import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import {
  observeBrowserPage,
  browserContextView,
} from "../server/browser-observation.mjs";

async function fixture(t) {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  return browser.newPage({ viewport: { width: 1100, height: 800 } });
}
test("an observed icon-only row menu can remove exactly an empty row without guessing controls or replaying adds", async (t) => {
  const page = await fixture(t);
  await page.setContent(
    `<div id="field-sources" class="array-field"><label class="field-label">Sources</label><div class="array-field__draggable-rows">${Array.from({ length: 12 }, (_, i) => `<div id="sources-row-${i}"><div class="array-field__row"><span class="row-label">Source ${i + 1}</span><button><span>Expand</span></button><button class="row-menu"><svg class="icon icon--more"></svg></button><input id="citation-${i}" value="${i < 8 ? "Reviewed " + i : ""}"></div></div>`).join("")}</div><button id="add">Add source</button></div>`,
  );
  await page.evaluate(() => {
    for (const button of document.querySelectorAll(".row-menu"))
      button.onclick = () => {
        const row = button.closest(".array-field__row").parentElement;
        const menu = document.createElement("div");
        menu.className = "popup__content";
        menu.style =
          "position:fixed;left:200px;top:200px;width:200px;height:100px;background:white;z-index:100";
        menu.innerHTML =
          '<button><svg class="icon icon--x"></svg>移除</button>';
        menu.querySelector("button").onclick = () => {
          row.remove();
          menu.remove();
        };
        document.body.append(menu);
      };
  });
  const group = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    controlsOnly: true,
    fields: ["sources"],
  });
  assert.equal(group.widgets.length, 1);
  assert.equal(group.widgets[0].rowCount, 12);
  assert.equal(group.widgets[0].rows[8].fieldId, "sources-row-8");
  const row = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    controlsOnly: true,
    fields: ["sources-row-8"],
  });
  assert.equal(row.widgets.length, 1);
  assert.equal(row.inputs.length, 1);
  assert.equal(row.inputs[0].id, "citation-8");
  const button = row.controls.find(
    (c) => c.unlabeled && c.iconNames?.includes("more"),
  );
  assert.ok(button, "Unlabelled menu control must be observable");
  await page.locator(button.selector).click();
  const menu = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    controlsOnly: true,
    fields: ["sources-row-8"],
  });
  assert.ok(menu.activeOverlay);
  assert.deepEqual(menu.deferredFields, ["sources-row-8"]);
  assert.equal(menu.controls.length, 1);
  assert.equal(menu.controls[0].text, "移除");
  const projected = JSON.parse(
    browserContextView(
      { _toolName: "browser_read", content: JSON.stringify(menu) },
      4000,
    ).content,
  );
  assert.equal(projected.controls[0].text, "移除");
  await page.locator(projected.controls[0].selector).click();
  const after = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    controlsOnly: true,
    fields: ["sources"],
  });
  assert.equal(after.widgets[0].rowCount, 11);
  assert.equal(await page.locator("#sources-row-8").count(), 0);
  assert.deepEqual(
    await page
      .locator("input")
      .evaluateAll((ns) => ns.slice(0, 8).map((n) => n.value)),
    Array.from({ length: 8 }, (_, i) => "Reviewed " + i),
  );
});

test("closed and private portal menus do not advertise their controls", async (t) => {
  const page = await fixture(t);
  await page.setContent(
    '<button id="main">Main</button><div class="popup__content" hidden><button>Hidden action</button></div><div class="popup__content" data-xiaoyi-private style="position:fixed;left:100px;top:100px;width:300px;height:150px;background:white;z-index:99"><button><svg class="icon icon--SECRET"></svg>PRIVATE_SECRET</button></div>',
  );
  const r = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    controlsOnly: true,
  });
  assert.equal(r.activeOverlay.label, "安全输入区域");
  assert.equal(r.controls.length, 0);
  assert.ok(!JSON.stringify(r).includes("SECRET"));
});
