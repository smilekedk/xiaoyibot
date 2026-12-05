// A failed public check is a comparison against the signed manuscript, not
// another editorial review. Return only the fields that need attention.
export function publicationDifferences(pages, sitemap) {
  const differences = [];
  for (const page of pages) {
    if (page.passed) continue;
    const source = {
      url: page.url,
      path: page.sourcePath,
      sha256: page.sourceSha256,
      language: page.edition,
    };
    const add = (field, detail = {}) =>
      differences.push({ ...source, field, ...detail });
    if (page.error) {
      add("page", { error: page.error });
      continue;
    }
    if (page.status !== 200) add("http", { status: page.status });
    if (!page.titleMatches) add("title", { pointer: page.titlePointer });
    for (const missing of page.missing || []) add("content", missing);
    for (const link of page.links || [])
      if (!link.matched) add("source_link", link);
    if (!page.cover?.matches) add("cover", { actualUrl: page.cover?.url });
    if (page.cover?.altMatches === false)
      add("cover_alt", {
        pointer: page.cover.altPointer,
        expected: page.cover.expectedAlt,
        actual: page.cover.alt,
      });
    try {
      if (
        !page.canonical ||
        new URL(page.canonical, page.url).href !== page.url
      )
        add("canonical", { actual: page.canonical });
    } catch {
      add("canonical", { actual: page.canonical });
    }
    if (page.noindex) add("indexing", { noindex: true });
  }
  if (sitemap && (sitemap.status !== 200 || sitemap.missing?.length))
    differences.push({
      field: "sitemap",
      status: sitemap.status,
      missing: sitemap.missing,
      error: sitemap.error,
    });
  return differences;
}
