import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { controlFixture } from "./control-fixture.mjs";
import { reviewSourceEvidence } from "../server/content-reviews.mjs";
import { pageContent } from "../server/web-content.mjs";

async function siteFixture(t) {
  const body =
    "Primary source states that the named character appeared in the play. ".repeat(
      8,
    );
  const site = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/missing") res.statusCode = 404;
    res.end(
      `<html><nav>${Array.from({ length: 100 }, (_, i) => `<a href="/nav/${i}">Navigation</a>`).join("")}</nav><main><article class="mw-parser-output"><p>${body}</p>${Array.from({ length: 45 }, (_, i) => `<a href="/chapter/${i}?a=1&amp;b=2">Chapter ${i}</a>`).join("")}<a href="javascript:alert(1)">Unsafe</a><a href="https://user:pass@example.org/">Credentials</a></article></main></html>`,
    );
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    site.closeAllConnections();
    return new Promise((resolve) => site.close(resolve));
  });
  return { origin: `http://127.0.0.1:${site.address().port}`, body };
}

test("keyword reads preserve real content links and archive the complete bounded link table", async (t) => {
  const f = controlFixture(t),
    site = await siteFixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const task = f.root();
  const result = await f.exec(task, "web_read", {
    url: site.origin + "/source",
    findAll: ["Primary"],
  });
  assert.equal(result.linkCount, 45);
  assert.equal(result.links.length, 16);
  assert.equal(result.links[0].url, site.origin + "/chapter/0?a=1&b=2");
  assert(!JSON.stringify(result.links).includes("/nav/"));
  assert(!JSON.stringify(result).includes("user:pass"));
  const chapter = await f.exec(task, "history_read", {
    ref: result.linksRef,
    findAll: ["Chapter 37"],
  });
  assert.match(chapter.results[0].matches[0].excerpt, /chapter\/37\?a=1&b=2/);
  assert.match(
    (await f.exec(f.root(), "history_read", { ref: result.linksRef })).error,
    /无权/,
  );
  const direct = await f.exec(task, "web_read", {
    url: site.origin + "/source",
    findAll: ["Chapter 37"],
  });
  assert.equal(direct.links.length, 1);
  assert.equal(direct.links[0].title, "Chapter 37");
  const failure = await f.exec(task, "web_read", {
    url: site.origin + "/missing",
  });
  assert.equal(failure.status, 404);
  assert.match(failure.error, /404/);
  assert.equal(failure.links, undefined);
  assert(JSON.stringify(failure).length < 1600);
  const raw = await f.exec(task, "history_read", { ref: failure.fullTextRef });
  assert.match(raw.content, /Primary source/);
});

test("source links retain single-quoted attributes and filter unsafe schemes", () => {
  const content = pageContent(
    `<article>${"text ".repeat(25)}<a href='/real?a=1&amp;b=2'><b>Actual</b> chapter</a><a href='data:text/html,bad'>bad</a></article>`,
    "text/html",
    "https://example.org/book",
  );
  assert.deepEqual(content.links, [
    { title: "Actual chapter", url: "https://example.org/real?a=1&b=2" },
  ]);
});

test("normal formal review hands off only observed sources cited by the exact submitted draft", async (t) => {
  const f = controlFixture(t),
    site = await siteFixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  f.runtime.saveBot({ id: f.bot.id, teamManagement: "enabled" });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "发布一篇文章",
    siteOrigin: "https://site.test",
  });
  const reviewer = await f.exec(root, "create_bot", {
    name: "独立审核",
    keywords: ["审核"],
  });
  const writer = await f.exec(root, "spawn_agent", {
    name: "作者",
    role: "写作",
    task: "交付 article.json",
  });
  const child = f.store.get("tasks", writer.taskId);
  const source = await f.exec(child, "web_read", {
    url: site.origin + "/source",
    findAll: ["named character"],
  });
  await f.exec(root, "web_read", { url: site.origin + "/unrelated" });
  const other = f.root();
  await f.exec(other, "web_read", { url: site.origin + "/source" });
  const draft = await f.exec(child, "file_write", {
    path: "article.json",
    expectedHash: "",
    content: JSON.stringify({
      slug: "new",
      en: { body: "actual draft" },
      sources: ["Primary | " + site.origin + "/source"],
    }),
  });
  assert(draft.sha256, JSON.stringify(draft));
  const delivered = await f.exec(child, "submit_work", {
    content:
      "已经写入 article.json 稿件，来源来自实际网页读取记录，可以开始独立审核。",
    finishTask: true,
  });
  assert(!delivered.error, JSON.stringify(delivered));
  // executeCall tests the tool boundary; the runtime loop commits final status.
  f.store.patch("tasks", child.id, {
    status: "completed",
    result: "已写入稿件",
  });
  const requested = await f.exec(root, "request_content_review", {
    reviewerId: reviewer.botId,
    files: [{ path: "article.json", sha256: draft.sha256 }],
    criteria: "核对三语与关键事实",
  });
  assert(requested.requestId, JSON.stringify(requested));
  const request = f.store.get("contentReviewRequests", requested.requestId);
  assert.equal(request.sourceEvidence?.length, 1);
  assert.equal(request.sourceEvidence[0].ref, source.fullTextRef);
  assert.equal(request.sourceEvidence[0].sourceTaskId, child.id);
  assert.match(request.sourceEvidence[0].excerpt, /named character/);
  const reviewTask = f.store.get("tasks", requested.taskId);
  assert.match(reviewTask.goal, /网页资料，按原文独立判断/);
  const full = await f.exec(reviewTask, "history_read", {
    ref: source.fullTextRef,
  });
  assert.match(full.content, /Primary source/);
  assert.equal(request.status, "pending");
  assert.equal(f.store.all("contentReviews").length, 0);
  assert.deepEqual(
    reviewSourceEvidence(
      f.runtime,
      root,
      [{ path: "article.json", sha256: "stale" }],
      reviewTask.inputArtifacts,
      [site.origin + "/source"],
    ),
    [],
  );
  const crossing = reviewTask.inputArtifacts.map((a) => ({
    ...a,
    taskId: other.id,
  }));
  assert.deepEqual(
    reviewSourceEvidence(f.runtime, root, request.files, crossing, [
      site.origin + "/source",
    ]),
    [],
  );
});
