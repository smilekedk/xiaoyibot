import { jsonPointer } from "./structured-text.mjs";

export function editText(original, edits) {
  if (original == null) throw new Error("局部修改要求文件已存在。");
  let result = original;
  for (const [index, { oldText, newText }] of edits.entries()) {
    if (
      !oldText ||
      result.indexOf(oldText) < 0 ||
      result.indexOf(oldText) !== result.lastIndexOf(oldText)
    )
      throw new Error(
        `第 ${index + 1} 项待替换文字必须精确匹配一次（当前匹配 ${oldText ? result.split(oldText).length - 1 : 0} 次）；请只核对该处并增加上下文，文件未修改。`,
      );
    result = result.replace(oldText, () => newText);
  }
  return result;
}

// Work on decoded fields, never guess how a string was escaped on disk. The
// caller commits only the returned document, so a failed batch is all-or-none.
export function editJson(original, changes) {
  if (original == null) throw new Error("JSON 字段修改要求文件已存在。");
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  let document;
  try {
    document = JSON.parse(original.replace(/^\uFEFF/, ""), (_key, value) => {
      if (
        typeof value === "number" &&
        (!Number.isFinite(value) ||
          (Number.isInteger(value) && !Number.isSafeInteger(value)))
      )
        throw new Error("unsafe-number");
      return value;
    });
  } catch (error) {
    if (error.message === "unsafe-number")
      throw new Error(
        "JSON 含无法精确保留的数字，未修改；请改用精确文字 edits，避免改变其他字段的数值。",
      );
    throw new Error("文件不是有效 JSON，未修改。");
  }
  for (const [index, change] of changes.entries()) {
    const { pointer, edits } = change;
    if (
      typeof pointer !== "string" ||
      !pointer.startsWith("/") ||
      /~(?![01])/u.test(pointer)
    )
      throw new Error(`第 ${index + 1} 项需要有效的非根 JSON Pointer。`);
    const hasValue = Object.hasOwn(change, "value");
    if (hasValue === Array.isArray(edits))
      throw new Error(`字段 ${pointer} 的 value 和 edits 必须且只能提供一个。`);
    const split = pointer.lastIndexOf("/");
    const parent = jsonPointer(document, pointer.slice(0, split));
    const key = pointer
      .slice(split + 1)
      .replaceAll("~1", "/")
      .replaceAll("~0", "~");
    if (change.create === true) {
      if (
        !hasValue ||
        edits ||
        !parent ||
        typeof parent !== "object" ||
        Array.isArray(parent)
      )
        throw new Error(
          `新增字段 ${pointer} 需要现有对象父节点和 value，不支持数组追加。`,
        );
      if (Object.hasOwn(parent, key))
        throw new Error(
          `字段 ${pointer} 已存在；修改请去掉 create，文件未修改。`,
        );
    }
    const prior =
      change.create === true ? undefined : jsonPointer(document, pointer);
    let replacement = change.value;
    if (edits) {
      if (typeof prior !== "string")
        throw new Error(
          `字段 ${pointer} 不是文字，不能局部替换。数组/对象请用 value 替换该值，或指定其中的文字子项（如 /evidence/0）；文件未修改。`,
        );
      try {
        replacement = editText(prior, edits);
      } catch (error) {
        throw new Error(`字段 ${pointer}：${error.message}`);
      }
    } else {
      // Tool arguments are JSON, but keep direct callers honest as well.
      const serialized = JSON.stringify(replacement, (_key, value) => {
        if (
          value === undefined ||
          typeof value === "function" ||
          typeof value === "symbol" ||
          (typeof value === "number" && !Number.isFinite(value))
        )
          throw new Error(`字段 ${pointer} 的 value 不是有效 JSON 值。`);
        return value;
      });
      replacement = JSON.parse(serialized);
    }
    // defineProperty treats new __proto__ fields as data. Traversal still
    // requires own parent properties, and creation never appends arrays.
    Object.defineProperty(parent, key, {
      value: replacement,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  const indent = original.match(/(?:\r?\n)([\t ]+)"/u)?.[1] || "";
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  let text = JSON.stringify(document, null, indent);
  if (newline === "\r\n") text = text.replaceAll("\n", newline);
  return bom + text + (/\r?\n$/.test(original) ? newline : "");
}
