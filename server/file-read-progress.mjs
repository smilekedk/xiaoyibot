import path from "node:path";

// Describe only decoded source text actually retained in this request, never
// archived/omitted content. This is a wire hint, not a cache or an access grant.
export function fileReadProgress(messages, workspace) {
  const files = new Map();
  const key = (file) => {
    const absolute = path.resolve(workspace || ".", file);
    return process.platform === "win32" ? absolute.toLowerCase() : absolute;
  };
  const calls = new Map();
  const results = [];
  for (const message of messages) {
    for (const call of message.tool_calls || [])
      calls.set(call.id, call.function?.name);
    const name = message._toolName || calls.get(message.tool_call_id);
    if (message.role === "assistant" && message._internal)
      for (const view of message._fileReadViews || [])
        if (["file_read", "file_write"].includes(view.name)) results.push(view);
    if (
      message.role !== "tool" ||
      ![
        "file_read",
        "file_write",
        "file_delete",
        "file_move",
        "file_copy",
      ].includes(name)
    )
      continue;
    let value;
    try {
      value = JSON.parse(message.content);
    } catch {
      continue;
    }
    results.push({ name, value });
  }
  for (const { name, value } of results) {
    if (!value || value.error) continue;
    if (name === "file_delete") {
      if (value.deleted === true && typeof value.path === "string")
        files.delete(key(value.path));
      continue;
    }
    if (name === "file_move" || name === "file_copy") {
      if (value.operation === name.slice(5)) {
        if (typeof value.destination === "string")
          files.delete(key(value.destination));
        if (name === "file_move" && typeof value.source === "string")
          files.delete(key(value.source));
      }
      continue;
    }
    if (
      !value ||
      value.error ||
      typeof value.path !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.sha256 || "")
    )
      continue;
    const identity = key(value.path);
    let file = files.get(identity);
    if (!file || file.sha256 !== value.sha256) {
      file = { path: value.path, sha256: value.sha256, fields: new Map() };
      files.delete(identity);
      files.set(identity, file);
    }
    const sections =
      value.writtenFields?.sections ||
      value.sections ||
      (typeof value.selectedPointer === "string"
        ? [{ ...value, pointer: value.selectedPointer }]
        : []);
    for (const part of sections) {
      if (
        part.contentOmitted ||
        typeof part.pointer !== "string" ||
        typeof part.content !== "string" ||
        !Number.isSafeInteger(part.offset) ||
        part.offset < 0 ||
        !Number.isSafeInteger(part.totalCharacters) ||
        part.totalCharacters < part.offset + part.content.length
      )
        continue;
      let field = file.fields.get(part.pointer);
      if (!field || field.total !== part.totalCharacters) {
        field = { total: part.totalCharacters, ranges: [] };
        file.fields.set(part.pointer, field);
      }
      if (part.content.length)
        field.ranges.push([part.offset, part.offset + part.content.length]);
    }
  }
  const result = [];
  for (const file of [...files.values()].slice(-8)) {
    const fields = [];
    for (const [pointer, field] of [...file.fields].slice(-24)) {
      const ranges = [];
      for (const [start, end] of field.ranges.sort((a, b) => a[0] - b[0])) {
        if (ranges.length && start <= ranges.at(-1)[1])
          ranges.at(-1)[1] = Math.max(end, ranges.at(-1)[1]);
        else ranges.push([start, end]);
      }
      if (!ranges.length) continue;
      fields.push({
        pointer,
        ranges,
        total: field.total,
        complete:
          ranges.length === 1 &&
          ranges[0][0] === 0 &&
          ranges[0][1] === field.total,
      });
    }
    if (fields.length)
      result.push({ path: file.path, sha256: file.sha256, fields });
  }
  return result.length
    ? "\n当前请求中保留的字段原文范围（UTF-16，按文件哈希区分）：" +
        JSON.stringify(result) +
        "。complete=true 的字段已完整可用，不再重新读取；不完整时只补范围缺口。其它必需字段按该文件交接的 jsonPointers 一次批读，不猜路径、不重复目录；来源版本变化时重新读取新版。\n"
    : "";
}
