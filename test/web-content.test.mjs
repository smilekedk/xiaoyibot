import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import {
  parseSearchRss,
  searchQuality,
  searchWikiSite,
  alternateSearch,
  sitemapLocations,
  pageContent,
  textOnly,
} from "../server/web-content.mjs";

test("captured production HTML selects the full article instead of the coordinate parser widget", () => {
  // Captured Wikipedia layout from r29 with its CAPTCHA site key removed.
  const html = readFileSync(
    new URL("fixtures/web/multi-parser-output.html", import.meta.url),
    "utf8",
  );
  const result = pageContent(
    html,
    "text/html",
    "https://zh.wikipedia.org/wiki/广州十三行",
  );
  assert.equal(result.extraction, "article-content");
  assert.ok(result.text.length > 4000, result.text.length);
  assert.ok(result.text.includes("十三行"));
  assert.equal(result.evidence.usable, true);
  assert.ok(result.links.length > 0);
});

test("transport success does not make login or verification markup source evidence; a short article remains usable", () => {
  for (const html of [
    "<html><title>Just a moment...</title><main>Verify you are human</main></html>",
    '<html><title>Sign in</title><main><input type="password">Please enter your password</main></html>',
  ])
    assert.equal(pageContent(html, "text/html").evidence.usable, false);
  const short = pageContent(
    "<html><title>Security verification in history</title><article>A short authentic document.</article></html>",
    "text/html",
  );
  assert.equal(short.evidence.usable, true);
  assert.equal(pageContent("", "text/plain").evidence.usable, false);
});
import { observeRead } from "../server/read-evidence.mjs";
import { controlFixture } from "./control-fixture.mjs";

test("empty searches switch once to a relevant public index and never broaden a site or time restriction", async () => {
  const primary = { provider: "bing-rss", results: [], qualityWarning: "跑题" };
  const calls = [];
  const read = async (url) => {
    calls.push(url.hostname);
    if (url.hostname === "zh.wikisource.org")
      return {
        status: 200,
        text: JSON.stringify({
          query: {
            search: [
              { ns: 0, title: "題都城南莊", snippet: "崔护 题都城南庄 原文" },
            ],
          },
        }),
      };
    return {
      status: 200,
      text: '<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fother.example%2Fbad">崔护 原文</a></div><div class="result"><a class="result__a" href="https://ctext.org/right">崔护 原文</a><span class="result__snippet">本事诗</span></div>',
    };
  };
  const res = await alternateSearch(
    primary,
    "崔护 题都城南庄 原文",
    [],
    5,
    read,
  );
  assert.equal(res.provider, "mediawiki");
  assert.equal(res.switchedFrom, "bing-rss");
  assert.equal(res.results.length, 1);
  assert.deepEqual(calls.splice(0), ["zh.wikisource.org"]);
  const restricted = await alternateSearch(
    primary,
    "site:ctext.org 崔护 原文",
    [],
    5,
    read,
  );
  assert.deepEqual(
    restricted.results.map((r) => r.url),
    ["https://ctext.org/right"],
  );
  assert.deepEqual(calls.splice(0), ["html.duckduckgo.com"]);
  assert.deepEqual(
    (
      await alternateSearch(
        primary,
        "site:ctext.org 崔护 原文",
        ["ctext.org"],
        5,
        read,
      )
    ).results,
    [],
  );
  assert.equal(
    await alternateSearch(primary, "古诗 after:2025", [], 5, read),
    primary,
  );
  const hit = { ...primary, results: [{ title: "ok" }] };
  assert.equal(await alternateSearch(hit, "古诗", [], 5, read), hit);
  assert.equal(calls.length, 0);
});

test("irrelevant production-shaped search results are flagged, site operators and configured scopes are enforced", () => {
  const wrong = [
    {
      title: "How to sort a Python list",
      url: "https://python.org/sort",
      excerpt: "Programming Python",
    },
    {
      title: "Worcestershire sauce brands",
      url: "https://example.org/food",
      excerpt: "Best sauce",
    },
  ];
  const filtered = searchQuality(
    "site:zh.wikisource.org 無題 李商隱 相見時難別亦難",
    wrong,
  );
  assert.equal(filtered.results.length, 0);
  assert.equal(filtered.excludedByQuery, 2);
  assert.match(filtered.qualityWarning, /site:/);
  assert.match(searchQuality("釵頭鳳 陸游 原文", wrong).qualityWarning, /跑题/);
  const match = {
    title: "陸游的釵頭鳳",
    url: "https://zh.wikisource.org/wiki/a",
    excerpt: "原始文本",
  };
  assert.equal(
    searchQuality("釵頭鳳 陸游 原文", [match]).qualityWarning,
    undefined,
  );
  const spoofed = [
    "https://zh.wikisource.org.evil.example/a",
    "http://localhost/a",
    "http://127.0.0.1/a",
    "https://user:secret@zh.wikisource.org/a",
    "javascript:alert(1)",
  ];
  assert.equal(
    searchQuality("site:zh.wikisource.org 陸游", [
      ...spoofed.map((url) => ({ ...match, url })),
      match,
    ]).results.length,
    1,
  );
  assert.equal(searchQuality("陸游", [match], ["other.org"]).results.length, 0);
  assert.equal(searchQuality("陸游", [match, match], [], 1).results.length, 1);
  const mixed = searchQuality("陸游", [...wrong, match], [], 1);
  assert.deepEqual(mixed.results, [match]);
  assert.equal(mixed.excludedByRelevance, 2);
});

test("explicit Wikimedia full-text searches retain matching primary sources and respect the selected domain and filters", async () => {
  const query = "site:zh.wikisource.org 後漢書 卷83 逸民列傳 梁鴻";
  let calls = 0;
  const read = async (url) => {
    calls++;
    assert.equal(url.origin, "https://zh.wikisource.org");
    assert.equal(url.searchParams.get("srsearch"), "後漢書 卷83 逸民列傳 梁鴻");
    return {
      status: 200,
      text: JSON.stringify({
        query: {
          search: [
            { ns: 0, title: "後漢書/卷83", snippet: "<span>梁鴻</span>傳" },
            { ns: 1, title: "後漢書討論", snippet: "梁鴻" },
            { ns: 0, title: "菜譜", snippet: "豉油" },
          ],
        },
      }),
    };
  };
  const source = await searchWikiSite(query, ["wikisource.org"], 5, read);
  assert.equal(source.provider, "mediawiki");
  assert.deepEqual(
    source.results.map((x) => [decodeURI(x.url), x.snippet]),
    [["https://zh.wikisource.org/wiki/後漢書/卷83", "梁鴻傳"]],
  );
  assert.equal(await searchWikiSite(query, ["other.org"], 5, read), null);
  assert.equal(
    await searchWikiSite(query + " after:2025-01-01", [], 5, read),
    null,
  );
  assert.equal(
    await searchWikiSite(query + " site:en.wikipedia.org", [], 5, read),
    null,
  );
  assert.equal(
    await searchWikiSite(
      "site:zh.wikisource.org.evil.example 梁鴻",
      [],
      5,
      read,
    ),
    null,
  );
  assert.equal(calls, 1);
});

test("sitemap inventory keeps only primary URLs and safely falls back on malformed or unrelated XML", () => {
  const xml =
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:i="urn:image"><url><loc>https://a.example/x?a=1&amp;b=2</loc><i:image><i:loc>https://a.example/cover.jpg</i:loc></i:image></url></urlset>';
  assert.deepEqual(sitemapLocations(xml), ["https://a.example/x?a=1&b=2"]);
  assert.deepEqual(
    sitemapLocations(
      "<sitemapindex><sitemap><loc><![CDATA[https://a.example/s.xml]]></loc></sitemap></sitemapindex>",
    ),
    ["https://a.example/s.xml"],
  );
  assert.equal(sitemapLocations(xml.slice(0, -2)), null);
  assert.equal(
    sitemapLocations(
      "<html><urlset><url><loc>https://evil.example</loc></url></urlset></html>",
    ),
    null,
  );
});

test("English searches retain the quoted subject and reject substring and incidental matches from the live Yingning run", () => {
  const items = [
    {
      title: "Electoral history of U.S. Senate elections in Tennessee",
      url: "https://example.org/senate",
    },
    { title: "University of the Punjab | PU", url: "https://example.org/pu" },
    {
      title: "Yingning in Pu Songling’s Strange Tales",
      url: "https://example.org/yingning",
    },
  ];
  for (const query of [
    '"Yingning" Pu Songling story fox laughter scholarship',
    "Pu Songling Yingning Liaozhai fox spirit laughter analysis university",
  ])
    assert.deepEqual(searchQuality(query, items).results, [items[2]]);
  assert.deepEqual(searchQuality('"PU"', items).results, [items[1], items[2]]);
});

test("RSS CDATA, XML entities and article container extraction retain useful original content", () => {
  const rss =
    "<rss><channel><item><title><![CDATA[李清照 &amp; 赵明诚]]></title><link>https://example.org/?a=1&amp;b=2</link><description>原始资料</description></item></channel></rss>";
  const results = parseSearchRss(rss);
  assert.equal(results[0].title, "李清照 & 赵明诚");
  assert.equal(results[0].url, "https://example.org/?a=1&b=2");
  assert.deepEqual(parseSearchRss("<html>broken"), []);
  const body = "历史正文和引用内容。".repeat(30),
    html = `<html><body><nav>${"NAVIGATION ".repeat(5000)}</nav><main><div class="mw-parser-output"><p>${body}</p><div>嵌套正文尾部</div></div><aside>SIDEBAR</aside></main><script>evil()</script></body></html>`;
  const result = pageContent(html, "text/html");
  assert.equal(result.extraction, "article-content");
  assert.match(result.text, /嵌套正文尾部/);
  assert.equal(result.text.includes("NAVIGATION"), false);
  assert.equal(result.text.includes("SIDEBAR"), false);
  assert.equal(pageContent("a < b & c", "text/plain").text, "a < b & c");
  assert.doesNotThrow(() => textOnly("&#99999999999999;"));
});

test("article ownership beats earlier parser-output widgets and preserves genuine short text", () => {
  const widget = "Coordinates are not the article. ".repeat(12);
  const html = `<html><body><div class="mw-indicators"><div id="mw-indicator-coordinates"><div class="mw-parser-output">${widget}</div></div></div><main><div id="mw-content-text"><div class="mw-parser-output"><p>真实短正文。</p><a href="/source">出处</a></div></div><aside><article>${widget.repeat(100)}</article></aside></main></body></html>`;
  const r = pageContent(html, "text/html", "https://source.test/item");
  assert.equal(r.extractionVersion, 3);
  assert.match(r.text, /真实短正文/);
  assert(!r.text.includes("Coordinates"));
  assert.deepEqual(r.links, [
    { title: "出处", url: "https://source.test/source" },
  ]);
  assert.equal(
    pageContent(
      "<html><nav>导航</nav><article><p>短文</p></article></html>",
      "text/html",
    ).text,
    "短文",
  );
  assert.match(
    pageContent("<main><article><p>Unclosed but real正文", "text/html").text,
    /Unclosed but real正文/,
  );
});

test("article extraction omits DOM editing controls without stripping literal editorial text", () => {
  const html =
    '<html><body><article><h2>彭湖<span class="mw-editsection">[ 编辑 ]</span></h2><p>島分三十有六。</p><p>原文保留「[编辑]」的说明。</p></article></body></html>';
  const result = pageContent(html, "text/html", "https://archive.example/text");
  assert.ok(!result.text.includes("[ 编辑 ]"));
  assert.ok(result.text.includes("[编辑]"));
  assert.ok(result.text.includes("島分三十有六"));
  assert.equal(result.extractionVersion, 3);
});

test("long basic web reads expose article text and exact local continuation without repeated fetches or file permissions", async (t) => {
  let visits = 0;
  const text = "正文内容资料。".repeat(5000) + "END_OF_SOURCE";
  const server = http.createServer((_req, res) => {
    visits++;
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(
      `<html><nav>${"导航 ".repeat(9000)}</nav><article>${text}</article></html>`,
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  });
  const f = controlFixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({
    id: f.bot.id,
    webProvider: "builtin",
    permissions: { files: false },
  });
  const task = f.root(),
    url = `http://127.0.0.1:${server.address().port}/source`;
  const first = await f.exec(task, "web_read", { url });
  assert.equal(first.truncated, true);
  assert.equal(first.extraction, "article");
  let content = first.text,
    offset = first.nextOffset;
  while (offset !== null) {
    const page = await f.exec(task, "history_read", {
      ref: first.fullTextRef,
      offset,
    });
    content += page.content;
    offset = page.nextOffset;
  }
  assert.equal(content, text);
  assert.equal(visits, 1);
  assert.equal(f.store.all("artifacts").length, 0);
  const second = await f.exec(task, "web_read", { url });
  assert.notEqual(second.fullTextRef, first.fullTextRef);
  let state = observeRead(
    null,
    { id: "first", name: "web_read", args: { url } },
    first,
    1,
  );
  state = observeRead(
    state,
    { id: "second", name: "web_read", args: { url } },
    second,
    2,
  );
  assert.equal(
    state.entries[0].count,
    2,
    "fresh archive refs must not hide identical reads",
  );
  state = observeRead(
    state,
    { id: "third", name: "web_read", args: { url } },
    { ...second, contentHash: "changed-tail" },
    3,
  );
  assert.equal(
    state.entries[0].count,
    1,
    "a genuine change beyond the preview remains new evidence",
  );
});
