export const MAX_GROUP_MEMBERS = 8;

// Discussion replies share the current task's context, never its execution
// authority. The coordinator delegates actual work in a separate task.
export const GROUP_REPLY_TOOLS = new Set([
  "list_bots",
  "memory_search",
  "memory_read",
  "skill_search",
  "skill_read",
  "history_search",
  "history_read",
  "bot_recall",
  "file_read",
  "report_runtime_issue",
]);
