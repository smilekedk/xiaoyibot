import { jsonPointer } from "./structured-text.mjs";
import { textStatistics, textMatches } from "./text-statistics.mjs";

// Bound the serialized envelope, never split escaped JSON. Truncated fields
// retain their actual decoded offsets for an exact continuation.
export function readJsonFields(
  document,
  pointers,
  limit = 16000,
  startOffset = 0,
  options = {},
) {
  if (options.findAll && pointers.length * options.findAll.length > 40)
    throw new Error(
      "一次最多查找 40 个“字段×片段”组合，请缩小需要定位的字段或片段；已有全文无需重读。",
    );
  const sections = [],
    missingPointers = [],
    alternatives = new Set();
  for (const pointer of new Set(pointers)) {
    let value;
    try {
      value = jsonPointer(document, pointer);
    } catch (error) {
      if (!["MISSING_POINTER", "INVALID_POINTER"].includes(error.code))
        throw error;
      missingPointers.push(pointer);
      for (const candidate of error.alternatives) {
        if (alternatives.size < 24) alternatives.add(candidate);
      }
      continue;
    }
    const content =
      typeof value === "string" ? value : JSON.stringify(value, null, 2);
    const offset = Math.min(startOffset, content.length);
    sections.push({
      pointer,
      content: options.statisticsOnly ? "" : content.slice(offset),
      totalCharacters: content.length,
      statistics: textStatistics(content),
      offset,
      nextOffset: null,
      hasMore: false,
      ...(options.statisticsOnly ? { contentOmitted: true } : {}),
      ...(options.findAll
        ? { matches: textMatches(content, options.findAll) }
        : {}),
    });
  }
  const cap = Math.min(14500, Math.max(1200, limit));
  while (JSON.stringify(compactFieldStatistics(sections)).length > cap) {
    const biggest = sections.reduce((a, b) =>
      a.content.length >= b.content.length ? a : b,
    );
    if (!biggest.content.length) break;
    biggest.content = biggest.content.slice(
      0,
      Math.floor(biggest.content.length * 0.75),
    );
    biggest.nextOffset = biggest.offset + biggest.content.length;
    biggest.hasMore = true;
  }
  return {
    sections,
    statisticsScope:
      "各字段 statistics 统计完整原文；字符按 Unicode 计数，拉丁词含数字及词内撇号、连字符。offset/nextOffset 为该字段解码后的 UTF-16 下标。",
    selectedPointers: sections.map((s) => s.pointer),
    ...(missingPointers.length
      ? {
          missingPointers,
          availablePointers: [...alternatives],
          ...(sections.length
            ? { partial: true }
            : {
                error:
                  "本次所选字段均未命中。请按 availablePointers 调整字段路径；根节点使用空字符串。",
              }),
        }
      : {}),
    note: "已返回的完整字段不必重读。只补查 missingPointers 中的必需字段，可参考 availablePointers。截断字段按 nextOffset 续读。",
  };
}

// The durable result retains all per-field statistics. The model only needs
// the counting convention once and the complete counts for each field.
export function compactFieldStatistics(sections) {
  return sections.map((section) => {
    if (!section.statistics?.countingRule) return section;
    const { countingRule, ...counts } = section.statistics;
    return { ...section, statistics: counts };
  });
}
