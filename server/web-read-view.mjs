// Public XML inventories can be larger than an ordinary article. This is
// still bounded, GET-only and subject to the same network/redirect checks.
export function publicReadOptions(url) {
  return {
    maxBytes: /\.xml$/i.test(new URL(url).pathname) ? 8_000_000 : 2_000_000,
  };
}

// Express an exact multilingual URL list once. A group contains the actual
// observed leading segments and suffixes, never inferred translation URLs.
export function sitemapIndex(locations, origin) {
  if (locations.length < 18 || locations.length > 10000) return;
  const paths = new Map();
  for (const location of locations) {
    let u;
    try {
      u = new URL(location);
    } catch {
      return;
    }
    if (u.origin !== origin || u.username || u.password) return;
    const local = u.pathname.match(/^\/([a-z]{2}(?:-[a-z0-9]{2,8})?)(\/.*)$/i);
    const suffix = (local ? local[2] : u.pathname) + u.search + u.hash;
    const prefixes = paths.get(suffix) || new Set();
    prefixes.add(local ? "/" + local[1] : "");
    paths.set(suffix, prefixes);
  }
  if (paths.size > 2000 || paths.size > locations.length * 0.8) return;
  const groups = new Map();
  for (const [suffix, prefixes] of paths) {
    const key = JSON.stringify([...prefixes].sort());
    if (!groups.has(key))
      groups.set(key, { prefixes: JSON.parse(key), paths: [] });
    groups.get(key).paths.push(suffix);
  }
  const grouped = [...groups.values()];
  return JSON.stringify(grouped).length < 50000
    ? { origin, groups: grouped }
    : undefined;
}

// A web_read receipt already has a separately archived, decoded body. Keep
// that reference and its offsets instead of paging a nested JSON envelope.
export function webReadContextView(message, limit) {
  if (message._toolName !== "web_read") return;
  let data;
  try {
    data = JSON.parse(message.content);
  } catch {
    return;
  }
  if (
    typeof data.text !== "string" ||
    !/^context:\d+$/.test(data.fullTextRef || "") ||
    !Number.isInteger(data.totalCharacters) ||
    data.totalCharacters < data.text.length
  )
    return;
  const view = {
    ...data,
    historyRef: data.fullTextRef,
    metadataRef: `context:${message._contextId}`,
    offset: 0,
    note: "正文续读使用 fullTextRef 和 nextOffset；链接等原始元数据使用 metadataRef，二者偏移不能混用。",
  };
  if (data.inventory?.inventoryId)
    return {
      ...message,
      content: JSON.stringify({
        url: data.url,
        status: data.status,
        contentHash: data.contentHash,
        inventory: data.inventory,
        sitemapIndexRef: data.sitemapIndexRef,
        fullTextRef: data.fullTextRef,
        rawLocationsRef: data.rawLocationsRef,
        sourceXmlRef: data.sourceXmlRef,
        metadataRef: view.metadataRef,
        note: "完整清单已保存。直接 web_inventory(inventoryId, query=候选题材的路径关键词) 查询相近条目；需要内容比较时只读相近旧文，不从第 1 页重新遍历文章目录。此处省略的是清单正文，不是未取得索引。",
      }),
    };
  if (
    data.sitemapIndex &&
    JSON.stringify(data.sitemapIndex).length + 750 < limit
  ) {
    return {
      ...message,
      content: JSON.stringify({
        url: data.url,
        status: data.status,
        extraction: data.extraction,
        locationCount: data.locationCount,
        contentHash: data.contentHash,
        sitemapIndex: data.sitemapIndex,
        sitemapIndexRef: data.sitemapIndexRef,
        fullTextRef: data.fullTextRef,
        rawLocationsRef: data.rawLocationsRef,
        sourceXmlRef: data.sourceXmlRef,
        metadataRef: view.metadataRef,
        note: "完整 loc 清单按实际路径合并。每组的 origin + prefix + path 都是已观察的网址。新题去重先核对这里的路径，用 history_read(sitemapIndexRef, find) 查路径；需逐字匹配完整网址时读取 rawLocationsRef，无需重复读取 XML 或其他文章。",
      }),
    };
  }
  if (data.sitemapIndex && /^context:\d+$/.test(data.sitemapIndexRef || "")) {
    const inventory = JSON.stringify(data.sitemapIndex);
    const out = {
      url: data.url,
      status: data.status,
      extraction: data.extraction,
      locationCount: data.locationCount,
      sitemapIndexRef: data.sitemapIndexRef,
      indexPreview: inventory.slice(0, Math.max(0, limit - 1000)),
      indexTotalCharacters: inventory.length,
      indexOffset: 0,
      indexNextOffset: null,
      fullTextRef: data.fullTextRef,
      rawLocationsRef: data.rawLocationsRef,
      sourceXmlRef: data.sourceXmlRef,
      note: "此处索引预览不完整，不能据此断言没有旧题。用 history_read(sitemapIndexRef, offset=indexNextOffset) 续读紧凑路径索引；核对相近题材的真实旧文。无需重新下载 XML，也不要逐个重复读取所有语种。",
    };
    const update = () => {
      out.indexNextOffset =
        out.indexPreview.length < inventory.length
          ? out.indexPreview.length
          : null;
    };
    update();
    while (out.indexPreview.length && JSON.stringify(out).length > limit) {
      out.indexPreview = out.indexPreview.slice(
        0,
        Math.floor(out.indexPreview.length * 0.8),
      );
      update();
    }
    return { ...message, content: JSON.stringify(out) };
  }
  if (Array.isArray(data.links)) {
    view.linkCount = Math.max(data.linkCount || 0, data.links.length);
    view.links = data.links.slice(0, 8);
  }
  const update = () => {
    view.nextOffset =
      view.text.length < data.totalCharacters ? view.text.length : null;
    view.truncated = view.nextOffset !== null;
    if (Array.isArray(data.links))
      view.omittedLinks = view.linkCount - view.links.length;
  };
  update();
  while (JSON.stringify(view).length > limit && view.links?.length) {
    view.links.pop();
    update();
  }
  while (JSON.stringify(view).length > limit && view.text.length) {
    view.text = view.text.slice(0, Math.floor(view.text.length * 0.8));
    update();
  }
  // Unusually large metadata still retains the real text reference. Its
  // archived receipt remains available; it never masquerades as body text.
  if (JSON.stringify(view).length > limit) {
    return {
      ...message,
      content: JSON.stringify({
        status: data.status,
        provider: data.provider,
        error: data.error ? String(data.error).slice(0, 400) : undefined,
        metadataTruncated: true,
        metadataRef: view.metadataRef,
        fullTextRef: data.fullTextRef,
        historyRef: data.fullTextRef,
        contentHash: data.contentHash,
        text: "",
        totalCharacters: data.totalCharacters,
        offset: 0,
        nextOffset: data.totalCharacters ? 0 : null,
        truncated: Boolean(data.totalCharacters),
        note: view.note,
      }),
    };
  }
  return { ...message, content: JSON.stringify(view) };
}
