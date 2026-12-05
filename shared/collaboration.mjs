// A conversation owns its tasks and the descendants it delegated elsewhere.
// It does not absorb a receiver's unrelated conversations or sibling work.
export function conversationTasks(tasks, conversationId) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visible = tasks.filter((task) => {
    const seen = new Set();
    while (task && !seen.has(task.id)) {
      if (
        task.conversationId === conversationId ||
        task.originConversationId === conversationId
      )
        return true;
      seen.add(task.id);
      task = byId.get(task.parentId);
    }
    return false;
  });
  const rank = (task) => {
    if (
      !task.parentId &&
      !["completed", "failed", "cancelled"].includes(task.status)
    )
      return 0;
    if (
      ["waiting_approval", "waiting_user", "needs_attention"].includes(
        task.status,
      )
    )
      return 1;
    if (!["completed", "failed", "cancelled"].includes(task.status)) return 2;
    return task.status === "failed" ? 3 : 4;
  };
  return visible.sort((a, b) => rank(a) - rank(b));
}
