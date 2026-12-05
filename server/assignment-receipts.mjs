import { createHash } from "node:crypto";

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((k) => value[k] !== undefined)
        .map((k) => [k, stable(value[k])]),
    );
  return value;
}
const digest = (value) =>
  createHash("sha256")
    .update(JSON.stringify(stable(value)))
    .digest("hex");
export const assignmentIdSchema = {
  type: "string",
  maxLength: 120,
  description:
    "可选分工编号；重复提交同一编号复用原任务，返修用 send_task_message，新的分工用新编号。",
};

// Persisted in the same transaction as enqueue: retries across model calls or
// restarts return the original assignment, including its failure or pause.
export function assignmentRequest(store, parent, args, kind) {
  const { assignmentId, waitForResult, modelReason, ...work } = args;
  const fingerprint = digest(work);
  const id = `assignment_${digest([parent.rootId, parent.id, parent.botWorkspaceId, parent.knowledgeContext?.siteOrigin, kind, assignmentId || fingerprint])}`;
  return {
    read() {
      const saved = store.get("assignmentReceipts", id);
      if (!saved) return;
      if (saved.fingerprint !== fingerprint)
        throw new Error(
          "同一分工编号的任务内容已改变。返修请用 send_task_message；新的分工需使用新编号。",
        );
      const task = store.get("tasks", saved.taskId);
      if (!task || task.parentId !== parent.id || task.rootId !== parent.rootId)
        throw new Error("原分工记录已不可用，未重复创建任务；请检查任务记录。");
      return { task, agentId: saved.agentId };
    },
    commit(taskId, agentId) {
      store.put("assignmentReceipts", {
        id,
        taskId,
        parentId: parent.id,
        rootId: parent.rootId,
        fingerprint,
        ...(agentId ? { agentId } : {}),
      });
    },
  };
}
