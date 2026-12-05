import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import { executionReceipts } from "../server/context-receipts.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=",
  "base64",
);

test("a corrected single-article task still verifies the whole manuscript and alt; a verified locale alias is retained in the receipt", async (t) => {
  const f = controlFixture(t);
  let base,
    mode = "wrong_alt";
  const server = http.createServer((req, res) => {
    if (req.url === "/cover.png") {
      res.setHeader("content-type", "image/png");
      return res.end(png);
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(
      `<html lang="zh-Hans"><head><link rel="canonical" href="${base}${req.url}"></head><body><h1>已审核的新稿</h1><article><p>开头。</p>${mode === "missing_body" ? "" : "<p>必须核验的全文。</p>"}${mode === "missing_source" ? "" : '<a href="https://source.example/entry">原文来源</a>'}<img id="cover" src="/cover.png" alt="${mode === "wrong_alt" ? "旧图说明" : "本篇插图说明"}"></article></body></html>`,
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  base = `http://127.0.0.1:${server.address().port}`;
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    siteOrigin: base,
    goal: "发布一篇新文章，公开页面核验通过后直接交付链接。",
  });
  const draft = await f.exec(root, "file_write", {
    path: "approved.json",
    expectedHash: "",
    content: JSON.stringify({
      slug: "new-story",
      zh: {
        title: "已审核的新稿",
        body: ["开头。", "必须核验的全文。"],
        alt: "本篇插图说明",
      },
      sources: ["原文来源 | https://source.example/entry"],
    }),
  });
  f.store.patch("tasks", root.id, {
    steering: [{ content: "请同时说明遇到的问题。" }],
    publicationSubmissions: {
      submission: { origin: base, slug: "new-story", state: "network_error" },
    },
  });
  const args = {
    pages: [
      {
        url: base + "/zh/stories/new-story",
        language: "zh-Hans",
        path: draft.path,
        sha256: draft.sha256,
        titlePointer: "/zh/title",
        contentPointers: ["/zh/body/0"],
        contentSelector: "article",
        imageSelector: "#cover",
        // The model omitted alt and sources and supplied only a body excerpt.
      },
    ],
    image: { url: base + "/cover.png" },
  };
  const interrupted = await f.exec(root, "web_verify_publication", args);
  assert.equal(interrupted.interrupted_by_user, true);
  f.runtime.contexts.append(
    root.id,
    [{ role: "user", content: "用户补充/纠正：请同时说明遇到的问题。" }],
    { steering: [] },
  );
  let result = await f.exec(root, "web_verify_publication", args);
  assert.equal(result.passed, false, JSON.stringify(result));
  assert.equal(result.pages[0].cover.altMatches, false);
  assert.deepEqual(
    result.differences.map((d) => d.field),
    ["cover_alt"],
  );
  assert.equal(result.differences[0].pointer, "/zh/alt");
  assert.equal(result.differences[0].path, draft.path);
  assert.equal(result.differences[0].expected, "本篇插图说明");
  assert.equal(result.differences[0].actual, "旧图说明");
  for (let i = 0; i < 2; i++) {
    await f.exec(root, "file_list", { path: "." });
    result = await f.exec(root, "web_verify_publication", args);
  }
  assert.equal(f.store.get("tasks", root.id).flow.publicationCheck.repeats, 3);
  assert.throws(
    () => f.runtime.flow.guard(f.store.get("tasks", root.id)),
    (e) => e.status === "paused" && /相同差异/.test(e.detail.error),
  );
  const issues = f.store
    .all("runtimeIssues")
    .filter((i) => i.title === "公开页面与审核稿存在差异");
  assert.equal(issues.length, 1);
  assert.equal(issues[0].count, 3);
  assert.equal(issues[0].category, "workflow");
  assert.match(issues[0].observed, /\/zh\/alt/);
  assert.equal(issues[0].evidenceRefs.length, 3);
  await f.restart();
  assert.throws(
    () => f.runtime.flow.guard(f.store.get("tasks", root.id)),
    (e) => e.status === "paused",
  );
  assert.equal(
    f.store.get("tasks", root.id).publicationSubmissions.submission
      .verifiedPublicUrls,
    undefined,
  );
  mode = "missing_body";
  result = await f.exec(root, "web_verify_publication", args);
  assert.equal(
    f.store.get("tasks", root.id).flow.publicationCheck.repeats,
    1,
    "Changed evidence starts a new comparison sequence",
  );
  assert.equal(result.passed, false, JSON.stringify(result));
  assert.ok(result.pages[0].missing.some((p) => p.pointer === "/zh/body"));
  mode = "missing_source";
  result = await f.exec(root, "web_verify_publication", args);
  assert.equal(result.passed, false, JSON.stringify(result));
  mode = "correct";
  result = await f.exec(root, "web_verify_publication", args);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.deepEqual(result.differences, []);
  assert.equal(f.store.get("tasks", root.id).flow.publicationCheck, null);
  assert.equal(result.pages[0].cover.altMatches, true);
  const receipt = f.store.get("tasks", root.id).publicationSubmissions
    .submission;
  assert.deepEqual(receipt.verifiedPublicUrls, [args.pages[0].url]);
  assert.equal(
    receipt.state,
    "network_error",
    "observed public proof must not rewrite the original uncertain write result",
  );
  assert.equal(
    f.store.get("tasks", root.id).status,
    "queued",
    "a user correction still prevents automatic task completion",
  );
});

test("old public verification receipts retain every repair pointer while dropping successful source and pixel payloads", () => {
  const pages = Array.from({ length: 7 }, (_, i) => ({
    url: `https://example.test/l${i}/story`,
    passed: false,
    sourcePath: `l${i}.json`,
    sourceSha256: String(i).repeat(64),
    links: Array.from({ length: 8 }, (_, j) => ({
      pointer: "/sources",
      title: "Long already verified title ".repeat(40),
      url: `https://source.example/${j}`,
      matched: true,
    })),
    cover: {
      matches: true,
      altMatches: false,
      verification: {
        method: "optimized_source_and_pixels",
        sourceSha256: "f".repeat(64),
      },
    },
  }));
  const differences = pages.map((p, i) => ({
    url: p.url,
    path: p.sourcePath,
    sha256: p.sourceSha256,
    field: "cover_alt",
    pointer: `/l${i}/alt`,
    expected: `signed description ${i}`,
    actual: `different description ${i}`,
  }));
  const exchanges = Array.from({ length: 4 }, (_, i) => [
    {
      role: "assistant",
      _contextId: i * 2 + 1,
      content: null,
      tool_calls: [
        {
          id: `c${i}`,
          type: "function",
          function: {
            name: "web_verify_publication",
            arguments: JSON.stringify({
              pages: pages.map((p) => ({
                url: p.url,
                path: p.sourcePath,
                sha256: p.sourceSha256,
              })),
            }),
          },
        },
      ],
    },
    {
      role: "tool",
      _contextId: i * 2 + 2,
      _toolName: "web_verify_publication",
      tool_call_id: `c${i}`,
      content: JSON.stringify({
        passed: false,
        pages,
        differences,
        note: "只处理差异，不重新发布。",
      }),
    },
  ]).flat();
  const original = JSON.stringify(exchanges),
    projected = JSON.stringify(
      executionReceipts(exchanges, 0, undefined, true),
    );
  assert.ok(
    projected.length < original.length / 3,
    `${projected.length}/${original.length}`,
  );
  for (let i = 0; i < 7; i++) assert.ok(projected.includes(`/l${i}/alt`));
  assert.equal(
    JSON.stringify(exchanges),
    original,
    "Projection cannot mutate the audit archive",
  );
  const current = exchanges.slice(-2);
  current[0] = {
    ...current[0],
    reasoning_content: "Preserve the provider reasoning field",
  };
  const wire = executionReceipts(current, 2, undefined, true);
  assert.deepEqual(wire[0], current[0]);
  assert.equal(wire[1].tool_call_id, current[1].tool_call_id);
  const receipt = JSON.parse(wire[1].content);
  assert.deepEqual(receipt.differences, differences);
  assert.equal(receipt.pages.length, 7);
  assert.equal(receipt.pages[0].matchedSourceLinks, 8);
  assert.ok(wire[1].content.length < current[1].content.length / 3);
  assert.deepEqual(
    executionReceipts(current, 2, undefined, false, true),
    current,
    "Writer/reviewer evidence is untouched",
  );
});
