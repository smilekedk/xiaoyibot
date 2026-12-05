export const ACCESS_MODES = [
  {
    id: "read_only",
    label: "只读",
    hint: "读取与查询；禁止改文件、提交网页、运行命令等写入或不可判定的操作。",
  },
  {
    id: "workspace",
    label: "工作区",
    hint: "文件访问限定在工作区内；网页、终端等仍按各自的授权规则执行。",
  },
  {
    id: "full",
    label: "完全访问",
    hint: "允许申请工作区外访问，仍需逐次授权；工具禁用和危险操作授权规则继续生效。",
  },
];
export const validAccessMode = (value) =>
  ACCESS_MODES.some((mode) => mode.id === value);
export function accessMode(runtime, bot, task) {
  const modes = [bot?.accessMode || "full"];
  const seen = new Set();
  for (
    let current = task;
    current && !seen.has(current.id);
    current = current.parentId
      ? runtime.store.get("tasks", current.parentId)
      : null
  ) {
    seen.add(current.id);
    modes.push(runtime.getBot(current.botId)?.accessMode || "full");
    const group =
      runtime.group(current) ||
      runtime.store.get("groups", current.originGroupId || "");
    if (group?.accessMode && group.accessMode !== "inherit")
      modes.push(group.accessMode);
  }
  return modes.includes("read_only")
    ? "read_only"
    : modes.includes("workspace")
      ? "workspace"
      : "full";
}
const writes = new Set([
  "file_write",
  "file_delete",
  "file_move",
  "file_copy",
  "terminal_run",
  "desktop_action",
  "desktop_click",
  "browser_action",
  "browser_fill_from_file",
  "browser_publish_reviewed",
  "browser_select_uploaded_image",
  "browser_request_login",
  "browser_upload",
  "browser_screenshot",
  "desktop_screenshot",
  "media_generate",
  "media_refine",
  "memory_save",
  "memory_forget",
  "skill_save",
  "schedule_create",
  "schedule_toggle",
  "create_bot",
  "clone_bot",
  "add_bot_to_group",
  "create_group",
  "dissolve_group",
  "mcp_call",
]);
export function readOnlyOperation(name, args = {}) {
  if (name === "http_request")
    return ["GET", "HEAD"].includes(String(args.method || "GET").toUpperCase());
  return !writes.has(name);
}
