import { SaxesParser } from "saxes";
import { parseHTML } from "linkedom";
import { isIP } from "node:net";
import { privateAddress } from "./network.mjs";

export function textOnly(html) {
  return String(html)
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(
      /&(?:nbsp|amp|lt|gt|quot|apos);/g,
      (s) =>
        ({
          "&nbsp;": " ",
          "&amp;": "&",
          "&lt;": "<",
          "&gt;": ">",
          "&quot;": '"',
          "&apos;": "'",
        })[s],
    )
    .replace(/&#(x[\da-f]+|\d+);/gi, (all, n) => {
      const code =
        n[0].toLowerCase() === "x" ? parseInt(n.slice(1), 16) : Number(n);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    })
    .replace(/\s+/g, " ")
    .trim();
}
export function parseSearchRss(xml) {
  const items = [];
  let item = null,
    field = null;
  const parser = new SaxesParser();
  parser.on("opentag", (node) => {
    if (node.name === "item") item = {};
    if (item && ["title", "link", "description"].includes(node.name))
      field = node.name;
  });
  const append = (value) => {
    if (item && field) item[field] = (item[field] || "") + value;
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", (node) => {
    if (node.name === "item") {
      items.push({
        title: textOnly(item.title || "").slice(0, 180),
        url: (item.link || "").trim(),
        excerpt: textOnly(item.description || "").slice(0, 800),
      });
      item = null;
    }
    if (node.name === field) field = null;
  });
  try {
    parser.write(xml).close();
  } catch {
    return [];
  }
  return items;
}
const hostMatches = (host, target) =>
  host === target || host.endsWith(`.${target}`);
export function searchQuality(query, items, allowedDomains = [], count = 10) {
  const sites = [...query.matchAll(/(?:^|\s)site:([^\s]+)/gi)].flatMap((m) => {
    try {
      return [new URL(`https://${m[1]}`).hostname.toLowerCase()];
    } catch {
      return [];
    }
  });
  let excludedByPolicy = 0,
    excludedByQuery = 0;
  const results = items.filter((item) => {
    let url;
    try {
      url = new URL(item.url);
    } catch {
      excludedByPolicy++;
      return false;
    }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      (isIP(host) && privateAddress(host)) ||
      (allowedDomains.length &&
        !allowedDomains.some((d) => hostMatches(host, d)))
    ) {
      excludedByPolicy++;
      return false;
    }
    if (sites.length && !sites.some((d) => hostMatches(host, d))) {
      excludedByQuery++;
      return false;
    }
    return true;
  });
  const keywords =
    query
      .toLowerCase()
      .replace(/(?:site|lang|after|before):\S+/g, "")
      .match(/[\p{Script=Han}]{2,}|[a-z]{3,}/gu) || [];
  const ignored = new Set([
    "the",
    "and",
    "for",
    "with",
    "from",
    "site",
    "wikipedia",
    "wikisource",
    "原文",
    "来源",
    "百科",
  ]);
  const terms = keywords
    .filter((k) => !ignored.has(k))
    .flatMap((k) =>
      /\p{Script=Han}/u.test(k)
        ? Array.from({ length: k.length - 1 }, (_, i) => k.slice(i, i + 2))
        : [k],
    );
  const uniqueTerms = [...new Set(terms)];
  const quoted = [...query.toLowerCase().matchAll(/"([^"]+)"|“([^”]+)”/g)]
    .map((m) => (m[1] || m[2]).trim())
    .filter(Boolean);
  const minHits =
    uniqueTerms.length >= 3 && uniqueTerms.every((k) => /^[a-z]+$/.test(k))
      ? 2
      : 1;
  const filterByTopic = uniqueTerms.length > 0 || quoted.length > 0;
  const relevant = results.filter((item) => {
    const text =
      `${item.title || ""} ${item.snippet || ""} ${item.summary || ""} ${item.excerpt || ""}`.toLowerCase();
    const words = new Set(text.match(/[a-z0-9]+/g));
    if (
      quoted.some((phrase) =>
        /^[a-z0-9]+$/.test(phrase)
          ? !words.has(phrase)
          : !text.includes(phrase),
      )
    )
      return false;
    const hits = uniqueTerms.filter((term) =>
      /^[a-z]+$/.test(term) ? words.has(term) : text.includes(term),
    );
    return hits.length >= minHits || quoted.length > 0;
  });
  const qualityWarning =
    results.length && filterByTopic && relevant.length === 0
      ? "搜索结果可能跑题，标题和摘要与题目关键词匹配不足，已过滤。请调整关键词或使用已知原文地址。"
      : !results.length && excludedByQuery
        ? "搜索服务未遵守 site: 范围，无关站点已过滤；当前没有可用结果。"
        : null;
  return {
    results: (filterByTopic ? relevant : results).slice(0, count),
    excludedByPolicy,
    excludedByQuery,
    ...(filterByTopic && results.length > relevant.length
      ? { excludedByRelevance: results.length - relevant.length }
      : {}),
    ...(qualityWarning ? { qualityWarning } : {}),
  };
}

// Exclude image:loc, hreflang alternates and extension metadata from the
// primary URL inventory. Callers archive the original XML separately.
export function sitemapLocations(xml) {
  if (!/<(?:[\w.-]+:)?(?:urlset|sitemapindex)\b/i.test(xml.slice(0, 1500)))
    return null;
  const parser = new SaxesParser({ xmlns: true }),
    stack = [],
    locations = [];
  let namespace = "",
    parent = "",
    part = null;
  parser.on("opentag", (node) => {
    if (!stack.length) {
      if (
        !["urlset", "sitemapindex"].includes(node.local) ||
        (node.uri && node.uri !== "http://www.sitemaps.org/schemas/sitemap/0.9")
      )
        throw Error("not-sitemap");
      namespace = node.uri;
      parent = node.local === "urlset" ? "url" : "sitemap";
    }
    if (
      stack.length === 2 &&
      stack[1] === parent &&
      node.local === "loc" &&
      node.uri === namespace
    )
      part = "";
    stack.push(node.uri === namespace ? node.local : null);
  });
  const append = (v) => {
    if (part !== null) part += v;
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    if (stack.length === 3 && stack.at(-1) === "loc" && part !== null) {
      const value = part.trim();
      if (/^https?:\/\//i.test(value)) locations.push(value);
      part = null;
    }
    stack.pop();
  });
  try {
    parser.write(xml).close();
  } catch {
    return null;
  }
  return locations.length ? locations : null;
}

// A query explicitly restricted to one Wikimedia edition can use its public
// full-text index directly. The caller still applies its network policy.
export async function searchWikiSite(query, domains, count, read) {
  const filters = query.match(/(?:^|\s)site:\S+/gi) || [];
  if (filters.length !== 1 || /(?:^|\s)(?:after|before|lang):/i.test(query))
    return null;
  const host = filters[0].trim().slice(5).toLowerCase();
  if (
    !/^[a-z][a-z0-9-]{0,15}\.(?:wikisource|wikipedia)\.org$/.test(host) ||
    (domains?.length &&
      !domains.some((d) => host === d || host.endsWith("." + d)))
  )
    return null;
  const terms = query.replace(filters[0], " ").trim();
  if (!terms || terms.length > 300) return null;
  const url = new URL("https://" + host + "/w/api.php");
  url.search = new URLSearchParams({
    action: "query",
    list: "search",
    format: "json",
    formatversion: "2",
    srnamespace: "0",
    srsearch: terms,
    srlimit: String(count),
  });
  const response = await read(url);
  if (response.status !== 200) return null;
  const items = JSON.parse(response.text)?.query?.search;
  if (!Array.isArray(items)) return null;
  const found = items
    .filter((x) => typeof x.title === "string" && x.title && x.ns === 0)
    .map((x) => ({
      title: x.title.slice(0, 180),
      url:
        url.origin +
        "/wiki/" +
        encodeURIComponent(x.title.replaceAll(" ", "_")).replaceAll("%2F", "/"),
      snippet: textOnly(
        String(x.snippet || "").replace(/<\/?span\b[^>]*>/gi, ""),
      ).slice(0, 350),
    }));
  return {
    provider: "mediawiki",
    query,
    status: 200,
    ...searchQuality(query, found, domains, count),
  };
}

// Switch indexes within the same read-only tool call. Every result is still
// evaluated against the original query, including quoted phrases and site:.
export async function alternateSearch(
  primary,
  query,
  domains = [],
  count,
  read,
  checkpoint,
  triedWiki = false,
) {
  if (
    primary.results.length ||
    !query.trim() ||
    /(?:^|\s)(?:after|before|lang):/i.test(query)
  )
    return primary;
  const allowed = (host) =>
    !domains.length || domains.some((d) => hostMatches(host, d));
  const attempts = [{ provider: primary.provider, accepted: 0 }];
  const sites = [...query.matchAll(/(?:^|\s)site:(\S+)/gi)].map((m) =>
    m[1].toLowerCase(),
  );
  const literary =
    /原文|诗|詩|文言|古典|维基文库|維基文庫|classical|\bpoem\b/i.test(query);
  const language = /[\u3040-\u30ff]/u.test(query)
    ? "ja"
    : /\p{Script=Han}/u.test(query)
      ? "zh"
      : "en";
  const wikiHost = sites.length
    ? sites.length === 1 &&
      /^[a-z][a-z0-9-]{0,15}\.(?:wikisource|wikipedia)\.org$/.test(sites[0]) &&
      sites[0]
    : language + (literary ? ".wikisource.org" : ".wikipedia.org");
  const wiki = async () => {
    if (!wikiHost || triedWiki || !allowed(wikiHost)) return null;
    // Search for a short subject rather than requiring every word of an
    // editorial brief to occur in the index. Retain all exact-phrase checks.
    const terms = query.replace(/(?:^|\s)site:\S+/gi, " ").trim();
    const phrase = terms.match(/"[^"]+"|“[^”]+”/u)?.[0];
    const key = phrase
      ? phrase.replace(/[“”]/g, '"')
      : terms
          .split(/\s+/)
          .filter((w) => !/^(?:原文|来源|原典|维基文库|wikisource)$/i.test(w))
          .slice(0, language === "zh" ? 2 : 3)
          .join(" ");
    const result = await searchWikiSite(
      "site:" + wikiHost + " " + key,
      domains,
      count,
      read,
    );
    return (
      result && {
        ...result,
        ...searchQuality(query, result.results, domains, count),
        query,
        sourceHost: wikiHost,
      }
    );
  };
  const duck = async () => {
    const url = new URL("https://html.duckduckgo.com/html/");
    if (!allowed(url.hostname)) return null;
    url.searchParams.set("q", query);
    const response = await read(url);
    const found = [];
    if (response.status === 200) {
      const { document } = parseHTML(response.text);
      for (const row of document.querySelectorAll(".result")) {
        const a = row.querySelector(".result__a[href]");
        if (!a || row.classList.contains("result--ad")) continue;
        let href;
        try {
          const link = new URL(a.getAttribute("href"), url);
          href =
            hostMatches(link.hostname, "duckduckgo.com") &&
            link.pathname === "/l/"
              ? link.searchParams.get("uddg")
              : link.href;
        } catch {
          continue;
        }
        if (href)
          found.push({
            title: a.textContent.trim().slice(0, 180),
            url: href,
            snippet: (row.querySelector(".result__snippet")?.textContent || "")
              .trim()
              .slice(0, 350),
          });
      }
    }
    return {
      provider: "duckduckgo",
      query,
      status: response.status,
      ...searchQuality(query, found, domains, count),
    };
  };
  const sources =
    literary || (sites.length && wikiHost)
      ? [
          ["mediawiki", wiki],
          ["duckduckgo", duck],
        ]
      : [
          ["duckduckgo", duck],
          ["mediawiki", wiki],
        ];
  for (const [provider, search] of sources) {
    checkpoint?.(true);
    let result;
    try {
      result = await search();
    } catch {
      checkpoint?.(true);
      attempts.push({ provider, accepted: 0, unavailable: true });
      continue;
    }
    if (!result) continue;
    attempts.push({ provider, accepted: result.results.length });
    if (result.results.length)
      return {
        ...result,
        attempts,
        switchedFrom: primary.provider,
        note: "首选索引未返回符合原查询的资料，已自动更换来源。请读取原网页核实。",
      };
  }
  return {
    ...primary,
    attempts,
    qualityWarning:
      primary.qualityWarning || "可用搜索来源均未找到符合查询范围的资料。",
  };
}

// Select by document ownership before length. Parser-output classes also occur
// inside coordinate indicators, navigation and other non-article widgets.
export function pageContent(html, contentType = "", baseUrl) {
  if (
    !/html/i.test(contentType) &&
    !/<(?:html|body|main|article)\b/i.test(html)
  )
    return {
      text: html,
      extraction: "text",
      extractionVersion: 3,
      evidence: {
        usable: Boolean(html.trim()),
        reason: html.trim() ? "text-response" : "empty",
        claimAccuracyVerified: false,
      },
    };
  const clean = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  const extracted = (fragment, extraction) => {
    const body = textOnly(fragment);
    const headings = [
      document.querySelector("title")?.textContent,
      document.querySelector("h1")?.textContent,
    ]
      .filter(Boolean)
      .map((s) => s.trim());
    const heading = headings.join(" ");
    const challenge =
      !document.querySelector('article,[itemprop="articleBody"]') &&
      headings.some((h) =>
        /^(?:just a moment[. …!]*|attention required[! .]*|access denied[! .]*|verify (?:you are|that you are) human[! .]*|checking your browser[. …]*|security (?:check|verification)|人机验证|安全验证|访问受限|禁止访问)$/i.test(
          h,
        ),
      );
    const login =
      Boolean(document.querySelector('input[type="password"]')) &&
      (/^(?:sign in|log ?in|登录|登入)/i.test(heading) ||
        (extraction === "page-text" && body.length < 1000));
    const reason = !body
      ? "empty"
      : challenge
        ? "verification-page"
        : login
          ? "login-page"
          : "extracted-content";
    const result = {
      text: body,
      extraction,
      extractionVersion: 3,
      evidence: {
        usable: reason === "extracted-content",
        reason,
        claimAccuracyVerified: false,
      },
    };
    if (!baseUrl) return result;
    const { document: fragmentDocument } = parseHTML(fragment);
    const links = new Map();
    for (const element of fragmentDocument.querySelectorAll("a[href]")) {
      if (links.size >= 80) break;
      const title = element.textContent.replace(/\s+/g, " ").trim();
      if (!title) continue;
      try {
        const url = new URL(element.getAttribute("href"), baseUrl);
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password
        )
          continue;
        links.set(url.href, { title: title.slice(0, 150), url: url.href });
      } catch {
        // Keep only resolvable links actually present in the content container.
      }
    }
    return { ...result, links: [...links.values()] };
  };
  const { document } = parseHTML(clean);
  const auxiliary =
    'nav,aside,[role="navigation"],[role="complementary"],[role="dialog"],[role="banner"],[role="contentinfo"],[role="menu"],[role="toolbar"],.mw-indicators,[id^="mw-indicator-"],.coordinates,.geo-default,.mw-editsection';
  const candidates = [
    ...document.querySelectorAll(
      '.mw-parser-output,main,article,[role="main"],[itemprop="articleBody"],#mw-content-text',
    ),
  ]
    .filter((node) => !node.closest(auxiliary))
    .slice(0, 128)
    .map((node) => {
      const copy = node.cloneNode(true);
      for (const extra of copy.querySelectorAll(auxiliary)) extra.remove();
      const text = textOnly(copy.innerHTML);
      if (!text.trim()) return null;
      const parser = node.classList.contains("mw-parser-output");
      const inBody = Boolean(
        node.closest('#mw-content-text,article,[itemprop="articleBody"]'),
      );
      const inMain = Boolean(node.closest('main,[role="main"]'));
      const ownership =
        node.getAttribute("itemprop") === "articleBody"
          ? 100
          : parser && inBody
            ? 95
            : parser && inMain
              ? 90
              : node.localName === "article"
                ? 85
                : node.id === "mw-content-text"
                  ? 80
                  : inMain
                    ? 70
                    : parser
                      ? 50
                      : 40;
      const linked = [...copy.querySelectorAll("a")].reduce(
        (n, a) => n + textOnly(a.innerHTML).length,
        0,
      );
      return {
        fragment: copy.innerHTML,
        extraction: parser ? "article-content" : node.localName,
        score:
          ownership +
          Math.min(12, Math.log2(text.length + 1)) -
          Math.min(25, (25 * linked) / text.length),
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
  if (candidates.length)
    return extracted(candidates[0].fragment, candidates[0].extraction);
  return extracted(clean, "page-text");
}
