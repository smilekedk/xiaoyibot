import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import {
  observeBrowserPage,
  browserContextView,
  waitForBrowserContent,
} from "../server/browser-observation.mjs";
import { controlFixture } from "./control-fixture.mjs";

const compact = (data, limit = 6000) =>
  JSON.parse(
    browserContextView(
      {
        _toolName: "browser_read",
        _contextId: 1,
        content: JSON.stringify(data),
      },
      limit,
    ).content,
  );
async function browserPage(t) {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  return browser.newPage();
}

test("observed selectors survive changing validation counters in three unrelated tab/button layouts", async (t) => {
  const page = await browserPage(t);
  for (const layout of [
    { container: 'role="tablist"', button: 'role="tab"', counter: "span" },
    {
      container: 'class="tabs-container"',
      button: 'class="tabs-field__tab-button"',
      counter: "small",
    },
    { container: "", button: "", counter: "output" },
  ]) {
    await page.setContent(`<form><div ${layout.container}>
      <button type="button" ${layout.button}><span>Edition alpha</span><${layout.counter}>3</${layout.counter}></button>
      <button type="button" ${layout.button}><span>Edition beta</span><${layout.counter}>2</${layout.counter}></button>
      </div><textarea name="draft"></textarea></form><script>
      document.querySelectorAll('button').forEach((button,index)=>button.addEventListener('click',()=>document.querySelector('textarea').value='edition-'+index));
      </script>`);
    const observed = await page.evaluate(observeBrowserPage, {
      includeElements: true,
      controlsOnly: true,
    });
    const target = observed.controls.find((c) =>
      c.text.startsWith("Edition beta"),
    );
    assert.ok(target?.selector);
    await page
      .locator(`button:nth-of-type(2) > ${layout.counter}:last-child`)
      .evaluate((n) => (n.textContent = "0"));
    assert.equal(
      await page.locator(target.selector).count(),
      1,
      "counter changes must not invalidate the observed target",
    );
    await page.locator(target.selector).click({ timeout: 1000 });
    assert.equal(await page.locator("textarea").inputValue(), "edition-1");
  }
});

test("bounded page observations preserve a discoverable inventory of late upload fields and exact control owners", async (t) => {
  const page = await browserPage(t);
  await page.setContent(`<form>
    <input name="heading"><div contenteditable="true">Original body</div>
    ${Array.from({ length: 9 }, (_, i) => `<div data-field-name="reference-${i}"><label>References ${i}</label><button type="button">Add ${i}</button><p>${"Reference metadata ".repeat(80)}</p></div>`).join("")}
    <div data-field-name="heroAsset"><label>Cover artwork</label><button type="button">Choose asset</button></div>
    <div data-field-name="socialAsset"><label>Share artwork</label><button type="button">Choose asset</button></div>
    <div data-xiaoyi-private data-field-name="PRIVATE_FIELD"><label>PRIVATE_LABEL</label><button>PRIVATE_ACTION</button></div>
    <input type="password" value="PASSWORD_SECRET"></form>`);
  const data = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    controlsOnly: true,
  });
  const original = JSON.stringify(data);
  for (const limit of [6000, 10000]) {
    const view = compact(data, limit);
    assert.ok(JSON.stringify(view).length <= limit);
    assert.ok(
      view.fields.some((f) => f.contentEditable),
      "body must stay discoverable",
    );
    assert.ok(
      view.widgetIndex.some(
        (w) => w.field === "heroAsset" && w.label === "Cover artwork",
      ),
    );
    assert.ok(
      view.widgetIndex.some(
        (w) => w.field === "socialAsset" && w.label === "Share artwork",
      ),
    );
    assert.doesNotMatch(JSON.stringify(view), /PRIVATE_|PASSWORD_SECRET/);
  }
  assert.equal(JSON.stringify(data), original);
  const targeted = compact(
    await page.evaluate(observeBrowserPage, {
      includeElements: true,
      controlsOnly: true,
      fields: ["heroAsset"],
    }),
  );
  const control = targeted.controls.find((c) => c.text === "Choose asset");
  assert.deepEqual(control.fieldNames, ["heroAsset"]);
  assert.equal(control.label, "Cover artwork");
  assert.equal(await page.locator(control.selector).count(), 1);
  await page
    .locator(control.selector)
    .evaluate((n) => (n.onclick = () => (n.dataset.chosen = "yes")));
  await page.locator(control.selector).click();
  assert.equal(
    await page
      .locator('[data-field-name="heroAsset"] button')
      .getAttribute("data-chosen"),
    "yes",
  );
  assert.equal(
    await page
      .locator('[data-field-name="socialAsset"] button')
      .getAttribute("data-chosen"),
    null,
  );
});

test("dialog adaptation exposes only active form fields and never carries background or private widget names", async (t) => {
  const page = await browserPage(t);
  await page.setContent(`<form><div data-field-name="backgroundCover"><label>BACKGROUND_COVER</label><button>Choose</button></div></form>
    <dialog><div data-field-name="assetKind"><label>Image kind</label><button type="button">Illustration</button></div>
      <div data-xiaoyi-private data-field-name="PRIVATE_KEY"><button>PRIVATE_CHOICE</button></div></dialog>
    <script>document.querySelector('dialog').showModal()</script>`);
  const view = compact(
    await page.evaluate(observeBrowserPage, {
      includeElements: true,
      controlsOnly: true,
    }),
  );
  assert.ok(view.widgetIndex.some((w) => w.field === "assetKind"));
  assert.doesNotMatch(
    JSON.stringify(view),
    /BACKGROUND_COVER|backgroundCover|PRIVATE_/,
  );
});

test("long navigation selectors and field metadata cannot evict a later rich editor from the short observation", () => {
  const data = {
    url: "https://another-editor.test/new",
    inputs: Array.from({ length: 21 }, (_, i) => ({
      selector:
        i === 6
          ? "form > " + "div > ".repeat(36) + "[contenteditable=true]"
          : "#field-" + i,
      visible: true,
      contentEditable: i === 6,
      fieldNames: ["field-" + i, "metadata-" + i],
      label: "Observed form label " + i,
      value: "x".repeat(90),
    })),
    controls: Array.from({ length: 12 }, (_, i) => ({
      selector:
        "form > " + "div > ".repeat(36) + "button:nth-of-type(" + (i + 1) + ")",
      tag: "BUTTON",
      visible: true,
      tabControl: i < 7,
      formControl: true,
      text: "Action " + i,
      fieldNames: ["field-" + i, "metadata-" + i],
      label: "Observed control label " + i,
    })),
    widgets: Array.from({ length: 8 }, (_, i) => ({
      fieldId: "field-widget-" + i,
      label: "Observed widget " + i,
      visible: true,
      inputCount: 0,
      summary: "Widget description ".repeat(30),
      controls: [],
    })),
  };
  for (const limit of [6000, 10000]) {
    const view = compact(data, limit);
    assert.ok(JSON.stringify(view).length <= limit);
    assert.ok(
      view.fields.some((f) => f.contentEditable),
      "rich editor must survive the same budget as the field directory",
    );
    assert.equal(view.widgetIndex.length, 8);
    const native = compact(
      {
        ...data,
        inputs: data.inputs.map((field, i) =>
          i === 6
            ? {
                ...field,
                contentEditable: false,
                tag: "TEXTAREA",
                selector: field.selector.replace(
                  "[contenteditable=true]",
                  "textarea",
                ),
              }
            : field,
        ),
      },
      limit,
    );
    assert.ok(
      native.fields.some((f) => f.multiline),
      "native textarea editors need the same protection",
    );
  }
});

test("deep unrelated editor layouts use short DOM-verified unique selectors without injecting page attributes", async (t) => {
  const page = await browserPage(t);
  const tabs = Array.from(
    { length: 7 },
    (_, i) =>
      `<button type="button" role="tab">Edition ${i}<small>3</small></button>`,
  ).join("");
  await page.setContent(
    `<header>${tabs}</header><form>${"<div>".repeat(28)}<section role="tablist">${tabs}</section><article><div contenteditable="true">Body</div></article>${"</div>".repeat(28)}</form>`,
  );
  const original = await page.content();
  const observed = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    controlsOnly: true,
  });
  const target = observed.controls.filter(
    (c) => c.text === "Edition 53" && c.formControl,
  )[0];
  const editor = observed.inputs.find((i) => i.contentEditable);
  for (const control of [target, editor]) {
    assert.ok(control?.selector);
    assert.equal(await page.locator(control.selector).count(), 1);
    assert.ok(
      control.selector.length < 90,
      `unnecessary page ancestry: ${control.selector}`,
    );
  }
  assert.equal(
    await page
      .locator(target.selector)
      .evaluate((n) => n.closest("form") !== null),
    true,
  );
  await page
    .locator(target.selector)
    .locator("small")
    .evaluate((n) => (n.textContent = "0"));
  assert.equal(await page.locator(target.selector).count(), 1);
  await page.locator(editor.selector).fill("Verified content");
  assert.equal(
    await page.locator("article [contenteditable]").innerText(),
    "Verified content",
  );
  await page.setContent(original);
  await page.evaluate(observeBrowserPage, {
    includeElements: true,
    controlsOnly: true,
  });
  assert.equal(
    await page.content(),
    original,
    "observation must not inject selectors into the page",
  );
});

test("complete server-rendered text waits for editable controls to hydrate before reporting readiness", async (t) => {
  const page = await browserPage(t);
  await page.setContent(
    `<p>${"Editor instructions ".repeat(30)}</p><form><input name="heading" disabled><textarea name="body" disabled></textarea><button disabled>Save</button></form><script>setTimeout(()=>document.querySelectorAll('[disabled]').forEach(n=>n.disabled=false),350)</script>`,
  );
  assert.equal(await waitForBrowserContent(page), true);
  assert.equal(await page.locator("input").isEnabled(), true);
  assert.equal(await page.locator("textarea").isEnabled(), true);
});

test("readiness never enables a genuinely disabled editor, and readonly or private fields do not block a read", async (t) => {
  const page = await browserPage(t);
  await page.setContent(
    '<form><p>Editor</p><input name="heading" disabled><textarea disabled></textarea></form>',
  );
  const original = await page.content();
  assert.equal(await waitForBrowserContent(page), false);
  assert.equal(await page.content(), original);
  await page.setContent(
    '<p>Published record</p><input readonly value="Read only"><input type="hidden" disabled><div data-xiaoyi-private><input disabled></div>',
  );
  assert.equal(await waitForBrowserContent(page), true);
});

test("coordinator context declares current browser ownership after restart without exposing another task's tab", (t) => {
  const f = controlFixture(t),
    root = f.root(),
    other = f.root();
  f.runtime.browserTabs = () => [
    {
      id: "foreign-tab",
      botId: f.bot.id,
      taskId: other.id,
      url: "https://foreign.example/private",
    },
  ];
  const empty = f.runtime.executionContext(f.bot, root, false, true);
  assert.match(empty, /tabs 为空/);
  assert.doesNotMatch(empty, /foreign-tab|foreign\.example/);
  f.runtime.browserTabs = () => [
    {
      id: "current-tab",
      botId: f.bot.id,
      taskId: root.id,
      url: "https://current.example/edit",
    },
  ];
  const active = f.runtime.executionContext(f.bot, root, false, true);
  assert.match(active, /current-tab/);
  assert.match(active, /只使用 tabs 中/);
});
