import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import { parseHTML } from "linkedom";
import { publicationBodyText } from "../server/publication-tools.mjs";
import { controlFixture } from "./control-fixture.mjs";
import { serve } from "../server/http.mjs";
import {
  archivedClientRejection,
  clientPublicationRejection,
} from "../server/publication-address.mjs";

test("public HTML keeps paragraph and quote boundaries without accepting missing or reordered signed lines", () => {
  const article = (s) =>
    publicationBodyText(
      parseHTML(
        "<html><body><article>" + s + "</article></body></html>",
      ).document.querySelector("article"),
    );
  const expected = "TitleAquote下一行After";
  assert.equal(
    article(
      "<h2>Title</h2><p>&gt; A<em>quote</em><br>&gt; 下一行</p><p>After</p>",
    ),
    expected,
  );
  assert.ok(
    !article("<h2>Title</h2><p>&gt; Aquote</p><p>After</p>").includes(expected),
  );
  assert.ok(
    !article("<h2>Title</h2><p>下一行</p><p>Aquote</p><p>After</p>").includes(
      expected,
    ),
  );
  assert.equal(article("<p>3 &gt; 2</p>"), "3>2");
});

test("a website cannot fill or commit a changed reviewed manuscript until the reviewer signs the new version", async (t) => {
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const reviewer = f.runtime.saveBot({ name: "Independent editor" });
  f.runtime.saveBot({
    id: f.bot.id,
    reviewerId: reviewer.id,
    permissions: { browser: "auto" },
  });
  let posts = 0;
  const site = http.createServer((req, res) => {
    if (req.method === "POST") {
      posts++;
      res.end("ok");
      return;
    }
    res.setHeader("Content-Type", "text/html;charset=utf-8");
    res.end(
      '<form onsubmit="event.preventDefault();fetch(\'/commit\',{method:\'POST\'})"><input name="slug" value="same-article"><input name="alt"><button>Publish</button></form>',
    );
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => site.close(r)));
  const task = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "Publish one approved manuscript",
    siteOrigin: "http://127.0.0.1:" + site.address().port,
  });
  const pageId = (
    await f.exec(task, "browser_open", {
      url: "http://127.0.0.1:" + site.address().port + "/edit",
    })
  ).pageId;
  const write = (old, alt, name = "article.json") =>
    f.exec(task, "file_write", {
      path: name,
      expectedHash: old,
      content: JSON.stringify({ slug: "same-article", alt }),
    });
  const review = async (file, prior) => {
    const files = [{ path: file.path, sha256: file.sha256 }];
    const req = await f.exec(task, "request_content_review", {
      files,
      criteria: "Check the changed alt",
      ...(prior ? { previousReviewId: prior } : {}),
    });
    assert.ok(req.taskId, JSON.stringify(req));
    const result = await f.exec(
      f.store.get("tasks", req.taskId),
      "submit_content_review",
      { files, findings: [], summary: "Checked this wording." },
    );
    assert.equal(result.verdict, "pass");
    return result.id;
  };
  const fill = (file) =>
    f.exec(task, "browser_fill_from_file", {
      pageId,
      path: "./" + file.path,
      sha256: file.sha256,
      fields: [{ target: 'input[name="alt"]', pointer: "/alt" }],
    });
  const commit = () =>
    f.exec(task, "browser_action", {
      pageId,
      actions: [{ kind: "click", target: "button", value: "" }],
    });
  assert.match((await commit()).error, /独立审核通过的最终稿/);
  assert.equal(posts, 0);
  const first = await write("", "Original alt"),
    pass = await review(first);
  const renamed = await write("", "Different unsigned alt", "renamed.json");
  assert.match((await fill(renamed)).error, /独立审核通过记录/);
  const identical = await write("", "Original alt", "unchanged-copy.json");
  assert.ok(!(await fill(identical)).error);
  assert.ok(!(await fill(first)).error);
  const next = await write(first.sha256, "Short alt");
  assert.match((await fill(next)).error, /独立审核通过记录/);
  assert.match((await commit()).error, /稿件.*变更/);
  assert.equal(posts, 0);
  const updated = await review(next, pass);
  assert.notEqual(pass, updated);
  const blocked = await f.exec(task, "browser_fill_from_file", {
    pageId,
    path: next.path,
    sha256: next.sha256,
    fields: [{ target: "input[disabled]", pointer: "/alt" }],
  });
  assert.equal(blocked.completedActions, 0);
  assert.match((await commit()).error, /稿件.*变更/);
  assert.ok(!(await fill(next)).error);
  await f.exec(task, "browser_action", {
    pageId,
    actions: [
      { kind: "fill", target: "input[name=alt]", value: "Unsigned edit" },
    ],
  });
  assert.match((await commit()).error, /页面字段.*不一致/);
  assert.equal(posts, 0);
  assert.ok(!(await fill(next)).error);
  assert.equal((await commit()).writeObservation.state, "responded");
  const receipt = Object.values(
    f.store.taskSummary(task.id).publicationSubmissions,
  )[0];
  assert.equal(receipt.reviewId, updated);
  assert.equal(receipt.reviewedSha256, next.sha256);
  assert.equal(posts, 1);
  assert.equal(
    (await commit()).writeObservation.state,
    "publication_already_submitted",
  );
  assert.equal(posts, 1);
});

test("an explicit client-side refusal can be corrected once, but delayed writes and stale alerts keep the publish lock", async (t) => {
  const f = controlFixture(t, { browserHeadless: true }),
    writes = [];
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const task = f.root(),
    site = http.createServer((req, res) => {
      if (req.method === "POST") {
        writes.push(req.url);
        res.writeHead(204);
        return res.end();
      }
      const mode = req.url.slice(1);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(
        `<form><input name="slug" value="${mode}"><input id="era" name="era"><button type="button" onclick="go()">发布</button></form><p id="notice" role="alert">${mode === "stale" ? "本次未发布，请填写时代字段。" : ""}</p><script>function go(){if(document.querySelector('#era').value)fetch(location.href,{method:'POST'});else{document.querySelector('#notice').textContent='本次未发布，请填写时代字段。';if('${mode}'==='delayed')setTimeout(()=>fetch(location.href,{method:'POST'}),1250)}}</script>`,
      );
    });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => site.close(r)));
  for (const mode of ["correctable", "stale", "delayed"]) {
    const { pageId } = await f.exec(task, "browser_open", {
      url: `http://127.0.0.1:${site.address().port}/${mode}`,
    });
    const act = (kind, target, value = "") =>
      f.exec(task, "browser_action", {
        pageId,
        actions: [{ kind, target, value }],
      });
    const first = await act("click", "button");
    if (mode === "correctable") {
      assert.equal(first.writeObservation.state, "client_validation");
      assert.equal(
        (await act("click", "button")).writeObservation.state,
        "unchanged_rejected_form",
      );
    } else
      assert.equal(
        first.writeObservation.state,
        mode === "delayed" ? "responded" : "unconfirmed",
      );
    await act("fill", "#era", "唐");
    assert.equal(
      (await act("click", "button")).writeObservation.state,
      mode === "correctable" ? "responded" : "publication_already_submitted",
    );
    assert.equal(
      (await act("click", "button")).writeObservation.state,
      "publication_already_submitted",
    );
  }
  assert.deepEqual(writes, ["/correctable", "/delayed"]);
});

test("only correlated legacy client validation from the same document and unchanged write sequence releases a corrected version", () => {
  const notice = "本次未发布，请填写时代 / 文献时期。",
    url = "https://example.test/edit#one";
  const make = (id, second, v) => ({
    id,
    status: "done",
    name: "browser_action",
    args: { pageId: "tab", actions: [{ kind: "click" }] },
    finishedAt: new Date(second * 1000).toISOString(),
    result: JSON.stringify({
      url,
      notices: [],
      recentWriteRequests: [{ sequence: 4 }],
      ...v,
    }),
  });
  const previous = make("a", 0),
    failed = make("b", 3, {
      notices: [notice],
      writeObservation: { state: "unconfirmed" },
    }),
    later = make("c", 10);
  assert.ok(archivedClientRejection(failed, [previous, failed, later]));
  for (const other of [
    make("c", 4),
    make("c", 10, { url: url + "2" }),
    make("c", 10, { recentWriteRequests: [{ sequence: 5 }] }),
  ])
    assert.equal(
      archivedClientRejection(failed, [previous, failed, other]),
      false,
    );
  assert.equal(
    archivedClientRejection(failed, [
      make("a", 0, { notices: [notice] }),
      failed,
      later,
    ]),
    false,
  );
  assert.equal(
    clientPublicationRejection([], ["确认发布吗？请填写时代。"]),
    undefined,
  );
});

test("an article slug mapped to the cover selector never dispatches a fill or suspends the publishing Bot", async (t) => {
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const task = f.root(),
    cms = http.createServer((req, res) => {
      res.setHeader("Content-Type", "text/html;charset=utf-8");
      res.end(
        '<label for="title">Title</label><input name="title" id="title"><select id="cover" name="cover"><option>current</option></select>',
      );
    });
  await new Promise((resolve) => cms.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((r) => cms.close(r)));
  const { pageId } = await f.exec(task, "browser_open", {
    url: "http://127.0.0.1:" + cms.address().port,
  });
  const path = "manuscript.json",
    { sha256 } = await f.exec(task, "file_write", {
      path,
      expectedHash: "",
      content: '{"title":"Ordered title","slug":"public-slug"}',
    });
  const run = (target) =>
    f.exec(task, "browser_fill_from_file", {
      pageId,
      path,
      sha256,
      fields: [
        { target: 'label[for="title"]', pointer: "/title" },
        { target, pointer: "/slug" },
      ],
    });
  const invalid = await run('select[name="cover"]');
  assert.match(invalid.error, /整批尚未填写/);
  const read = () =>
    f.exec(task, "browser_read", { pageId, fields: ["title", "cover"] });
  assert.ok(!JSON.stringify(await read()).includes("Ordered title"));
  const partial = await run("#cover");
  assert.equal(partial.status, "partial");
  assert.equal(partial.completedActions, 1);
  assert.equal(partial.notExecuted.length, 1);
  assert.equal(partial.notExecuted[0].target, "#cover");
  assert.match(partial.error, /不能输入文本/);
  assert.ok(JSON.stringify(await read()).includes("Ordered title"));
  assert.notEqual(f.store.get("tasks", task.id).status, "needs_attention");
});

test("mixed draft pointers return complete available fields, missing paths and version-bound continuations", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  const written = await f.exec(task, "file_write", {
    path: "draft.json",
    expectedHash: "",
    content: JSON.stringify({
      "": "空键",
      slug: "sample",
      en: { intro: "verified intro", body: "ab".repeat(18000) },
      "a/b": "quoted",
    }),
  });
  const read = (args) =>
    f.exec(task, "file_read", { path: "draft.json", ...args });
  const result = await read({
    jsonPointers: [
      "/slug",
      "/era",
      "/en/intro",
      "/en/alt",
      "/a~1b",
      "/",
      "title",
    ],
  });
  assert.equal(result.sha256, written.sha256);
  assert.ok(result.partial);
  assert.deepEqual(
    result.sections.map((s) => s.content),
    ["sample", "verified intro", "quoted", "空键"],
  );
  assert.deepEqual(result.missingPointers, ["/era", "/en/alt", "title"]);
  assert.ok(result.availablePointers.includes("/en/body"));
  const none = await read({ jsonPointers: ["/none"] });
  assert.ok(none.error);
  assert.equal(none.sections.length, 0);
  const big = await read({ jsonPointers: ["/en/body", "/slug"], limit: 3500 });
  const first = big.sections.find((s) => s.pointer === "/en/body");
  assert.ok(first.hasMore && first.nextOffset === first.content.length);
  const next = await read({
    jsonPointer: "/en/body",
    offset: first.nextOffset,
    limit: 100,
  });
  assert.equal(
    first.content + next.content,
    "ab".repeat(18000).slice(0, first.nextOffset + 100),
  );
});

test("a real CMS receives one publish; guessed multilingual routes recover only from verified same-site evidence", async (t) => {
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const task = f.root(),
    reads = new Map();
  let writes = 0,
    duplicateTitle = false,
    wrongBody = false;
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=",
    "base64",
  );
  const cms = http.createServer((req, res) => {
    const url = req.url;
    if (req.method === "POST") {
      writes++;
      const data = JSON.stringify({
        articleId: "story-9",
        publicUrl: base + "/en/stories/poem/",
      });
      res.writeHead(201, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(data),
      });
      return res.end(data);
    }
    reads.set(url, (reads.get(url) || 0) + 1);
    if (url === "/cover.png") {
      res.setHeader("content-type", "image/png");
      return res.end(png);
    }
    if (url === "/editor/9") {
      res.setHeader("content-type", "text/html;charset=utf-8");
      return res.end(
        "<script>Object.defineProperty(window,'crypto',{value:{}})</script><form onsubmit=\"event.preventDefault();fetch('/api/story',{method:'POST'})\"><input name=slug value=poem><button id=publish>发布文章</button></form>",
      );
    }
    if (url === "/sitemap.xml") {
      res.setHeader("content-type", "application/xml");
      return res.end(
        "<urlset>" +
          ["/en/stories/poem/", "/ja/stories/poem/"]
            .map((p) => "<url><loc>" + base + p + "</loc></url>")
            .join("") +
          "</urlset>",
      );
    }
    if (!["/en/stories/poem/", "/ja/stories/poem/"].includes(url)) {
      res.statusCode = 404;
      return res.end("missing");
    }
    const en = url.startsWith("/en/");
    res.setHeader("content-type", "text/html;charset=utf-8");
    res.end(
      '<html><head><link rel="canonical" href="' +
        base +
        url +
        '"></head><body><h1>' +
        (en || duplicateTitle ? "An old poem" : "古い詩") +
        "</h1><article><p>" +
        (wrongBody
          ? "placeholder"
          : en
            ? "Reviewed English text."
            : "日本語の本文。") +
        '</p><img id=cover src="/cover.png" alt="a poem"></article></body></html>',
    );
  });
  await new Promise((resolve) => cms.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + cms.address().port;
  t.after(() => new Promise((resolve) => cms.close(resolve)));
  const file = await f.exec(task, "file_write", {
    path: "reviewed.json",
    expectedHash: "",
    content: JSON.stringify({
      title: "An old poem",
      body: "Reviewed English text.",
    }),
  });
  const open = () => f.exec(task, "browser_open", { url: base + "/editor/9" });
  const submit = (id, target) =>
    f.exec(task, "browser_action", {
      pageId: id,
      actions: [{ kind: "click", target, value: "" }],
    });
  const page = await open();
  const sent = await submit(page.pageId, "#publish");
  assert.equal(sent.writeObservation?.state, "responded", JSON.stringify(sent));
  assert.deepEqual(sent.writeObservation.publicUrls, [
    base + "/en/stories/poem/",
  ]);
  assert.deepEqual(sent.writeObservation.articleIds, ["story-9"]);
  await f.restart();
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  const repeat = await submit((await open()).pageId, "button");
  assert.equal(
    repeat.writeObservation?.state,
    "publication_already_submitted",
    JSON.stringify(repeat),
  );
  assert.equal(writes, 1);
  assert.equal(f.store.all("approvals").length, 0);
  const args = {
    image: { url: base + "/cover.png" },
    sitemapUrl: base + "/sitemap.xml",
    pages: [
      {
        url: base + "/poem/",
        path: file.path,
        sha256: file.sha256,
        titlePointer: "/title",
        contentSelector: "article",
        contentPointers: ["/body"],
        imageSelector: "#cover",
      },
    ],
  };
  const verify = () => f.exec(task, "web_verify_publication", args);
  const first = await verify();
  assert.equal(first.passed, true, JSON.stringify(first));
  assert.equal(first.pages[0].url, base + "/en/stories/poem/");
  assert.equal(reads.get("/en/stories/poem/"), 1);
  assert.equal(reads.get("/cover.png"), 1);
  const { sitemapUrl, ...autoMap } = args;
  assert.equal(
    (await f.exec(task, "web_verify_publication", autoMap)).passed,
    true,
  );
  duplicateTitle = true;
  assert.equal((await verify()).pages[0].addressState, "unconfirmed");
  duplicateTitle = false;
  wrongBody = true;
  assert.equal((await verify()).passed, false);
  assert.equal(writes, 1);
});

test("URL-less publish receipts discover and persist the reviewed edition without a guessed route or a second POST", async (t) => {
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const task = f.root();
  let writes = 0;
  let publishedAlt = "Reviewed cover";
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=",
    "base64",
  );
  const site = http.createServer((req, res) => {
    if (req.method === "POST") {
      writes++;
      res.setHeader("content-type", "application/json");
      return res.end('{"ok":true}');
    }
    if (req.url === "/editor") {
      res.setHeader("content-type", "text/html");
      return res.end(
        '<form><input name="slug" value="a-poem"><input name="label" value="old"><button type="button" onclick="fetch(location.pathname,{method:\'POST\'})">Publish</button></form>',
      );
    }
    if (req.url === "/sitemap.xml")
      return res.end(
        "<sitemapindex><sitemap><loc>" +
          base +
          "/stories.xml</loc></sitemap></sitemapindex>",
      );
    if (req.url === "/stories.xml")
      return res.end(
        "<urlset><url><loc>" + base + "/en/works/a-poem/</loc></url></urlset>",
      );
    if (req.url === "/cover.png") {
      res.setHeader("content-type", "image/png");
      return res.end(png);
    }
    if (req.url === "/en/works/a-poem/") {
      res.setHeader("content-type", "text/html");
      return res.end(
        '<html lang="en"><link rel="canonical" href="' +
          base +
          req.url +
          '"><h1>Poem</h1><article>Approved lines.<img src="/cover.png" alt="' +
          publishedAlt +
          '"></article></html>',
      );
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + site.address().port;
  t.after(() => new Promise((r) => site.close(r)));
  const file = await f.exec(task, "file_write", {
    path: "article.json",
    expectedHash: "",
    content: JSON.stringify({
      slug: "a-poem",
      en: {
        title: "Poem",
        body: ["Approved", "lines."],
        alt: "Reviewed cover",
      },
      otherAlt: "Other cover",
    }),
  });
  const open = async () =>
    (await f.exec(task, "browser_open", { url: base + "/editor" })).pageId;
  const act = (pageId, kind, target, value = "") =>
    f.exec(task, "browser_action", {
      pageId,
      actions: [{ kind, target, value }],
    });
  const page = await open();
  const post = await act(page, "click", "button");
  assert.deepEqual(post.writeObservation.publicUrls, []);
  assert.equal(post.writeObservation.addressDiscovery.slug, "a-poem");
  const args = {
    sitemapUrl: base + "/sitemap.xml",
    image: { url: base + "/cover.png" },
    pages: [
      {
        path: file.path,
        sha256: file.sha256,
        titlePointer: "/en/title",
        contentPointers: ["/en/body"],
        contentSelector: "article",
        imageSelector: "article img",
      },
    ],
  };
  const wrong = await f.exec(task, "web_verify_publication", {
    ...args,
    pages: [{ ...args.pages[0], language: "ja" }],
  });
  assert.equal(wrong.passed, false);
  assert.equal(
    Object.values(f.store.get("tasks", task.id).publicationSubmissions)[0]
      .verifiedPublicUrls,
    undefined,
  );
  const ok = await f.exec(
    task,
    "web_verify_publication",
    { ...args, finishTask: true },
    "checked-doc",
  );
  assert.equal(ok.passed, true, JSON.stringify(ok));
  assert.equal(ok.pages[0].addressSource, "sitemap");
  const stored = Object.values(
    f.store.get("tasks", task.id).publicationSubmissions,
  )[0];
  assert.deepEqual(stored.publicUrls, []);
  assert.deepEqual(stored.verifiedPublicUrls, [base + "/en/works/a-poem/"]);
  const assistant = {
    tool_calls: [
      { id: "checked-doc", function: { name: "web_verify_publication" } },
    ],
  };
  const current = {
    ...f.store.get("tasks", task.id),
    protocol: [{ role: "tool", tool_call_id: "checked-doc" }],
  };
  assert.ok(
    f.runtime.deliveries
      .finalToolReply(current, assistant)
      ?.includes(stored.verifiedPublicUrls[0]),
  );
  for (const change of [
    { publicationSubmissions: {} },
    { protocol: [] },
    { reviewId: "pending" },
    {
      publicationVerification: {
        ...current.publicationVerification,
        passed: false,
      },
    },
  ])
    assert.equal(
      f.runtime.deliveries.finalToolReply({ ...current, ...change }, assistant),
      null,
    );
  f.store.patch("tasks", task.id, {
    goal: "发布一篇。公开页面核验通过后直接交付链接。",
    knowledgeContext: { ...current.knowledgeContext, siteOrigin: base },
  });
  const pageCheck = (overrides) => ({
    ...args,
    pages: [{ ...args.pages[0], ...overrides }],
  });
  publishedAlt = "Other cover";
  const wrongAlt = await f.exec(
    task,
    "web_verify_publication",
    pageCheck({ altPointer: "/otherAlt" }),
  );
  assert.equal(wrongAlt.passed, false);
  publishedAlt = "Reviewed cover";
  const missingPart = await f.exec(
    task,
    "web_verify_publication",
    pageCheck({ contentPointers: ["/en/body/9"] }),
  );
  assert.equal(missingPart.passed, false);
  const rechecked = await f.exec(
    task,
    "web_verify_publication",
    pageCheck({ contentPointers: ["/en/body/0"] }),
    "verify-again",
  );
  assert.ok(rechecked.passed);
  assert.deepEqual(rechecked.pages[0].manuscriptEditions, ["en"]);
  assert.equal(rechecked.pages[0].edition, "en");
  assert.equal(rechecked.pages[0].publicLanguage, "en");
  const refreshed = Object.values(
    f.store.get("tasks", task.id).publicationSubmissions,
  )[0];
  assert.equal(refreshed.verificationCallId, task.id + ":verify-again");
  assert.deepEqual(refreshed.verifiedPublicUrls, stored.verifiedPublicUrls);
  const flat = await f.exec(task, "file_write", {
    path: "flat-fields.json",
    expectedHash: "",
    content: JSON.stringify({
      slug: "a-poem",
      "en:title": "Poem",
      "en:body": ["Approved", "lines."],
      "alt:en": "Reviewed cover",
      otherAlt: "Other cover",
    }),
  });
  const flatCheck = await f.exec(
    task,
    "web_verify_publication",
    pageCheck({
      path: flat.path,
      sha256: flat.sha256,
      titlePointer: "/en:title",
      contentPointers: ["/en:body/0"],
    }),
  );
  assert.equal(flatCheck.passed, true, JSON.stringify(flatCheck));
  assert.deepEqual(flatCheck.pages[0].manuscriptEditions, ["en"]);
  assert.equal(flatCheck.pages[0].edition, "en");
  assert.equal(flatCheck.pages[0].cover.altMatches, true);
  const fieldFirst = await f.exec(task, "file_write", {
    path: "field-first.json",
    expectedHash: "",
    content: JSON.stringify({
      slug: "a-poem",
      title: { en: "Poem" },
      body: { en: ["Approved", "lines."] },
      image: { alt: { en: "Reviewed cover" } },
      otherAlt: "Other cover",
    }),
  });
  const fieldFirstPage = {
    path: fieldFirst.path,
    sha256: fieldFirst.sha256,
    titlePointer: "/title/en",
    contentPointers: ["/body/en/0"],
  };
  const fieldCheck = await f.exec(
    task,
    "web_verify_publication",
    pageCheck(fieldFirstPage),
  );
  assert.equal(fieldCheck.passed, true, JSON.stringify(fieldCheck));
  assert.deepEqual(fieldCheck.pages[0].manuscriptEditions, ["en"]);
  assert.equal(fieldCheck.pages[0].cover.altMatches, true);
  const wrongFieldAlt = await f.exec(
    task,
    "web_verify_publication",
    pageCheck({ ...fieldFirstPage, altPointer: "/otherAlt" }),
  );
  assert.equal(wrongFieldAlt.passed, false);
  await f.restart();
  const fresh = await open();
  await act(fresh, "fill", "input[name=label]", "changed");
  const replay = await act(fresh, "click", "button");
  assert.equal(replay.writeObservation.state, "publication_already_submitted");
  assert.equal(writes, 1);
});

test("late publish requests cannot reopen an unchanged submission; distinct articles remain usable", async (t) => {
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "auto" } });
  const task = f.root(),
    posted = [];
  const site = http.createServer((req, res) => {
    if (req.method === "POST") {
      posted.push(req.url);
      res.writeHead(204);
      return res.end();
    }
    res.setHeader("content-type", "text/html;charset=utf-8");
    if (req.url === "/confirm")
      return res.end(
        "<input name=slug value=third><button id=start onclick=\"document.querySelector('dialog').showModal()\">发布</button><dialog>发布文章？<button id=confirm onclick=\"fetch(location.pathname,{method:'POST'})\">确定</button></dialog>",
      );
    res.end(
      '<form><input name="slug" value="' +
        (req.url === "/B" ? "second" : "first") +
        '"><button type="button" onclick="setTimeout(()=>fetch(location.pathname,{method:\'POST\'}),1350)">Publish</button></form>',
    );
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => site.close(r)));
  const open = async (p) =>
    (
      await f.exec(task, "browser_open", {
        url: "http://127.0.0.1:" + site.address().port + p,
      })
    ).pageId;
  const click = (id, target = "button") =>
    f.exec(task, "browser_action", {
      pageId: id,
      actions: [{ kind: "click", target, value: "" }],
    });
  const a = await open("/A");
  assert.equal((await click(a)).writeObservation.state, "unconfirmed");
  assert.equal(
    (await click(a)).writeObservation.state,
    "publication_already_submitted",
  );
  await click(await open("/B"));
  await new Promise((r) => setTimeout(r, 1600));
  assert.deepEqual(posted.sort(), ["/A", "/B"]);
  const dialog = await open("/confirm");
  assert.equal(
    (await click(dialog, "#start")).writeObservation.state,
    "unconfirmed",
  );
  assert.equal(
    (await click(dialog, "#confirm")).writeObservation.state,
    "responded",
  );
  assert.equal(
    (await click(dialog, "#confirm")).writeObservation.state,
    "publication_already_submitted",
  );
  assert.equal(posted.filter((p) => p === "/confirm").length, 1);
});

test("old runtime reports migrate by evidence without relabeling Bot-authored claims", (t) => {
  const f = controlFixture(t),
    task = f.root();
  f.store.patch("tasks", task.id, {
    knowledgeContext: {
      ...task.knowledgeContext,
      siteOrigin: "https://site.example",
    },
  });
  for (const [id, name, observed, source, expected] of [
    ["a", "web_search", "中文历史检索返回测速工具", "runtime", "external"],
    [
      "b",
      "web_read",
      "https://site.example/article HTTP 500",
      "runtime",
      "website",
    ],
    ["c", "web_read", "https://docs.example/a HTTP 403", "runtime", "external"],
    ["d", "browser_action", "locator.waitFor 超时", "runtime", "workflow"],
    ["e", "file_read", "权限已关闭", "runtime", "permission"],
    ["f", "web_read", "载入失败", "runtime", "unknown"],
    ["g", "web_search", "用户反馈", "bot", "software"],
  ]) {
    f.store.put("runtimeIssues", {
      id,
      taskId: task.id,
      rootId: task.id,
      botId: task.botId,
      source,
      count: 3,
      observed,
      title: "工具未取得预期结果：" + name,
      category: source === "bot" ? "software" : "website",
      lastSeenAt: new Date().toISOString(),
      expected,
    });
  }
  f.store.patch("settings", "global", { issueClassificationVersion: 0 });
  f.runtime.issues.migrate();
  f.runtime.issues.migrate();
  for (const item of f.runtime.issues.list({}).items) {
    assert.equal(item.category, item.expected, item.id);
    assert.equal(item.count, 3);
  }
  assert.equal(f.runtime.issues.list({ category: "external" }).total, 2);
});

test("workspace HTML renders real local assets, permits interaction, and isolates files, network and sessions", async (t) => {
  const f = controlFixture(t);
  const owner = f.runtime.saveBot({ id: f.bot.id, botKind: "main" });
  const workspaceId = owner.botWorkspaceId;
  const root = path.join(f.directory, "html-work");
  await f.runtime.botWorkspaces.setDirectory(workspaceId, root);
  const task = f.root(),
    dir = path.join(root, "app");
  await fs.mkdir(dir);
  await fs.mkdir(path.join(root, "private"));
  await fs.writeFile(
    path.join(root, "private", "outside.js"),
    'document.body.append("PRIVATE_JUNCTION")',
  );
  await fs.symlink(
    path.join(root, "private"),
    path.join(dir, "linked"),
    process.platform === "win32" ? "junction" : "dir",
  );
  let remoteReads = 0;
  const sink = http.createServer((_req, res) => {
    remoteReads++;
    res.end("external");
  });
  await new Promise((r) => sink.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => sink.close(r)));
  const external = "http://127.0.0.1:" + sink.address().port + "/tracking";
  await fs.writeFile(
    path.join(root, "secret.js"),
    'document.body.append("PRIVATE_SIBLING")',
  );
  await fs.writeFile(
    path.join(dir, "app.js"),
    'document.querySelector("button").onclick=()=>{localStorage.result=document.querySelector("input").value;document.querySelector("output").textContent=localStorage.result};document.querySelector("output").textContent=localStorage.result||"Ready";',
  );
  await fs.writeFile(
    path.join(dir, "index.html"),
    '<html><title>Offline app</title><body><input id=name><button>Write</button><output></output><script src="app.js"></script><script src="../secret.js"></script><script src="linked/outside.js"></script><img src="' +
      external +
      '"></body></html>',
  );
  const preview = (extra = {}) =>
    f.exec(task, "browser_preview_html", { path: "app/index.html", ...extra });
  const res = await preview({
    width: 390,
    actions: [
      { kind: "fill", target: "#name", value: "handed over" },
      { kind: "click", target: "button" },
      { kind: "reload" },
    ],
  });
  assert.equal(res.title, "Offline app", JSON.stringify(res));
  assert.equal(res.width, 390);
  assert.match(res.text, /handed over/);
  assert.doesNotMatch(res.text, /PRIVATE_SIBLING|PRIVATE_JUNCTION/);
  assert.equal(remoteReads, 0);
  assert.ok((await preview({ path: "../outside.html" })).error);
  const app = await serve(f.runtime, { port: 0 });
  t.after(() => app.close());
  const human = (a, body = {}, auth = true) =>
    fetch(app.url + "/api/workspace-html/" + a, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(auth ? { Authorization: "Bearer " + app.token } : {}),
      },
      body: JSON.stringify({ workspaceId, ...body }),
    });
  assert.equal((await human("list", {}, false)).status, 401);
  assert.deepEqual((await (await human("list")).json()).files, [
    "app/index.html",
  ]);
  const frame = await (
    await human("open", { path: "app/index.html", width: 390 })
  ).json();
  assert.match(frame.image, /^data:image\/jpeg;base64,/);
  assert.equal(frame.width, 390);
  const b = f.runtime.saveBot({ name: "B", botKind: "main" });
  await f.runtime.botWorkspaces.setDirectory(
    b.botWorkspaceId,
    path.join(f.directory, "other"),
  );
  assert.ok(
    !(
      await human("reload", {
        previewId: frame.previewId,
        workspaceId: b.botWorkspaceId,
      })
    ).ok,
  );
  assert.ok(
    (await human("click", { previewId: frame.previewId, x: 10, y: 12 })).ok,
  );
  assert.ok((await human("close", { previewId: frame.previewId })).ok);
  assert.ok(!(await human("reload", { previewId: frame.previewId })).ok);
  f.runtime.saveBot({ id: f.bot.id, permissions: { files: false } });
  assert.match((await preview()).error, /无权|文件权限/);
  assert.equal(remoteReads, 0);
});
