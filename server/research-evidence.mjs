// Match typography without rewriting the source. Never fold punctuation,
// numbers, simplified/traditional characters, or spaces between Latin words.
const cjk =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function layoutView(value) {
  const chars = [],
    starts = [],
    ends = [];
  let lastChar = "";
  for (let i = 0; i < value.length;) {
    if (/\s/u.test(value[i])) {
      const start = i;
      while (i < value.length && /\s/u.test(value[i])) i++;
      const before = lastChar,
        after = String.fromCodePoint(value.codePointAt(i) || 0);
      if (
        chars.length &&
        i < value.length &&
        !cjk.test(before) &&
        !cjk.test(after)
      ) {
        chars.push(" ");
        starts.push(start);
        ends.push(i);
      }
    } else {
      const char = String.fromCodePoint(value.codePointAt(i));
      for (const unit of char.split("")) {
        chars.push(unit);
        starts.push(i);
        ends.push(i + char.length);
      }
      i += char.length;
      lastChar = char;
    }
  }
  return { text: chars.join(""), starts, ends };
}

export function sourceQuoteSpan(content, quote) {
  if (typeof quote !== "string" || !quote.trim()) return null;
  const exact = content.indexOf(quote);
  if (exact >= 0)
    return { start: exact, end: exact + quote.length, quote, match: "exact" };
  const source = layoutView(content),
    needle = layoutView(quote).text;
  const offset = needle ? source.text.indexOf(needle) : -1;
  if (offset < 0) return null;
  // A layout-only match must have one unambiguous position in the archived body.
  if (source.text.indexOf(needle, offset + 1) >= 0) return null;
  const start = source.starts[offset],
    end = source.ends[offset + needle.length - 1];
  return {
    start,
    end,
    quote: content.slice(start, end),
    match: "layout-whitespace",
  };
}

export function sourceRepairExcerpt(content, quote) {
  // This is a repair hint, never accepted evidence. Use a shared literal anchor
  // so the model can copy the actual local text instead of fetching it again.
  let found = -1;
  for (let size = Math.min(24, quote.length); size >= 6 && found < 0; size--) {
    for (let i = 0; i <= quote.length - size; i++) {
      const candidate = quote.slice(i, i + size);
      if (!candidate.trim()) continue;
      found = content.indexOf(candidate);
      if (found >= 0) break;
    }
  }
  const start = Math.max(0, found - 60),
    end = Math.min(
      content.length,
      start + Math.min(900, Math.max(300, quote.length + 140)),
    );
  return {
    start,
    end,
    text: content.slice(start, end),
    matchedAnchor: found >= 0,
  };
}
