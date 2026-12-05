import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=",
  "base64",
);
test("public proof discovers an absent content selector from complete ordered manuscript evidence across unrelated layouts, and refuses ambiguity", async (t) => {
  let origin,
    layout = "article",
    html = "";
  const body =
    "<p>First approved paragraph.</p><p>Second approved paragraph.</p>";
  const server = http.createServer((req, res) => {
    if (req.url === "/cover.png") {
      res.setHeader("content-type", "image/png");
      return res.end(png);
    }
    res.setHeader("content-type", "text/html;charset=utf-8");
    res.end(
      `<html lang="en"><head><link rel="canonical" href="${origin}/published"></head><body><h1>Approved title</h1>${html}<img id="cover" src="/cover.png" alt="Approved cover"></body></html>`,
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  origin = `http://127.0.0.1:${server.address().port}`;
  const f = controlFixture(t);
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const task = f.root();
  const file = await f.exec(task, "file_write", {
    path: "approved.json",
    expectedHash: "",
    content: JSON.stringify({
      title: "Approved title",
      body: ["First approved paragraph.", "Second approved paragraph."],
      note: "Checked against the original source.",
      alt: "Approved cover",
    }),
  });
  const args = {
    pages: [
      {
        url: origin + "/published",
        path: file.path,
        sha256: file.sha256,
        titlePointer: "/title",
        contentPointers: ["/body"],
        contentSelector: ".missing-old-selector",
        imageSelector: "#cover",
        altPointer: "/alt",
      },
    ],
    image: { url: origin + "/cover.png" },
  };
  for (const value of [
    `<article>${body}</article>`,
    `<section role="main">${body}</section>`,
    `<div itemprop="articleBody">${body}</div>`,
    `<main><article id="actual-body">${body}</article><aside>Unrelated recommendation</aside></main>`,
  ]) {
    html = value;
    const result = await f.exec(task, "web_verify_publication", args);
    assert.equal(result.passed, true, JSON.stringify(result));
    assert.ok(result.pages[0].selectorRecovery?.contentSelector);
    assert.equal(
      result.pages[0].selectorRecovery.requestedContentSelector,
      ".missing-old-selector",
    );
  }
  for (const [name, value] of [
    [
      "two distinct matches",
      `<article>${body}</article><article>${body}</article>`,
    ],
    [
      "reversed paragraphs",
      "<article><p>Second approved paragraph.</p><p>First approved paragraph.</p></article>",
    ],
    [
      "incomplete article",
      "<article><p>First approved paragraph.</p></article>",
    ],
    ["hidden content", `<article hidden>${body}</article>`],
    [
      "hidden nested copy",
      `<article><div style="display: none">${body}</div></article>`,
    ],
    ["navigation containing a copy", `<nav><article>${body}</article></nav>`],
    [
      "sidebar copy inside article",
      `<article><aside>${body}</aside></article>`,
    ],
    [
      "collapsed copy",
      `<article><details><summary>Excerpt</summary>${body}</details></article>`,
    ],
  ]) {
    layout = name;
    html = value;
    const result = await f.exec(task, "web_verify_publication", args);
    assert.equal(result.passed, false, layout);
    assert.ok(result.pages[0].error, layout);
  }
  html = `<main id="complete"><p>Checked against the original source.</p><article>${body}</article></main>`;
  const metadata = structuredClone(args);
  metadata.pages[0].metadataPointers = ["/note"];
  const complete = await f.exec(task, "web_verify_publication", metadata);
  assert.equal(complete.passed, true, JSON.stringify(complete));
  assert.equal(
    complete.pages[0].selectorRecovery.contentSelector,
    "#complete",
    "Recovery must include independently positioned metadata as well as body text",
  );
  html = `<article id="requested">Wrong body</article><article>${body}</article>`;
  const explicit = structuredClone(args);
  explicit.pages[0].contentSelector = "#requested";
  const wrong = await f.exec(task, "web_verify_publication", explicit);
  assert.equal(
    wrong.passed,
    false,
    "An existing explicit container is never silently replaced",
  );
  assert.equal(wrong.pages[0].selectorRecovery, undefined);
  html = `<article>${body}</article>`;
  const stale = structuredClone(args);
  stale.pages[0].sha256 = "0".repeat(64);
  assert.equal(
    (await f.exec(task, "web_verify_publication", stale)).passed,
    false,
  );
  const alt = structuredClone(args);
  alt.pages[0].altPointer = "/title";
  assert.equal(
    (await f.exec(task, "web_verify_publication", alt)).passed,
    false,
    "Container recovery must still verify the exact cover description",
  );
  const broad = structuredClone(args);
  broad.pages[0].contentSelector = "article";
  html = `<article>${body}</article><article>Other story</article>`;
  const ambiguous = await f.exec(task, "web_verify_publication", broad);
  assert.equal(
    ambiguous.passed,
    false,
    "A nonunique explicit selector is not silently narrowed",
  );
  assert.equal(ambiguous.pages[0].observation.contentCandidates.length, 2);
  html = `<article>${body}</article>`;
  const titleInBody = structuredClone(args);
  titleInBody.pages[0].contentPointers = ["/title", "/body"];
  const separateTitle = await f.exec(
    task,
    "web_verify_publication",
    titleInBody,
  );
  assert.equal(separateTitle.passed, true, JSON.stringify(separateTitle));
  assert.equal(separateTitle.pages[0].titleMatches, true);
  assert.equal(separateTitle.pages[0].titleCheckedSeparately, true);
  // An actual wrong headline or missing body must not pass this normalization.
  titleInBody.pages[0].titlePointer = "/alt";
  titleInBody.pages[0].contentPointers = ["/alt", "/body"];
  assert.equal(
    (await f.exec(task, "web_verify_publication", titleInBody)).passed,
    false,
  );
  titleInBody.pages[0].titlePointer = "/title";
  titleInBody.pages[0].contentPointers = ["/title"];
  assert.equal(
    (await f.exec(task, "web_verify_publication", titleInBody)).passed,
    false,
  );
});
