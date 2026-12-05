// Deterministic local counts, with no shell, filesystem or network access.
function count(text, pattern) {
  let total = 0;
  while (pattern.exec(text)) total++;
  return total;
}

export function textStatistics(text, { countFrom, countUntil } = {}) {
  const from = countFrom ? text.indexOf(countFrom) : 0;
  if (from === -1) throw new Error("统计起点没有匹配正文中的文字");
  const until = countUntil
    ? text.indexOf(countUntil, from + (countFrom?.length || 0))
    : text.length;
  if (until === -1) throw new Error("统计终点没有匹配正文中的文字");
  const selected = text.slice(from, until);
  return {
    from,
    until,
    characters: selected.length - count(selected, /[\u{10000}-\u{10ffff}]/gu),
    latinWords: count(
      selected,
      /[\p{Script=Latin}\p{N}]+(?:['’\-][\p{Script=Latin}\p{N}]+)*/gu,
    ),
    hanCharacters: count(selected, /\p{Script=Han}/gu),
    lines: selected ? 1 + count(selected, /\r\n|\r|\n/g) : 0,
    markdownHeadings: count(selected, /^\s{0,3}#{1,6}\s+\S/gm),
    paragraphs: selected.trim()
      ? selected.trim().split(/(?:\r?\n)[\t ]*(?:\r?\n)+/).length
      : 0,
    countingRule:
      "按实际传入文本统计；英文及数字连续片段计词，词内连字符和撇号不拆分；汉字按 Unicode Han 计数。标题、引文和来源需要先从正文中分离。",
  };
}

// Literal search only. No regular expressions or executable expressions.
export function textMatches(text, needles = []) {
  return [...new Set(needles)].map((needle) => {
    if (typeof needle !== "string" || !needle || needle.length > 200)
      throw new Error("查找文本应为 1–200 字符的原文片段。");
    const offsets = [];
    let count = 0,
      at = 0;
    while ((at = text.indexOf(needle, at)) !== -1) {
      if (offsets.length < 20) offsets.push(at);
      count++;
      at += needle.length;
    }
    return { text: needle, count, offsets, truncated: count > offsets.length };
  });
}
