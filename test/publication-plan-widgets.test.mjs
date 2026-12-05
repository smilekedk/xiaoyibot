import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chromium } from "playwright";
import { controlFixture } from "./control-fixture.mjs";
import {
  waitForBrowserContent,
  observeBrowserPage,
} from "../server/browser-observation.mjs";
import { initialAssignmentGuidance } from "../server/model-tool-scope.mjs";

async function fixture(t, markup) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html;charset=utf-8" });
    res.end(markup);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const origin = "http://127.0.0.1:" + server.address().port;
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const task = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: origin,
    goal: "自主派活选题并发布一篇文章，英文单语，独立审核最终稿，不拉群。",
  });
  const page = await f.exec(task, "browser_open", { url: origin + "/editor" });
  return { ...f, task, page };
}
const base =
  '<form><label>Title<input name="title" required></label><div role="textbox" contenteditable="true" id="body"></div><label>Summary<textarea name="summary" required></textarea></label>';
const fields = [
  { key: "title", selector: "[name=title]" },
  { key: "body", selector: "#body" },
  { key: "summary", selector: "[name=summary]" },
];

for (const kind of ["identified", "data-named"])
  test(`a ${kind} CMS compound field is accepted without fabricating a text input or waiting for an upload`, async (t) => {
    const attr = (key) =>
      kind === "identified" ? `id="field-${key}"` : `data-field-name="${key}"`;
    const sel = (key) =>
      kind === "identified" ? `#field-${key}` : `[data-field-name="${key}"]`;
    const f = await fixture(
      t,
      base +
        `<section ${attr("category")}><label>Category</label><div role="combobox"><input required></div></section><section ${attr("sources")}><label>Sources</label><button type="button">Add source</button></section><section ${attr("cover")} data-field-type="media"><label>Cover image</label><button type="button">Select image</button></section><input type="checkbox" id="reviewed"></form>`,
    );
    const recorded = await f.exec(f.task, "browser_record_publication_plan", {
      pageId: f.page.pageId,
      languages: ["en"],
      fields: [
        ...fields,
        { key: "category", scope: "article", selector: sel("category") },
        { key: "sources", selector: sel("sources") },
        { key: "cover", selector: sel("cover") },
        { key: "reviewed", selector: "#reviewed" },
      ],
    });
    assert.equal(recorded.saved, true, JSON.stringify(recorded));
    assert.equal(
      recorded.plan.fields.find((f) => f.key === "sources").observed.widget,
      true,
    );
    assert.equal(
      recorded.plan.fields.find((f) => f.key === "reviewed").deliveryStage,
      "publication",
    );
    assert.equal(
      f.runtime.editorial.phase(f.store.get("tasks", f.task.id)),
      "assign",
    );
    const a = await f.exec(f.task, "spawn_agent", {
      name: "Writer",
      role: "文章写作",
      task: "只写 en.json 英文文章。",
      deliveryContract: {
        work: { kind: "writing", targetLanguage: "en" },
        outputs: [{ path: "en.json", language: "en", bodyPointer: "/en/body" }],
        languages: ["en"],
      },
    });
    const child = f.store.get("tasks", a.taskId);
    assert.ok(child, JSON.stringify(a));
    const file = await f.exec(child, "file_write", {
      path: "en.json",
      expectedHash: "",
      content: JSON.stringify({
        category: "Culture",
        en: {
          title: "Title",
          summary: "Summary",
          body: "Article text.",
          sources: [{ url: "https://example.test/source" }],
        },
      }),
      manuscript: { language: "en", bodyPointer: "/en/body" },
    });
    assert.ok(file.sha256, JSON.stringify(file));
    const artifact = f.runtime.artifactInfo(f.store.get("artifacts", file.id));
    assert.deepEqual(
      await f.runtime.publicationPlans.fieldGaps(child, [artifact]),
      [],
      "author can hand off without inventing an image ID or checking its own publication review box",
    );
    const oldPlan = f.store.get("tasks", f.task.id).publicationPlan;
    f.store.patch("tasks", f.task.id, {
      publicationPlan: {
        ...oldPlan,
        revision: "prior-format",
        fields: oldPlan.fields.map((field) =>
          field.deliveryStage === "manuscript"
            ? Object.fromEntries(
                Object.entries(field).filter(
                  ([key]) => key !== "deliveryStage",
                ),
              )
            : field,
        ),
      },
    });
    const refreshed = await f.exec(f.task, "browser_record_publication_plan", {
      pageId: f.page.pageId,
      languages: ["en"],
      fields: oldPlan.fields.map(({ observed, ...field }) => field),
    });
    assert.equal(refreshed.saved, true, JSON.stringify(refreshed));
    await f.restart();
    assert.equal(
      f.store
        .get("tasks", f.task.id)
        .publicationPlan.fields.find((f) => f.key === "cover").deliveryStage,
      "media",
    );
  });

test("field validation reports every actual invalid target at once and never serializes private container labels", async (t) => {
  const f = await fixture(
    t,
    base +
      '<div id="ordinary"><button>Not a field</button></div><section id="field-secret"><label>DO_NOT_EXPOSE_SECRET_LABEL</label><input type="password" value="DO_NOT_EXPOSE_SECRET_VALUE"></section></form>',
  );
  const result = await f.exec(f.task, "browser_record_publication_plan", {
    pageId: f.page.pageId,
    languages: ["en"],
    fields: [
      ...fields,
      { key: "missing", selector: "#missing" },
      { key: "ordinary", selector: "#ordinary" },
      { key: "secret", selector: "#field-secret" },
    ],
  });
  assert.equal(result.saved, false);
  assert.equal(result.fieldErrors.length, 3);
  assert.match(result.error, /missing.*ordinary.*secret/s);
  assert.doesNotMatch(JSON.stringify(result), /DO_NOT_EXPOSE/);
  assert.equal(f.store.get("tasks", f.task.id).publicationPlan, undefined);
  const badBody = await f.exec(f.task, "browser_record_publication_plan", {
    pageId: f.page.pageId,
    languages: ["en"],
    fields: fields.map((f) =>
      f.key === "body" ? { ...f, deliveryStage: "publication" } : f,
    ),
  });
  assert.match(badBody.error, /body.*稿件交付/);
});

test("an explicitly observed text field may mount after a language switch without being misreported absent", async (t) => {
  const f = await fixture(
    t,
    base.replace(
      '<div role="textbox" contenteditable="true" id="body"></div>',
      "",
    ) +
      '<script>setTimeout(()=>{const n=document.createElement("div");n.id="body";n.contentEditable="true";document.querySelector("form").append(n)},1800)</script></form>',
  );
  const result = await f.exec(f.task, "browser_record_publication_plan", {
    pageId: f.page.pageId,
    languages: ["en"],
    fields,
  });
  assert.equal(result.saved, true, JSON.stringify(result));
});

test("XHTML without an HTML body and an XML document retain readable content without a hydration exception", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/xml.css") {
      res.writeHead(200, { "content-type": "text/css" });
      return res.end("urlset,url,loc{display:block}");
    }
    if (req.url === "/sitemap.xml") {
      res.writeHead(200, { "content-type": "application/xml" });
      return res.end(
        '<?xml version="1.0"?><?xml-stylesheet type="text/css" href="/xml.css"?><urlset><url><loc>https://example.test/xml-story</loc><private data-xiaoyi-private="true">XML_PRIVATE_SENTINEL</private></url></urlset>',
      );
    }
    res.writeHead(200, { "content-type": "application/xhtml+xml" });
    res.end(
      '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Bodyless document</title></head><div>https://example.test/story<span data-xiaoyi-private="true">XML_PRIVATE_SENTINEL</span></div></html>',
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:" + server.address().port, {
    waitUntil: "domcontentloaded",
  });
  assert.equal(await page.evaluate(() => document.body), null);
  assert.equal(await waitForBrowserContent(page), true);
  const observed = await page.evaluate(observeBrowserPage, {});
  assert.match(observed.text, /https:\/\/example.test\/story/);
  assert.doesNotMatch(JSON.stringify(observed), /XML_PRIVATE_SENTINEL/);
  await page.goto(
    "http://127.0.0.1:" + server.address().port + "/sitemap.xml",
    { waitUntil: "domcontentloaded" },
  );
  assert.equal(await page.evaluate(() => document.body), null);
  assert.equal(await waitForBrowserContent(page), true);
  const xml = await page.evaluate(observeBrowserPage, {});
  assert.match(xml.text, /https:\/\/example.test\/xml-story/);
  assert.doesNotMatch(JSON.stringify(xml), /XML_PRIVATE_SENTINEL/);
});

test("the preflight catalog describes the real state transition and only actually permitted later tools", () => {
  const guide = initialAssignmentGuidance({
    phase: "plan_site",
    deferred: ["delegate_task", "file_read"],
  });
  assert.match(guide, /browser_record_publication_plan/);
  assert.match(guide, /saved=true/);
  assert.match(guide, /"availableLater":\["file_read"\]/);
  assert.match(guide, /work.kind=research/);
  assert.doesNotMatch(guide, /"request_content_review"|"spawn_image_agent"/);
});
