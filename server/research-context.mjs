// Complete observation exchanges become receipts even before a checkpoint.
// Unadopted older pages keep an explicitly partial original-text preview and
// local full-text references; requested history reads stay exact. A committed
// draft permits replacing its covered pages with the facts AND pending repairs.
// No raw record is edited, and the newest/incomplete exchange stays untouched.
// Only payload fields are shortened. Outcome, pagination and provenance stay
// outside the preview, and every omitted byte has an immutable envelope ref.
// In particular, a find result, search listing or HTTP JSON is not page text.
function observationView(name, result, ref) {
  if (name === "history_read" || name === "file_read") return result;
  const view = { ...result },
    omitted = {};
  const shorten = (key, limit) => {
    const value = view[key];
    if (value === undefined || JSON.stringify(value).length <= limit) return;
    omitted[key] = {
      ref,
      pointer: `/${key}`,
      characters: JSON.stringify(value).length,
    };
    if (typeof value === "string") view[key] = value.slice(0, limit);
    else
      view[key] = {
        preview: JSON.stringify(value).slice(0, limit),
        partial: true,
      };
  };
  if (["web_read", "web_search"].includes(name)) {
    if (
      Array.isArray(result.results) &&
      JSON.stringify(result.results).length > 1000
    ) {
      omitted.results = {
        ref,
        pointer: "/results",
        items: result.results.length,
      };
      view.results = result.results.slice(0, 6).map((item) => {
        if (!item || typeof item !== "object") return item;
        if (Array.isArray(item.matches))
          return {
            find: item.find,
            returnedMatches: item.matches.length,
            nextOffset: item.nextOffset,
            matches: item.matches.slice(0, 1).map((m) => ({
              offset: m.offset,
              excerpt: String(m.excerpt || "").slice(0, 240),
              partial: true,
            })),
          };
        return {
          title: item.title,
          url: item.url,
          snippet:
            typeof item.snippet === "string"
              ? item.snippet.slice(0, 160)
              : undefined,
          partial: true,
        };
      });
    }
    if (
      Array.isArray(result.links) &&
      JSON.stringify(result.links).length > 600
    ) {
      omitted.links = { ref, pointer: "/links", items: result.links.length };
      view.links = result.links.slice(0, 3);
    }
  }
  if (name === "http_request") {
    // Both representations of a JSON response commonly contain the same body.
    // Keep one preview, while retaining distinct references for each original.
    for (const key of ["json", "body", "text", "content", "headers"])
      shorten(key, key === "headers" ? 400 : 1000);
    if (
      omitted.content &&
      typeof view.content === "string" &&
      Number.isSafeInteger(result.offset) &&
      Number.isSafeInteger(result.totalChars)
    )
      view.nextOffset =
        result.offset + view.content.length < result.totalChars
          ? result.offset + view.content.length
          : null;
  }
  if (Object.keys(omitted).length)
    view.contextProjection = {
      partial: true,
      originalResultRef: ref,
      omitted,
      note: "旧查询的部分预览；原始回执按 ref 用 history_read 回读。网页原文引用使用 fullTextRef；预览不代表核实、查重通过或完整分页。",
    };
  return view;
}

export function researchReceiptViews(protocol, record) {
  if (!record || record.state === "requirements_changed") return protocol;
  const groups = [];
  for (const m of protocol) {
    if (m.role !== "tool" || !groups.length) groups.push([]);
    groups.at(-1).push(m);
  }
  const last = groups.findLastIndex(
    (g) => g[0].role === "assistant" && g[0].tool_calls?.length,
  );
  const observation =
    /^(?:web_(?:read|search|inventory|inspect)|http_request|history_(?:read|search)|file_(?:read|list)|research_checkpoint|context_checkpoint)$/;
  const inventoryVersions = new Map();
  const inventoryRows = new Map();
  const oldPageView = (result) => {
    if (
      result.error ||
      result.evidence?.usable === false ||
      !(result.status === 200 || result.fetchSucceeded === true) ||
      !/^context:\d+$/.test(result.fullTextRef || "") ||
      typeof result.text !== "string" ||
      result.text.length <= 1600 ||
      result.inventory ||
      /sitemap/.test(result.extraction || "")
    )
      return result;
    // This response was already presented in full in an earlier request. Keep
    // a source locator, not another copy of every old page. No source is marked
    // checked or adopted here; its immutable local body remains accessible.
    return {
      ...result,
      text: result.text.slice(0, 1600),
      truncated: true,
      nextOffset: 1600,
      contextPreview: {
        start: 0,
        end: 1600,
        fullTextRef: result.fullTextRef,
        previouslyReturnedCharacters: result.text.length,
        adopted: false,
        note: "旧网页的部分原文预览，不是事实摘要或已核实结论；需要其余原文时用 history_read 读取本地 fullTextRef，无需重新联网。",
      },
    };
  };
  const inventoryKeys = [
    "inventoryId",
    "sourceUrl",
    "contentHash",
    "recordedAt",
    "sourceKind",
    "sourceComplete",
    "wholeSiteCoverageVerified",
    "urlCount",
    "note",
  ];
  const compactInventory = (result, ref, definitions, introducedRows) => {
    if (!result.inventoryId || !result.contentHash || result.error)
      return result;
    const metadata = Object.fromEntries(
      inventoryKeys
        .filter((k) => result[k] !== undefined)
        .map((k) => [k, result[k]]),
    );
    const key = JSON.stringify(metadata);
    let version = inventoryVersions.get(key);
    if (!version) {
      version = `index:${ref}`;
      inventoryVersions.set(key, version);
      definitions[version] = metadata;
    }
    let archivedUrls = false;
    const compactRows =
      Array.isArray(result.results) &&
      JSON.stringify(result.results).length > 1600;
    const rows = Array.isArray(result.results)
      ? result.results.map((row, i) => {
          const rowKey = JSON.stringify([key, row]);
          const first = inventoryRows.get(rowKey);
          if (first) return { sameAs: first };
          inventoryRows.set(rowKey, `${ref}#results/${i}`);
          introducedRows.push(rowKey);
          // Compact inventory rows often repeat origin+path as a full URL.
          // Keep every hit path and variant/count field, without that second
          // representation. Nonredundant URLs and unknown row shapes stay exact.
          if (
            compactRows &&
            row?.urls?.length === 1 &&
            typeof row.path === "string"
          ) {
            try {
              if (row.urls[0] === new URL(result.sourceUrl).origin + row.path) {
                const { urls, ...fields } = row;
                archivedUrls = true;
                return fields;
              }
            } catch {
              /* An unknown origin cannot reconstruct a row URL. */
            }
          }
          return row;
        })
      : undefined;
    return {
      indexVersion: version,
      ...Object.fromEntries(
        Object.entries(result).filter(([k]) => !inventoryKeys.includes(k)),
      ),
      ...(rows
        ? {
            results: rows,
            rowReferences:
              "sameAs 指向本请求之前已展示的相同版本索引行；不代表正文已读或查重通过。",
          }
        : {}),
      ...(archivedUrls
        ? {
            rowUrls: {
              origin: new URL(result.sourceUrl).origin,
              detailsRef: ref,
              note: "未重复列出等于 origin + path 的唯一 URL；所有命中路径、语种变体数与分页仍保留。",
            },
          }
        : {}),
    };
  };
  return groups.flatMap((group, index) => {
    const [assistant, ...results] = group,
      calls = assistant.tool_calls;
    if (
      index >= last ||
      !calls?.length ||
      results.length !== calls.length ||
      new Set(calls.map((c) => c.id)).size !== calls.length ||
      new Set(results.map((m) => m.tool_call_id)).size !== calls.length ||
      results.some((m) => m.role !== "tool" || !m._contextId) ||
      calls.some(
        (c) =>
          !observation.test(c.function.name) ||
          !results.some((m) => m.tool_call_id === c.id),
      )
    )
      return group;
    const covered =
      record.coveredThrough &&
      results.every((m) => m._contextId <= record.coveredThrough);
    const definitions = {},
      introducedRows = [];
    const receipts = results.map((m) => {
      const call = calls.find((c) => c.id === m.tool_call_id);
      let args = {},
        result;
      try {
        args = JSON.parse(call.function.arguments);
        result = JSON.parse(m.content);
      } catch {
        return null;
      }
      if (
        !args ||
        typeof args !== "object" ||
        Array.isArray(args) ||
        !result ||
        typeof result !== "object" ||
        Array.isArray(result)
      )
        return null;
      // An HTTP write is an operation, not a research observation. Do not
      // summarize away its request body, effect or uncertain outcome here.
      if (
        call.function.name === "http_request" &&
        (!["GET", "HEAD"].includes(
          String(args.method || "GET").toUpperCase(),
        ) ||
          args.body)
      )
        return null;
      const out = { tool: call.function.name, ref: `context:${m._contextId}` };
      if (!covered)
        return {
          ...out,
          args,
          result:
            call.function.name === "web_inventory"
              ? compactInventory(result, out.ref, definitions, introducedRows)
              : call.function.name === "web_read"
                ? observationView(
                    call.function.name,
                    oldPageView(result),
                    out.ref,
                  )
                : observationView(call.function.name, result, out.ref),
        };
      for (const key of ["url", "path", "query", "offset", "limit", "ref"])
        if (args[key] !== undefined)
          out[key === "ref" ? "inputRef" : key] = args[key];
      if (result && typeof result === "object" && !Array.isArray(result))
        for (const key of [
          "error",
          "status",
          "contentHash",
          "sha256",
          "fullTextRef",
          "historyRef",
          "sourceUrl",
          "nextOffset",
          "totalCharacters",
          "inventoryId",
          "sourceKind",
          "matchingPaths",
          "sourceComplete",
          "wholeSiteCoverageVerified",
          "extraction",
          "extractionVersion",
          "revision",
          "state",
          "blockers",
        ])
          if (result[key] !== undefined) out[key] = result[key];
      if (Array.isArray(result?.results))
        out.returnedItems = result.results.length;
      return out;
    });
    if (receipts.some((r) => !r)) {
      // A failed batch must not leave references to an inventory definition
      // that was never emitted. Later exchanges may establish it afresh.
      for (const [key, ref] of inventoryVersions)
        if (Object.hasOwn(definitions, ref)) inventoryVersions.delete(key);
      for (const key of introducedRows) inventoryRows.delete(key);
      return group;
    }
    return [
      {
        role: "assistant",
        _contextId: assistant._contextId,
        _completedExchange: true,
        content:
          (covered
            ? "研究检查点之前的工具记录（采用的事实、原文片段与未解决项见当前研究材料；其他原文可按引用回读，不代表已经核实）："
            : "已完成的研究查询（旧网页可能仅显示原文预览，完整资料保留在本地引用；索引按版本引用，零命中不是无重复证明）：") +
          JSON.stringify({
            ...(Object.keys(definitions).length
              ? { inventories: definitions }
              : {}),
            ...(assistant.content ? { comment: assistant.content } : {}),
            receipts,
          }),
      },
    ];
  });
}
