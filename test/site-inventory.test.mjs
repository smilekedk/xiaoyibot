import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { saveInventory, queryInventory } from "../server/site-inventory.mjs";
import { webReadContextView } from "../server/web-read-view.mjs";

test("a full sitemap is queried locally across all pages and kept compact in model context", (t) => {
  const f = controlFixture(t),
    root = f.root();
  const urls = Array.from({ length: 355 }, (_, i) =>
    ["en", "fr", "ja"].map(
      (l) => `https://cms-b.test/${l}/articles/topic-${i}`,
    ),
  ).flat();
  const result = {
    url: "https://cms-b.test/sitemap.xml",
    status: 200,
    contentHash: "abc",
    fullTextRef: "context:1",
  };
  const inventory = saveInventory(f.runtime, root, result, urls, "<urlset>");
  const query = queryInventory(f.runtime, root, {
    inventoryId: inventory.inventoryId,
    query: "topic-354",
  });
  assert.equal(query.results.length, 1);
  assert.deepEqual(query.results[0].urls, urls.slice(-3));
  assert.equal(query.urlCount, 1065);
  assert.equal(query.wholeSiteCoverageVerified, false);
  const text = urls.join("\n");
  const message = {
    _toolName: "web_read",
    _contextId: 2,
    content: JSON.stringify({
      ...result,
      inventory,
      text,
      totalCharacters: text.length,
    }),
  };
  const compact = webReadContextView(message, 6000);
  assert.ok(compact.content.length < 1200);
  assert.doesNotMatch(compact.content, /topic-354/);
  assert.match(compact.content, /web_inventory/);
  assert.throws(
    () =>
      queryInventory(f.runtime, f.root(), {
        inventoryId: inventory.inventoryId,
      }),
    /不属于/,
  );
  assert.throws(
    () =>
      queryInventory(
        f.runtime,
        { ...root, knowledgeContext: { siteOrigin: "https://other.test" } },
        { inventoryId: inventory.inventoryId },
      ),
    /不属于/,
  );
  const original = f.runtime.workspace;
  try {
    f.runtime.workspace += "-other";
    assert.throws(
      () =>
        queryInventory(f.runtime, root, { inventoryId: inventory.inventoryId }),
      /不属于/,
    );
  } finally {
    f.runtime.workspace = original;
  }
});

test("a sitemap index cannot masquerade as a complete article inventory; refreshed snapshots do not mutate old receipts", (t) => {
  const f = controlFixture(t),
    root = f.root();
  const result = {
    url: "https://cms-c.test/sitemap.xml",
    status: 200,
    contentHash: "v1",
  };
  const first = saveInventory(
    f.runtime,
    root,
    result,
    ["https://cms-c.test/part1.xml"],
    "<sitemapindex>",
  );
  assert.equal(first.sourceKind, "sitemapindex");
  assert.equal(first.wholeSiteCoverageVerified, false);
  const second = saveInventory(
    f.runtime,
    root,
    { ...result, contentHash: "v2" },
    ["https://cms-c.test/part1.xml", "https://cms-c.test/part2.xml"],
    "<sitemapindex>",
  );
  assert.notEqual(first.inventoryId, second.inventoryId);
  assert.equal(
    queryInventory(f.runtime, root, { inventoryId: first.inventoryId })
      .urlCount,
    1,
  );
});

test("compact research inventories retain observed URLs, version and pagination while full variants stay locally available", (t) => {
  const f = controlFixture(t),
    root = f.root();
  const urls = Array.from({ length: 51 }, (_, n) =>
    ["en", "fr", "ja", "de", "es", "zh-Hans", "ko"].map(
      (locale) => `https://different-cms.test/${locale}/stories/topic-${n}`,
    ),
  ).flat();
  const saved = saveInventory(
    f.runtime,
    root,
    {
      status: 200,
      url: "https://different-cms.test/sitemap.xml",
      contentHash: "snapshot-1",
    },
    urls,
    "<urlset>",
  );
  const research = {
    ...root,
    workContract: { kind: "research", research: { version: 1 } },
  };
  const first = queryInventory(f.runtime, research, {
    inventoryId: saved.inventoryId,
    limit: 50,
  });
  assert.equal(first.view, "compact");
  assert.equal(first.matchingPaths, 51);
  assert.equal(first.nextOffset, 50);
  assert.ok(
    first.results.every(
      (r) =>
        r.observedVariants === 7 &&
        r.urls.length === 1 &&
        urls.includes(r.urls[0]),
    ),
  );
  const full = queryInventory(f.runtime, research, {
    inventoryId: saved.inventoryId,
    limit: 50,
    view: "full",
  });
  assert.ok(full.results.every((r) => r.urls.length === 7));
  assert.equal(full.contentHash, first.contentHash);
  assert.ok(JSON.stringify(first).length < JSON.stringify(full).length * 0.6);
  const last = queryInventory(f.runtime, research, {
    inventoryId: saved.inventoryId,
    offset: first.nextOffset,
  });
  assert.equal(last.results.length, 1);
  assert.equal(last.nextOffset, null);
  assert.equal(last.wholeSiteCoverageVerified, false);
  assert.equal(
    f.store.calls(root.id).length,
    0,
    "all views use the same saved snapshot with no network",
  );
});
