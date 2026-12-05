import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { mountBrowserField } from "../server/browser-lazy-fields.mjs";

test("viewport-lazy fields mount by scrolling their actual container without clicks, input events or changes to values", async (t) => {
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  await page.setContent(
    `<button onclick="window.clicks++">Publish</button><div style="height:1800px"></div><section id="field-ja__seo"><h3>SEO</h3><div id="children"></div></section><div style="height:800px"></div><script>window.clicks=0;window.changes=0;const io=new IntersectionObserver(entries=>{if(entries.some(e=>e.isIntersecting)){document.querySelector('#children').innerHTML='<input id="field-ja__seo__title" value="Reviewed title" onchange="window.changes++">';io.disconnect()}});io.observe(document.querySelector('#field-ja__seo'));</script>`,
  );
  assert.equal(await page.locator("#field-ja__seo__title").count(), 0);
  assert.equal(await mountBrowserField(page, "#field-ja__seo__title"), true);
  assert.equal(
    await page.locator("#field-ja__seo__title").inputValue(),
    "Reviewed title",
  );
  assert.deepEqual(
    await page.evaluate(() => [window.clicks, window.changes]),
    [0, 0],
  );
  assert.equal(
    await mountBrowserField(page, "#field-ja__seo__title"),
    false,
    "already mounted controls need no recovery",
  );
});

test("lazy mounting does not open hidden/private sections, infer a sibling ID, or override cancellation", async (t) => {
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(
    '<section id="field-other__seo" hidden>Hidden</section><section id="field-private" data-xiaoyi-private>Private</section><section id="field-pass"><input type="password"></section><section id="field-inert" inert>Inert</section><section id="field-ja">Unrelated</section>',
  );
  for (const target of [
    "#field-other__seo__title",
    "#field-private__title",
    "#field-pass__title",
    "#field-inert__title",
    "#field-japan__title",
    "input[name=secret]",
  ])
    assert.equal(await mountBrowserField(page, target), false, target);
  assert.equal(await page.evaluate(() => scrollY), 0);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(mountBrowserField(page, "#field-ja__title", ac.signal), {
    name: "AbortError",
  });
});
