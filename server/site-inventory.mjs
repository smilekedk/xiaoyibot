import { createHash } from "node:crypto";
import { sameDirectory } from "./workspace.mjs";

const sum = (s) => createHash("sha256").update(s).digest("hex");
export function saveInventory(runtime, task, result, locations, xml) {
  if (result.status !== 200 || !locations.length || locations.length > 10000)
    return;
  const kind = /<(?:[\w.-]+:)?sitemapindex\b/i.test(xml.slice(0, 1500))
    ? "sitemapindex"
    : "urlset";
  const origin = new URL(result.url).origin;
  const urls = [...new Set(locations)];
  const id =
    "inventory_" +
    sum(
      JSON.stringify([
        task.rootId,
        runtime.workspace,
        result.url,
        result.contentHash,
      ]),
    );
  const record = {
    id,
    rootId: task.rootId,
    taskId: task.id,
    workspace: runtime.workspace,
    siteOrigin: task.knowledgeContext?.siteOrigin || null,
    origin,
    url: result.url,
    kind,
    urls,
    contentHash: result.contentHash,
    ref: result.sitemapIndexRef || result.fullTextRef,
    recordedAt: new Date().toISOString(),
  };
  runtime.store.put("siteInventories", record);
  return {
    inventoryId: id,
    sourceKind: kind,
    urlCount: urls.length,
    sourceComplete: true,
    wholeSiteCoverageVerified: false,
    note:
      kind === "sitemapindex"
        ? "这是子地图清单，尚未读取其中的子地图，不能当作完整文章目录。"
        : "本地图的全部网址已保存，可用 web_inventory 在本地按关键词查询；预览截断不影响已保存范围。单份 sitemap 不保证覆盖全站，路径查重不能代替相近文章的内容比较。",
  };
}

export function queryInventory(runtime, task, args) {
  const inventory = runtime.store.get("siteInventories", args.inventoryId);
  if (
    !inventory ||
    inventory.rootId !== task.rootId ||
    inventory.siteOrigin !== (task.knowledgeContext?.siteOrigin || null) ||
    !sameDirectory(inventory.workspace, runtime.workspace)
  )
    throw new Error("该网站索引不属于当前任务、网站和工作区。");
  const words = String(args.query || "")
    .normalize("NFKC")
    .toLowerCase()
    .split(/[\s,，/]+/)
    .filter(Boolean);
  const groups = new Map();
  for (const href of inventory.urls) {
    let url;
    try {
      url = new URL(href);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password)
      continue;
    let text;
    try {
      text = decodeURIComponent(url.pathname).toLowerCase();
    } catch {
      text = url.pathname.toLowerCase();
    }
    const matches = words.filter((w) => text.includes(w)).length;
    if (words.length && !matches) continue;
    // Group only observed alternatives; do not invent multilingual URLs.
    const key =
      url.origin +
      url.pathname.replace(/^\/[a-z]{2}(?:-[a-z0-9]{2,8})?(?=\/)/i, "") +
      url.search;
    const row = groups.get(key) || {
      path: url.pathname,
      urls: [],
      matchingTerms: matches,
    };
    row.urls.push(href);
    groups.set(key, row);
  }
  const rows = [...groups.values()].sort(
    (a, b) => b.matchingTerms - a.matchingTerms || a.path.localeCompare(b.path),
  );
  const offset = args.offset || 0,
    end = Math.min(rows.length, offset + (args.limit || 20));
  const view =
    args.view ||
    (task.workContract?.research?.version === 1 ? "compact" : "full");
  return {
    inventoryId: inventory.id,
    sourceUrl: inventory.url,
    contentHash: inventory.contentHash,
    recordedAt: inventory.recordedAt,
    sourceKind: inventory.kind,
    sourceComplete: true,
    wholeSiteCoverageVerified: false,
    urlCount: inventory.urls.length,
    matchingPaths: rows.length,
    query: args.query || "",
    view,
    results: rows.slice(offset, end).map((row) =>
      view === "compact"
        ? {
            path: row.path,
            urls: row.urls.slice(0, 1),
            observedVariants: row.urls.length,
            matchingTerms: row.matchingTerms,
          }
        : row,
    ),
    offset,
    nextOffset: end < rows.length ? end : null,
    historyRef: inventory.ref,
    cached: true,
    note: "查询的是本任务已读取地图的完整快照，不发生网络请求。仅按网址匹配，零结果不能单独证明没有同题；需要时换关键词或读取相近旧文。目录无需重新逐页遍历；检查发布后的新内容请重新 web_read 获取新地图版本。",
  };
}
