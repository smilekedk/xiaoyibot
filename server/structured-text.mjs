import { textStatistics } from "./text-statistics.mjs";

export function jsonPointer(value, pointer) {
  if (pointer === "") return value;
  if (typeof pointer !== "string" || !pointer.startsWith("/"))
    throw Object.assign(new Error("字段必须使用 JSON Pointer，如 /en/body。"), {
      code: "INVALID_POINTER",
      alternatives: [],
    });
  let parent = "";
  for (const segment of pointer.slice(1).split("/")) {
    const token = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!value || typeof value !== "object" || !Object.hasOwn(value, token)) {
      const keys = value && typeof value === "object" ? Object.keys(value) : [];
      throw Object.assign(new Error(`JSON 中没有字段 ${pointer}`), {
        code: "MISSING_POINTER",
        alternatives: keys
          .slice(0, 16)
          .map(
            (k) => `${parent}/${k.replaceAll("~", "~0").replaceAll("/", "~1")}`,
          )
          .filter((p) => p.length <= 180),
      });
    }
    value = value[token];
    parent += "/" + segment;
  }
  return value;
}

// Only structural evidence and counts; never evaluates code or returns scalar values.
export function inspectJson(text) {
  let value;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return {
      valid: false,
      error: "标准 JSON 解析失败，请检查引号、逗号与转义；未执行脚本。",
    };
  }
  const fields = [];
  let truncated = false;
  const visit = (entry, pointer, depth) => {
    if (fields.length >= 96 || depth > 5) {
      truncated = true;
      return;
    }
    const type =
      entry === null ? "null" : Array.isArray(entry) ? "array" : typeof entry;
    const item = { pointer, type };
    if (type === "string") {
      const {
        characters,
        latinWords,
        hanCharacters,
        lines,
        markdownHeadings,
        paragraphs,
      } = textStatistics(entry);
      item.statistics = {
        characters,
        latinWords,
        hanCharacters,
        lines,
        markdownHeadings,
        paragraphs,
      };
    } else if (type === "array") item.length = entry.length;
    else if (type === "object") item.keys = Object.keys(entry).slice(0, 64);
    fields.push(item);
    if (entry && typeof entry === "object") {
      for (const [key, child] of Object.entries(entry)) {
        if (fields.length >= 96) {
          truncated = true;
          break;
        }
        visit(
          child,
          `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`,
          depth + 1,
        );
      }
    }
  };
  visit(value, "", 0);
  return {
    valid: true,
    fields,
    truncated,
    note: "标准 JSON 已解析。字段 statistics 根据解码后的真实文字计算，不包含 JSON 语法；使用 file_read 的 jsonPointer 可直接读取字段，不需要终端校验或再次转录正文。",
  };
}
