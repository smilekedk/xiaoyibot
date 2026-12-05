import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import {
  observeBrowserPage,
  browserContextView,
  waitForBrowserContent,
} from "../server/browser-observation.mjs";

async function fixture(t) {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  return browser.newPage({ viewport: { width: 1100, height: 800 } });
}

test("nested label button selectors can actually be clicked and ambiguous substrings keep unique structural paths", async (t) => {
  const page = await fixture(t);
  await page.setContent(
    '<body><div id="upload"><button><span><span>选择图片</span></span></button><button><span>选择图片并打开</span></button><button><span>添加 Source</span></button></div><output id="picked"></output><script>document.querySelectorAll("button").forEach(b=>b.onclick=()=>document.querySelector("output").textContent=b.textContent)</script></body>',
  );
  const r = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    controlsOnly: true,
  });
  for (const text of ["选择图片", "选择图片并打开", "添加 Source"]) {
    const c = r.controls.find((c) => c.text === text);
    assert.ok(c);
    assert.equal(await page.locator(c.selector).count(), 1);
    await page.locator(c.selector).click({ timeout: 1200 });
    assert.equal(await page.locator("#picked").innerText(), text);
  }
});

test("a loading native media dialog supersedes a long background form and restores it after one real selection", async (t) => {
  const page = await fixture(t);
  await page.setContent(
    `<body>${"<button>Background action</button>".repeat(140)}<div id="field-en__cover"><button id="open">Open media</button></div><div contenteditable="true">${"LONG ARTICLE ".repeat(10000)}</div><dialog id="picker" aria-label="图片资料库" style="width:700px;height:500px">加载中</dialog><output id="selected"></output></body>`,
  );
  await page.evaluate(() => {
    document.querySelector("#open").onclick = () => {
      const dialog = document.querySelector("dialog");
      dialog.showModal();
      setTimeout(() => {
        dialog.innerHTML =
          '<h2>图片资料库</h2><input id="search-filter-input" placeholder="Search"><button><span>exact-file.jpg</span></button><div data-xiaoyi-private>PRIVATE_SECRET<input value="PRIVATE_SECRET"></div>';
        dialog.querySelector("button").onclick = () => {
          document.querySelector("#selected").textContent = "exact-file.jpg";
          dialog.close();
        };
      }, 300);
    };
  });
  await page.locator("#open").click();
  assert.equal(await waitForBrowserContent(page), true);
  const r = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    controlsOnly: true,
    fields: ["en__cover"],
  });
  assert.equal(r.activeOverlay.selector, "#picker");
  assert.equal(r.fieldScope, "active_overlay");
  assert.deepEqual(r.deferredFields, ["en__cover"]);
  assert.deepEqual(r.missingFields, []);
  assert.equal(r.inputs.length, 1);
  assert.equal(r.inputs[0].id, "search-filter-input");
  assert.ok(r.controls.some((c) => c.text === "exact-file.jpg"));
  assert.ok(!r.controls.some((c) => c.selector === "#open"));
  const view = JSON.parse(
    browserContextView(
      { _toolName: "browser_read", _contextId: 1, content: JSON.stringify(r) },
      6000,
    ).content,
  );
  assert.equal(view.activeOverlay.selector, "#picker");
  assert.ok(!JSON.stringify(view).includes("PRIVATE_SECRET"));
  assert.ok(!JSON.stringify(view).includes("LONG ARTICLE"));
  await page
    .locator(r.controls.find((c) => c.text === "exact-file.jpg").selector)
    .click({ timeout: 1500 });
  assert.equal(await page.locator("#selected").innerText(), "exact-file.jpg");
  const restored = await page.evaluate(observeBrowserPage, {
    includeElements: true,
    fields: ["en__cover"],
    controlsOnly: true,
  });
  assert.equal(restored.activeOverlay, undefined);
  assert.ok(restored.widgets.some((w) => w.fieldId === "field-en__cover"));
});

test("private dialogs expose neither their contents nor blocked background buttons", async (t) => {
  const page = await fixture(t);
  await page.setContent(
    '<body><button id="background">Background</button><dialog data-xiaoyi-private id="private" aria-label="PRIVATE_SECRET"><button>PRIVATE_SECRET</button><input type="password" value="PASSWORD_SECRET"></dialog><script>document.querySelector("dialog").showModal()</script></body>',
  );
  const r = await page.evaluate(observeBrowserPage, { includeElements: true });
  assert.equal(r.activeOverlay.label, "安全输入区域");
  assert.equal(r.inputs.length, 0);
  assert.equal(r.controls.length, 0);
  assert.ok(!JSON.stringify(r).includes("SECRET"));
});
