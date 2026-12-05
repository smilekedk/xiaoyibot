import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import {
  inspectResponse,
  inspectionSummary,
  inspectionContextView,
} from "../server/web-inspect.mjs";
import { describeApproval } from "../shared/approval-description.mjs";

test("large batch inspection keeps all URL outcomes instead of forcing raw JSON rereads", () => {
  const pages = Array.from({ length: 12 }, (_, i) => ({
    requestedUrl: `https://example.test/${i}`,
    url: `https://example.test/${i}`,
    status: i === 11 ? 404 : 200,
    title: `Page ${i}`,
    kind: "html",
    h1: [`Heading ${i}`],
    canonical: [{ url: `https://example.test/${i}` }],
    robots: [i === 10 ? "noindex" : "index"],
    links: Array.from(
      { length: 30 },
      (_, j) => `https://example.test/navigation/${i}/${j}?${"x".repeat(100)}`,
    ),
    images: {
      total: 3,
      missingAlt: 2,
      emptyAlt: 1,
      examples: ["https://example.test/a.png"],
    },
    limitation: "HTML only",
    observations: [],
  }));
  const message = {
    role: "tool",
    _toolName: "web_inspect",
    _contextId: 42,
    content: JSON.stringify(inspectionSummary(pages)),
  };
  const original = message.content;
  const view = inspectionContextView(message),
    result = JSON.parse(view.content);
  assert.ok(
    view.content.length < 16000 && view.content.length < original.length / 3,
  );
  assert.equal(message.content, original);
  assert.equal(result.pages.length, 12);
  assert.equal(result.pages[11].status, 404);
  assert.deepEqual(result.pages[10].robots, ["noindex"]);
  assert.deepEqual(result.pages[9].canonical, pages[9].canonical);
  assert.equal(result.pages[11].images.missingAlt, 2);
  assert.equal(result.detailsRef, "context:42");
  assert.match(result.detailsOmitted, /省略/);
  assert.equal(inspectionContextView({ ...message, _toolName: "other" }), null);
});

test("website inspection reports observed HTML and sitemap evidence without treating scripts, comments or decorative alt as defects", () => {
  const page = inspectResponse(
    {
      url: "https://example.test/en/story",
      status: 200,
      contentType: "text/html",
      text: `<html lang="en"><head><title>Real &amp; Title</title><link rel="canonical" href="/en/story"><meta name='description' content='A &quot;quoted&quot; title'><script>"<title>FAKE</title>"</script><!-- <link rel="canonical" href="/fake"> --></head><body><h1><span>One</span></h1><img src="a.png" alt=""><img src="b.png"><a href="/target">Link</a></body></html>`,
    },
    "https://example.test/en/story",
  );
  assert.equal(page.title, "Real & Title");
  assert.equal(page.titles.length, 1);
  assert.deepEqual(page.h1, ["One"]);
  assert.equal(page.canonical[0].url, "https://example.test/en/story");
  assert.equal(page.descriptions[0], 'A "quoted" title');
  assert.equal(page.images.missingAlt, 1);
  assert.equal(page.images.emptyAlt, 1);
  assert.equal(page.links[0], "https://example.test/target");
  assert.deepEqual(
    inspectionSummary([page, { ...page, url: "https://example.test/second" }])
      .duplicateTitles[0].urls,
    [page.url, "https://example.test/second"],
  );
  const xml = inspectResponse(
    {
      url: "https://example.test/sitemap.xml",
      status: 200,
      contentType: "application/xml",
      text: '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.test/a?x=1&amp;y=2</loc></url></urlset>',
    },
    "https://example.test/sitemap.xml",
  );
  assert.deepEqual(xml.locations, ["https://example.test/a?x=1&y=2"]);
});

test("bounded built-in inspection only sends GET, respects URL permissions and does not create terminal approvals", async (t) => {
  const f = controlFixture(t),
    hits = [];
  const server = http.createServer((req, res) => {
    hits.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
    });
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/a" });
      res.end();
      return;
    }
    res.writeHead(req.url === "/absent" ? 404 : 200, {
      "Content-Type": "text/html",
    });
    res.end("<title>Page</title><h1>Heading</h1>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const task = f.root();
  assert.match(
    (await f.exec(task, "web_inspect", { urls: [`${base}/a`] })).error,
    /本地|私有/,
  );
  assert.equal(hits.length, 0);
  f.store.patch("settings", "global", {
    allowLocalNetwork: true,
    operationPolicy: "balanced",
  });
  const result = await f.exec(task, "web_inspect", {
    urls: [`${base}/redirect`, `${base}/b`, `${base}/absent`],
  });
  assert.equal(result.pages.length, 3);
  assert.equal(result.pages[0].url, `${base}/a`);
  assert.equal(result.pages[2].status, 404);
  assert.equal(result.duplicateTitles.length, 1);
  assert.ok(hits.every((h) => h.method === "GET" && !h.auth));
  assert.equal(f.store.all("approvals").length, 0);
  const count = hits.length;
  assert.match(
    (
      await f.exec(task, "web_inspect", {
        urls: Array.from({ length: 13 }, (_, i) => `${base}/${i}`),
      })
    ).error,
    /参数/,
  );
  assert.equal(hits.length, count);
});

test("all-ask inspection shows exact URL batch and does not weaken arbitrary terminal authorization", async (t) => {
  const f = controlFixture(t);
  f.store.patch("settings", "global", {
    operationPolicy: "ask_all",
    allowLocalNetwork: true,
  });
  const task = f.root(),
    urls = ["http://127.0.0.1:9/a", "http://127.0.0.1:9/b"];
  await assert.rejects(
    f.exec(task, "web_inspect", { urls }),
    (e) => e.status === "waiting_approval",
  );
  const approval = f.store.all("approvals")[0];
  assert.deepEqual(approval.args.urls, urls);
  const explanation = describeApproval(approval);
  assert.equal(explanation.title, "检查公开网页");
  assert.ok(JSON.stringify(explanation).includes(urls[1]));
  f.store.patch("settings", "global", { operationPolicy: "balanced" });
  await assert.rejects(
    f.exec(task, "terminal_run", {
      command: "Write-Output 'audit'",
      timeoutSeconds: 10,
      purpose: "查询",
    }),
    (e) => e.status === "waiting_approval",
  );
});
