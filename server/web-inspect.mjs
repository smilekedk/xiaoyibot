import { SaxesParser } from "saxes";
import { textOnly, sitemapLocations } from "./web-content.mjs";
import { sitemapIndex } from "./web-read-view.mjs";

const clean = (value) => textOnly(value || "").slice(0, 600);
const absolute = (value, base) => {
  try {
    const u = new URL(value, base);
    return ["http:", "https:"].includes(u.protocol) &&
      !u.username &&
      !u.password
      ? u.href
      : null;
  } catch {
    return null;
  }
};
function attributes(tag) {
  const result = {};
  for (const m of tag.matchAll(
    /\s+([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
  ))
    // Preserve complete URL attributes. Decode entities without trimming,
    // stripping text that looks like markup, or truncating a path/query.
    result[m[1].toLowerCase()] = (m[2] ?? m[3] ?? m[4] ?? "").replace(
      /&(?:amp|quot|apos|lt|gt);|&#(x[\da-f]+|\d+);/gi,
      (entity, number) => {
        if (!number)
          return (
            {
              "&amp;": "&",
              "&quot;": '"',
              "&apos;": "'",
              "&lt;": "<",
              "&gt;": ">",
            }[entity.toLowerCase()] || entity
          );
        const code =
          number[0].toLowerCase() === "x"
            ? parseInt(number.slice(1), 16)
            : Number(number);
        return code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : entity;
      },
    );
  return result;
}
export function inspectResponse(response, requestedUrl) {
  const { status, url, contentType, text } = response;
  const base = {
    requestedUrl,
    url,
    status,
    contentType,
    redirected: url !== requestedUrl,
  };
  if (!/html/i.test(contentType) && !/<(?:html|head|body)\b/i.test(text)) {
    if (
      /xml/i.test(contentType) ||
      /^\s*<\?xml|<urlset\b|<sitemapindex\b/i.test(text)
    ) {
      const primaryLocations = sitemapLocations(text);
      if (primaryLocations) {
        const index = sitemapIndex(primaryLocations, new URL(url).origin);
        return {
          ...base,
          kind: "xml",
          totalLocations: primaryLocations.length,
          locations: primaryLocations.slice(0, index ? 8 : 100),
          truncated: primaryLocations.length > (index ? 8 : 100),
          ...(index ? { sitemapIndex: index } : {}),
          ...(primaryLocations.length > 100
            ? {
                note: "locations 仅为预览。用 web_read 取得完整主 loc 索引及可续读引用后查重；图片 loc 和 hreflang 扩展不是额外文章。",
              }
            : {}),
        };
      }
      const locations = [];
      let inLoc = false,
        value = "";
      const parser = new SaxesParser({ xmlns: true });
      parser.on("opentag", (n) => {
        if (n.local === "loc") {
          inLoc = true;
          value = "";
        }
      });
      parser.on("text", (t) => {
        if (inLoc) value += t;
      });
      parser.on("cdata", (t) => {
        if (inLoc) value += t;
      });
      parser.on("closetag", (n) => {
        if (n.local === "loc") {
          const u = absolute(value.trim(), url);
          if (u) locations.push(u);
          inLoc = false;
        }
      });
      try {
        parser.write(text).close();
      } catch {
        return {
          ...base,
          error: "XML 内容无法解析",
          preview: text.slice(0, 300),
        };
      }
      return {
        ...base,
        kind: "xml",
        totalLocations: locations.length,
        locations: locations.slice(0, 100),
        truncated: locations.length > 100,
      };
    }
    return {
      ...base,
      kind: "text",
      content: text.slice(0, 3000),
      truncated: text.length > 3000,
    };
  }
  const html = text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(
      /<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
      "",
    );
  const tags = [
    ...html.matchAll(/<([a-z][\w:-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi),
  ].map((m) => ({ name: m[1].toLowerCase(), a: attributes(m[0]) }));
  const meta = (key) =>
    tags
      .filter((t) => t.name === "meta" && t.a.name?.toLowerCase() === key)
      .map((t) => t.a.content || "");
  const links = tags.filter((t) => t.name === "link");
  const baseUrl =
    absolute(tags.find((t) => t.name === "base")?.a.href || url, url) || url;
  const canonical = links
    .filter((t) => t.a.rel?.toLowerCase().split(/\s+/).includes("canonical"))
    .map((t) => ({
      raw: t.a.href || "",
      url: t.a.href ? absolute(t.a.href, baseUrl) : null,
    }));
  const titles = [
    ...html.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/gi),
  ].map((m) => textOnly(m[1]));
  const h1 = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/gi)].map((m) =>
    clean(m[1]),
  );
  const images = tags.filter((t) => t.name === "img");
  const missingAlt = images.filter((t) => !Object.hasOwn(t.a, "alt"));
  const outgoing = [
    ...new Set(
      tags
        .filter((t) => t.name === "a" && t.a.href)
        .map((t) => absolute(t.a.href, baseUrl))
        .filter(Boolean),
    ),
  ];
  return {
    ...base,
    kind: "html",
    title: (titles[0] || "").slice(0, 600),
    titleTruncated: (titles[0]?.length || 0) > 600,
    titles: titles.map((title) => title.slice(0, 600)),
    descriptions: meta("description"),
    canonical,
    robots: meta("robots"),
    lang: tags.find((t) => t.name === "html")?.a.lang || "",
    h1,
    hreflang: links
      .filter((t) => t.a.hreflang)
      .slice(0, 30)
      .map((t) => ({
        language: t.a.hreflang,
        url: absolute(t.a.href, baseUrl),
      })),
    images: {
      total: images.length,
      missingAlt: missingAlt.length,
      emptyAlt: images.filter((t) => t.a.alt === "").length,
      examples: missingAlt.slice(0, 8).map((t) => absolute(t.a.src, baseUrl)),
    },
    links: outgoing.slice(0, 30),
    totalLinks: outgoing.length,
    observations: [
      ...(!titles[0] ? ["响应 HTML 中未找到非空标题"] : []),
      ...(titles.length > 1 ? ["响应 HTML 含多个 title"] : []),
      ...(!h1.length ? ["响应 HTML 中未找到 H1"] : []),
      ...(canonical.length > 1 ? ["响应 HTML 含多个 canonical"] : []),
    ],
    limitation:
      "仅检查服务器返回的 HTML，未执行脚本；动态页面需 browser_read 核对。canonical、空 alt 和多个 H1 是否合理需结合用途判断；列出的链接未自动逐个访问。",
  };
}
export function inspectionSummary(pages) {
  const titles = new Map();
  for (const p of pages)
    if (p.kind === "html" && p.status === 200 && p.title && !p.titleTruncated)
      titles.set(p.title, [...(titles.get(p.title) || []), p.url]);
  return {
    pages,
    duplicateTitles: [...titles]
      .filter(([, urls]) => new Set(urls).size > 1)
      .map(([title, urls]) => ({ title, urls: [...new Set(urls)] })),
    note: "本批结果已返回，请先交付上述已核实结果及检查范围。错误或未检查项明确列为缺失；不要为了凑齐报告反复读取相同页面。此工具只发送 GET，不执行终端、修改本地文件或注入登录凭据。",
  };
}

// Keep every page's outcome visible together. Truncating the serialized batch
// after its first page makes the model reread JSON just to discover later 404s.
// The durable tool result remains complete; only the model-facing view changes.
export function inspectionContextView(message, limit = 16000) {
  if (message._toolName !== "web_inspect") return null;
  let data;
  try {
    data = JSON.parse(message.content);
  } catch {
    return null;
  }
  if (!Array.isArray(data.pages) || data.pages.length > 12) return null;
  const view = {
    ...data,
    pages: data.pages.map((page) => {
      const { links, hreflang, images, ...rest } = page;
      return {
        ...rest,
        ...(images
          ? {
              images: {
                total: images.total,
                missingAlt: images.missingAlt,
                emptyAlt: images.emptyAlt,
              },
            }
          : {}),
        ...(links ? { omittedLinkExamples: links.length } : {}),
        ...(hreflang ? { omittedHreflangEntries: hreflang.length } : {}),
      };
    }),
    detailsRef: `context:${message._contextId}`,
    detailsOmitted:
      "仅省略链接示例、hreflang 网址列表和缺少 alt 的图片示例；所有页面状态、错误、标题、canonical、robots、H1、检查限制均保留。仅需这些示例时回读 detailsRef；不必为核对 HTTP 状态回读或重新访问。",
  };
  const content = JSON.stringify(view);
  return content.length <= limit && content.length < message.content.length
    ? { ...message, content }
    : null;
}
