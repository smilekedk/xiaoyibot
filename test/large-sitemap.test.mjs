import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import {
  webReadContextView,
  publicReadOptions,
} from "../server/web-read-view.mjs";
import { inspectResponse } from "../server/web-inspect.mjs";

test("large multilingual sitemap is read once with every real path and a resumable compact index", async (t) => {
  const f = controlFixture(t),
    hits = [];
  let xml;
  const server = http.createServer((req, res) => {
    hits.push({
      url: req.url,
      method: req.method,
      auth: req.headers.authorization,
    });
    res.writeHead(200, { "content-type": "application/xml" });
    res.end(xml);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const languages = ["en", "zh-cn", "ja", "de", "fr", "es", "pt"];
  const locations = Array.from({ length: 400 }, (_, i) =>
    languages.map((lang) => `${origin}/${lang}/stories/story-${i}`),
  ).flat();
  xml = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:i="urn:image">${locations.map((url) => `<url><loc>${url}</loc><i:image><i:loc>${origin}/image.jpg</i:loc><i:caption>${"x".repeat(750)}</i:caption></i:image></url>`).join("")}</urlset>`;
  assert(Buffer.byteLength(xml) > 2_000_000);
  f.store.patch("settings", "global", {
    allowLocalNetwork: true,
    operationPolicy: "balanced",
  });
  const task = f.root(),
    result = await f.exec(task, "web_read", { url: origin + "/sitemap.xml" });
  assert.equal(result.error, undefined);
  assert.equal(result.locationCount, locations.length);
  const reconstructed = result.sitemapIndex.groups.flatMap((g) =>
    g.paths.flatMap((p) => g.prefixes.map((prefix) => origin + prefix + p)),
  );
  assert.deepEqual([...new Set(reconstructed)].sort(), locations.sort());
  assert.match(result.sitemapIndexRef, /^context:\d+$/);
  assert.equal(result.fullTextRef, result.sitemapIndexRef);
  assert.equal(result.historyRef, result.sitemapIndexRef);
  assert.equal(result.extraction, "sitemap-index");
  assert.notEqual(result.rawLocationsRef, result.fullTextRef);
  assert(result.totalCharacters < result.rawLocationCharacters / 5);
  let primary = "",
    cursor = 0,
    reads = 0;
  while (cursor !== null) {
    const part = await f.exec(task, "history_read", {
      ref: result.fullTextRef,
      offset: cursor,
      limit: 20000,
    });
    assert.equal(part.error, undefined);
    primary += part.content;
    cursor = part.nextOffset;
    reads++;
  }
  assert.deepEqual(JSON.parse(primary), result.sitemapIndex);
  assert(
    reads <= 2,
    "default history continuation does not page thousands of repeated language URLs",
  );
  const raw = await f.exec(task, "history_read", {
    ref: result.rawLocationsRef,
    find: locations.at(-1),
  });
  assert.equal(raw.matches.length, 1);
  const originalXml = await f.exec(task, "history_read", {
    ref: result.sourceXmlRef,
    limit: 1000,
  });
  assert.equal(originalXml.content, xml.slice(0, originalXml.content.length));
  const message = {
    role: "tool",
    _toolName: "web_read",
    _contextId: 999,
    content: JSON.stringify(result),
  };
  const full = webReadContextView(message, 16000);
  assert(full.content.length <= 16000);
  assert.deepEqual(JSON.parse(full.content).inventory, result.inventory);
  const limited = webReadContextView(message, 1800);
  assert(limited.content.length <= 1800);
  const view = JSON.parse(limited.content);
  assert.equal(view.inventory.urlCount, locations.length);
  const cached = await f.exec(task, "web_inventory", {
    inventoryId: view.inventory.inventoryId,
    query: "story-399",
  });
  assert.equal(cached.cached, true);
  assert.equal(cached.urlCount, locations.length);
  assert.deepEqual(
    cached.results[0].urls.sort(),
    locations.filter((url) => url.endsWith("/story-399")).sort(),
  );
  let contents = "",
    offset = 0;
  while (offset !== null) {
    const part = await f.exec(task, "history_read", {
      ref: view.sitemapIndexRef,
      offset,
    });
    assert.equal(part.error, undefined);
    contents += part.content;
    offset = part.nextOffset;
  }
  assert.deepEqual(JSON.parse(contents), result.sitemapIndex);
  assert.equal(hits.length, 1);
  assert(hits.every((hit) => hit.method === "GET" && !hit.auth));
  assert.equal(f.store.all("approvals").length, 0);
  const inspection = inspectResponse(
    {
      url: origin + "/sitemap.xml",
      status: 200,
      contentType: "application/xml",
      text: xml,
    },
    origin + "/sitemap.xml",
  );
  assert.equal(inspection.totalLocations, locations.length);
  assert.deepEqual(inspection.sitemapIndex, result.sitemapIndex);
  assert(inspection.locations.length <= 8);
  assert(!JSON.stringify(inspection.sitemapIndex).includes("image.jpg"));
  const located = await f.exec(task, "web_read", {
    url: origin + "/sitemap.xml",
    findAll: [locations.at(-1)],
  });
  assert.equal(located.error, undefined);
  assert(
    JSON.stringify(located).includes(locations.at(-1)),
    "explicit full-URL queries retain the original expanded URL semantics",
  );
});

test("ordinary reads keep their smaller bound and oversized inventories are classified as a software limit", async (t) => {
  const f = controlFixture(t);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("x".repeat(req.url.endsWith(".xml") ? 8_000_001 : 2_000_001));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal(publicReadOptions(origin + "/ordinary").maxBytes, 2_000_000);
  assert.equal(
    publicReadOptions(origin + "/sitemap.xml?foo=bar").maxBytes,
    8_000_000,
  );
  f.store.patch("settings", "global", {
    allowLocalNetwork: true,
    operationPolicy: "balanced",
  });
  const task = f.root();
  const ordinary = await f.exec(task, "web_read", {
    url: origin + "/ordinary",
  });
  assert.match(ordinary.error, /响应超过 2000000 字节/);
  const inventory = await f.exec(task, "web_read", {
    url: origin + "/sitemap.xml",
  });
  assert.match(inventory.error, /响应超过 8000000 字节/);
  const issues = f.store
    .all("runtimeIssues")
    .filter((i) => /响应超过/.test(i.observed));
  assert(issues.length >= 2);
  assert(issues.every((i) => i.category === "software"));
  const reported = await f.exec(task, "report_runtime_issue", {
    category: "website",
    title: "读取上限",
    observed: inventory.error,
    expected: "取得完整文章索引",
    suggestion: "分页或提高工具限额",
    evidenceRefs: [],
  });
  assert.equal(reported.error, undefined);
  assert(
    f.store
      .all("runtimeIssues")
      .filter((i) => /读取上限/.test(i.title))
      .every((i) => i.category === "software"),
  );
});
