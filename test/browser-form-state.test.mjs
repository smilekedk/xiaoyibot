import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import {
  observeBrowserPage,
  browserContextView,
} from "../server/browser-observation.mjs";

const project = (data, limit) =>
  JSON.parse(
    browserContextView(
      {
        _toolName: "browser_read",
        _contextId: 7,
        content: JSON.stringify(data),
      },
      limit,
    ).content,
  );

test("short form observations retain non-input widget state and confirmation state on crowded editors", () => {
  const data = {
    url: "https://editor.example/article/8",
    inputCount: 32,
    inputs: Array.from({ length: 32 }, (_, i) => ({
      selector: `#field-${i}`,
      name: `field-${i}`,
      visible: true,
      label: `Field ${i}`,
      description: "Long help message ".repeat(20),
      fieldNames: [`field-${i}`, `metadata-${i}`],
      value: "text ".repeat(100),
      ...(i === 2 ? { contentEditable: true } : {}),
      ...(i === 30 ? {
        role: "combobox", value: "", fieldContext: "Editorial progress Confirmed",
      } : {}),
      ...(i === 31 ? { type: "checkbox", checked: true, value: "on" } : {}),
    })),
    controls: Array.from({ length: 16 }, (_, i) => ({
      selector: `#tab-${i}`,
      text: `Section ${i}`,
      tag: "BUTTON",
      visible: true,
      tabControl: true,
    })),
    widgets: [
      ...Array.from({ length: 9 }, (_, i) => ({
        fieldId: `references-${i}`,
        selector: `#references-${i}`,
        label: "References",
        visible: true,
        inputCount: 6,
        visibleInputCount: 2,
        rowCount: 3,
        summary: "Reference text ".repeat(30),
        rows: Array.from({ length: 3 }, (_, n) => ({
          fieldId: `ref-${i}-${n}`,
          inputCount: 2,
          visibleInputCount: n === 1 ? 2 : 0,
        })),
      })),
      {
        fieldId: "heroArtwork",
        selector: "#heroArtwork",
        label: "Cover artwork",
        visible: true,
        inputCount: 0,
        visibleInputCount: 0,
        summary: "Cover artwork ready-image.jpg — 800×600",
      },
    ],
  };
  const original = JSON.stringify(data);
  for (const limit of [6000, 10000]) {
    const view = project(data, limit);
    assert.ok(JSON.stringify(view).length <= limit);
    assert.match(
      view.widgetIndex.find((w) => w.field === "heroArtwork").summary,
      /ready-image\.jpg/,
    );
    assert.equal(
      view.fields.find((f) => f.selector === "#field-31")?.checked,
      true,
    );
    assert.ok(view.fields.some((f) => f.contentEditable));
    const selected = view.fields.find((f) => f.selector === "#field-30");
    assert.match(selected?.selectionText || selected?.fieldContext || "", /Confirmed/);
    assert.equal(view.widgetIndex[0].visibleInputCount, 2);
  }
  assert.equal(JSON.stringify(data), original);
});

test("targeted widget queries resolve unambiguous observed path aliases and report visible row inputs", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<form>
    <div id="field-fr__hero"><label>Artwork</label><a href="https://files.example/new-art.jpg">new-art.jpg</a></div>
    <div class="array-field" data-field-name="citations"><label>Citations</label><div class="array-field__draggable-rows">
      <div id="citations-0"><div class="array-field__row"><button type="button">Toggle</button><div hidden><input name="citations.0.url" value="original"></div></div></div>
      <div id="citations-1"><div class="array-field__row"><button type="button">Toggle</button><div><input name="citations.1.url" value="current"></div></div></div>
    </div></div>
    <div data-xiaoyi-private id="field-private__hero">PRIVATE_ARTWORK</div>
    <div id="field-secret__hero"><input type="password" value="SECRET"></div>
  </form>`);
  const observed = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    controlsOnly: true,
    fields: ["fr.hero", "citations", "private.hero", "secret.hero"],
  });
  assert.deepEqual(observed.missingFields, ["private.hero", "secret.hero"]);
  assert.deepEqual(observed.resolvedFields, [
    { requested: "fr.hero", field: "field-fr__hero" },
  ]);
  const hero = observed.widgets.find((w) => w.fieldId === "field-fr__hero");
  assert.match(hero.summary, /new-art\.jpg/);
  const list = observed.widgets.find((w) => w.fieldNames.includes("citations"));
  assert.equal(list.visibleInputCount, 1);
  assert.deepEqual(
    list.rows.map((r) => r.visibleInputCount),
    [0, 1],
  );
  const view = project(observed, 6000);
  assert.equal(view.resolvedFields[0].requested, "fr.hero");
  assert.doesNotMatch(JSON.stringify(observed), /PRIVATE_ARTWORK|SECRET/);
  // A genuine exact field takes precedence over a superficially similar path.
  await page.setContent(
    `<form><div id="field-fr__hero"><label>Alias candidate</label></div><input name="fr.hero" value="Exact value"></form>`,
  );
  const exact = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    fields: ["fr.hero"],
  });
  assert.equal(exact.inputs.length, 1);
  assert.equal(exact.inputs[0].value, "Exact value");
  assert.ok(!exact.widgets?.some((w) => w.fieldId === "field-fr__hero"));
  assert.ok(!exact.resolvedFields?.length);
  // Conflicting observed alias containers are not merged or guessed.
  await page.setContent(
    `<form><div id="field-fr__hero"><label>A</label></div><div id="field-fr.hero"><label>B</label></div></form>`,
  );
  const collision = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    fields: ["fr.hero"],
  });
  assert.equal(collision.widgets.length, 1);
  assert.equal(collision.widgets[0].fieldId, "field-fr.hero");
});
