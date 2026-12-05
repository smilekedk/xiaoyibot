import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chromium } from "playwright";
import { controlFixture } from "./control-fixture.mjs";
import {
  observeBrowserPage,
  browserContextView,
  waitForBrowserContent,
} from "../server/browser-observation.mjs";

const compact = (data) =>
  JSON.parse(
    browserContextView(
      {
        _toolName: "browser_open",
        _contextId: 1,
        content: JSON.stringify(data),
      },
      6000,
    ).content,
  );

test("reopening an exact task-owned editor preserves unsaved fields, an active tab and its drawer without another request", async (t) => {
  let requests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/favicon.ico") {
      res.writeHead(204);
      return res.end();
    }
    requests++;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<form><label>Draft<input name="draft" value="Server draft"></label>
      <button type="button" id="tab" onclick="this.textContent='Second edition';document.querySelector('dialog').showModal()">First edition</button></form>
      <dialog><p>Choose existing artwork</p><button id="close" onclick="this.closest('dialog').close()">Close</button></dialog>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const url = `http://127.0.0.1:${server.address().port}/edit?record=4#edition`;
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const task = f.root();
  const opened = await f.exec(task, "browser_open", { url });
  assert.ok(opened.pageId, JSON.stringify(opened));
  assert.equal(opened.navigation.reused, false);
  await f.exec(task, "browser_action", {
    pageId: opened.pageId,
    actions: [
      {
        kind: "fill",
        target: "input[name=draft]",
        value: "Unsaved reviewed text",
      },
      { kind: "click", target: "#tab", value: "" },
    ],
  });
  const before = requests;
  const reused = await f.exec(task, "browser_open", { url });
  assert.equal(reused.pageId, opened.pageId);
  assert.equal(reused.navigation.reused, true);
  assert.equal(reused.navigation.reloaded, false);
  assert.equal(
    requests,
    before,
    "reopening must not perform another document request",
  );
  assert.ok(reused.activeOverlay);
  assert.match(reused.text, /Choose existing artwork/);
  assert.equal(compact(reused).navigation.reused, true);
  await f.exec(task, "browser_action", {
    pageId: opened.pageId,
    actions: [{ kind: "click", target: "#close", value: "" }],
  });
  const read = await f.exec(task, "browser_read", {
    pageId: opened.pageId,
    fields: ["draft"],
  });
  assert.equal(read.pageId, opened.pageId);
  assert.equal(compact(read).pageId, opened.pageId);
  assert.equal(read.inputs[0].value, "Unsaved reviewed text");
  const fresh = await f.exec(task, "browser_open", { url, mode: "reload" });
  assert.equal(fresh.pageId, opened.pageId);
  assert.equal(fresh.navigation.reloaded, true);
  assert.equal(requests, before + 1);
  assert.equal(
    fresh.inputs.find((i) => i.name === "draft").value,
    "Server draft",
  );
  assert.equal(fresh.activeOverlay, undefined);
  const extra = await f.exec(task, "browser_open", { url, mode: "new" });
  assert.notEqual(extra.pageId, opened.pageId);
  assert.equal(extra.navigation.reused, false);
  const next = await f.exec(task, "browser_open", { url });
  assert.equal(
    next.pageId,
    extra.pageId,
    "the most recently used matching tab wins",
  );
  await f.exec(task, "browser_read", {
    pageId: opened.pageId,
    controlsOnly: true,
  });
  assert.equal(
    (await f.exec(task, "browser_open", { url })).pageId,
    opened.pageId,
  );
  const distinct = await f.exec(task, "browser_open", {
    url: url.replace("record=4", "record=40"),
  });
  assert.notEqual(
    distinct.pageId,
    opened.pageId,
    "record query must not be normalized away",
  );
  const other = f.root();
  const separate = await f.exec(other, "browser_open", { url });
  assert.notEqual(
    separate.pageId,
    opened.pageId,
    "same Bot in another task cannot reuse this form",
  );
  const bot = f.runtime.saveBot({
    name: "Separate owner",
    permissions: { browser: "auto" },
  });
  const otherBot = f.runtime.enqueue({
    botId: bot.id,
    goal: "Observe separate page",
  });
  const separateBot = await f.exec(otherBot, "browser_open", { url });
  assert.notEqual(separateBot.pageId, separate.pageId);
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "deny" } });
  const denied = await f.exec(task, "browser_open", { url });
  assert.ok(denied.error, "reuse must not bypass revoked browser permission");
});

test("an unrelated enabled search does not hide editor hydration, and observation never enables or modifies fields", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  for (const separateSearchForm of [true, false]) {
    await page.setContent(`<nav>${separateSearchForm ? "<form>" : ""}<input type="search" value="Search">${separateSearchForm ? "</form>" : ""}</nav>
      <form><h1>Article editor</h1><input id="title" disabled><textarea disabled></textarea></form>
      <script>setTimeout(()=>document.querySelectorAll('[disabled]').forEach(n=>n.disabled=false),450)</script>`);
    assert.equal(await waitForBrowserContent(page), true);
    assert.equal(await page.locator("#title").isEnabled(), true);
  }
  await page.setContent(
    '<nav><input type="search"></nav><form><input disabled><textarea disabled></textarea><button disabled>Save</button></form>',
  );
  const original = await page.content();
  assert.equal(await waitForBrowserContent(page), false);
  assert.equal(await page.content(), original);
});

test("text-only tables and ARIA rows expose exact per-row controls without mistaking a whole row for a button", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.platform === "win32" ? { channel: "msedge" } : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  for (const aria of [false, true]) {
    const start = aria
      ? '<div role="grid">'
      : "<table><thead><tr><th>Artwork</th><th>Action</th></tr></thead><tbody>";
    const end = aria ? "</div>" : "</tbody></table>";
    const row = (id, label, privateRegion = false) =>
      aria
        ? `<div role="row" data-id="${id}" ${privateRegion ? "data-xiaoyi-private" : ""}><div role="cell">${label}</div><div role="cell"><button onclick="window.chosen='${id}'">Choose</button><button>Remove</button></div></div>`
        : `<tr data-id="${id}" ${privateRegion ? "data-xiaoyi-private" : ""}><td>${label}</td><td><button onclick="window.chosen='${id}'">Choose</button><button>Remove</button></td></tr>`;
    await page.setContent(
      start +
        row("asset-a", "First artwork") +
        row("asset-b", "Second artwork") +
        row("secret", "PRIVATE_ARTWORK", true) +
        end,
    );
    const observed = await page.evaluate(observeBrowserPage, {
      includeElements: true,
      controlsOnly: true,
    });
    const choose = observed.controls.find(
      (c) =>
        c.text === "Choose" && c.rowContext?.text.includes("Second artwork"),
    );
    assert.ok(choose?.selector);
    assert.equal(await page.locator(choose.selector).count(), 1);
    assert.equal(
      await page.locator(choose.selector).evaluate((n) => n.tagName),
      "BUTTON",
    );
    assert.equal(
      await page.locator(choose.rowContext.selector).getAttribute("data-id"),
      "asset-b",
    );
    const view = compact(observed);
    assert.ok(
      view.controls.some(
        (c) =>
          c.text === "Choose" && c.rowContext?.text.includes("Second artwork"),
      ),
    );
    assert.doesNotMatch(JSON.stringify(view), /PRIVATE_ARTWORK|secret/);
    await page.locator(choose.selector).click();
    assert.equal(await page.evaluate(() => window.chosen), "asset-b");
  }
});
