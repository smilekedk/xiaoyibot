import test from "node:test";
import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";
import { createHash } from "node:crypto";
import http from "node:http";
import { controlFixture } from "./control-fixture.mjs";
import {
  comparePublicationImage,
  optimizedImageSource,
} from "../server/publication-image.mjs";
const hash = (b) => createHash("sha256").update(b).digest("hex");
const original = createCanvas(160, 90),
  ctx = original.getContext("2d");
ctx.fillStyle = "#b07b45";
ctx.fillRect(0, 0, 160, 90);
ctx.fillStyle = "#e7dcba";
ctx.fillRect(20, 20, 90, 40);
const bytes = original.toBuffer("image/png"),
  jpeg = original.toBuffer("image/jpeg", 75);
const pageUrl = "https://site.example/en/article",
  imageUrl = "https://site.example/_next/image?url=%2Fcover.png&w=160&q=75";
const args = {
  imageUrl,
  pageUrl,
  image: { bytes },
  expectedHash: hash(bytes),
  hash,
  fetchImage: async () => ({ status: 200, bytes }),
};
test("verified same-site optimized covers compare actual original hash and displayed pixels without claiming byte identity", async () => {
  const result = await comparePublicationImage({
    ...args,
    remote: { status: 200, bytes: jpeg },
  });
  assert.equal(result.matches, true);
  assert.equal(result.method, "optimized_source_and_pixels");
  assert.equal(result.exactBytes, false);
  assert.equal(result.sourceSha256, hash(bytes));
  const exact = await comparePublicationImage({
    ...args,
    remote: { status: 200, bytes },
  });
  assert.equal(exact.method, "exact_bytes");
});
test("an optimizer URL cannot hide a different image, altered source or cross-origin reference", async () => {
  const wrong = createCanvas(160, 90),
    p = wrong.getContext("2d");
  p.fillStyle = "blue";
  p.fillRect(0, 0, 160, 90);
  assert.equal(
    (
      await comparePublicationImage({
        ...args,
        remote: { status: 200, bytes: wrong.toBuffer("image/png") },
      })
    ).matches,
    false,
  );
  assert.equal(
    (
      await comparePublicationImage({
        ...args,
        remote: { status: 200, bytes: jpeg },
        fetchImage: async () => ({ status: 200, bytes: jpeg }),
      })
    ).matches,
    false,
  );
  assert.equal(
    (
      await comparePublicationImage({
        ...args,
        remote: { status: 200, bytes: jpeg },
        referenceUrl: "https://site.example/other.png",
      })
    ).matches,
    false,
  );
  for (const url of [
    imageUrl.replace("%2Fcover.png", "https%3A%2F%2Fother.example%2Fa.png"),
    imageUrl.replace("w=160", "w=99999"),
    imageUrl + "&url=/other.png",
    imageUrl.replace("/_next/image", "/unknown"),
    imageUrl.replace("site.example", "other.example"),
  ])
    assert.equal(optimizedImageSource(url, pageUrl), null);
});

test("oversized raster headers are rejected before decoding optimized pixels", async () => {
  const oversized = Buffer.from(bytes);
  oversized.writeUInt32BE(100000, 16);
  const result = await comparePublicationImage({
    ...args,
    remote: { status: 200, bytes: oversized },
  });
  assert.equal(result.matches, false);
  assert.match(result.error, /bounded JPEG or PNG/);
});

test("public verification handles a sitemap above 2 MB and reuses a verified optimized cover across pages", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  let base,
    originalRequests = 0,
    optimizedRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/cover.png") {
      originalRequests++;
      res.setHeader("content-type", "image/png");
      return res.end(bytes);
    }
    if (req.url.startsWith("/_next/image?")) {
      optimizedRequests++;
      res.setHeader("content-type", "image/jpeg");
      return res.end(jpeg);
    }
    if (req.url === "/sitemap.xml") {
      res.setHeader("content-type", "text/xml");
      return res.end(
        `<urlset><!--${"x".repeat(2_100_000)}--><url><loc>${base}/one</loc></url><url><loc>${base}/two</loc></url></urlset>`,
      );
    }
    res.setHeader("content-type", "text/html");
    res.end(
      `<html><head><link rel="canonical" href="${base}${req.url}"></head><body><h1>Approved title</h1><main>Approved body<img id="cover" src="/_next/image?url=%2Fcover.png&amp;w=160&amp;q=75"></main></body></html>`,
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  base = `http://127.0.0.1:${server.address().port}`;
  f.store.patch("settings", "global", { allowLocalNetwork: true });
  const a = await f.exec(root, "file_write", {
    path: "draft.json",
    content: JSON.stringify({ title: "Approved title", body: "Approved body" }),
    expectedHash: "",
  });
  const result = await f.exec(root, "web_verify_publication", {
    pages: ["one", "two"].map((p) => ({
      url: base + "/" + p,
      path: a.path,
      sha256: a.sha256,
      contentSelector: "main",
      titlePointer: "/title",
      contentPointers: ["/body"],
      imageSelector: "#cover",
    })),
    image: { url: base + "/cover.png" },
    sitemapUrl: base + "/sitemap.xml",
  });
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.sitemap.total, 2);
  assert.equal(originalRequests, 1);
  assert.equal(optimizedRequests, 1);
  assert.equal(result.pages[0].cover.verification.exactBytes, false);
});
