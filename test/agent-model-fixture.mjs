import { evidenceMessages } from "./model-evidence.mjs";
export const agentCall = (name, args, id = "call") => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
export function agentModelResponse(bot, messages) {
  const results = evidenceMessages(messages)
    .filter((m) => m.role === "tool")
    .map((m) => JSON.parse(m.content));
  if (bot.ephemeral) {
    const file = `agents/${bot.id}/notes.md`;
    return results.length
      ? { role: "assistant", content: `已核对并交付 ${file}` }
      : agentCall("file_write", {
          path: file,
          content: bot.role.includes("研究")
            ? "研究结果：茶文化原始来源需核对。"
            : "编辑结果：Use clear English and cite primary sources.",
          expectedHash: "",
        });
  }
  if (!results.length)
    return {
      role: "assistant",
      content: "正在按任务创建临时研究员和编辑员。",
      tool_calls: [
        agentCall(
          "spawn_agent",
          {
            name: "临时研究员",
            role: "资料研究",
            task: "整理研究资料，独立保存 notes.md，并交回路径。",
          },
          "spawn-research",
        ).tool_calls[0],
        agentCall(
          "spawn_agent",
          {
            name: "临时编辑员",
            role: "英文编辑",
            task: "整理英文写作规范，独立保存 notes.md，并交回路径。",
          },
          "spawn-editor",
        ).tool_calls[0],
      ],
    };
  const delivery = results.findLast(
    (value) => Array.isArray(value) && value.every((item) => item.status),
  );
  if (!delivery)
    return {
      role: "assistant",
      content: "过早回复，执行器应先收取子任务成果。",
    };
  if (delivery.some((child) => child.status !== "completed"))
    return agentCall("wait_for_tasks", {
      taskIds: delivery.map((child) => child.id),
    });
  const fileReads = results.filter(
    (result) =>
      typeof result.content === "string" && typeof result.sha256 === "string",
  );
  if (!fileReads.length)
    return {
      role: "assistant",
      content: null,
      tool_calls: delivery.map(
        (child, index) =>
          agentCall(
            "file_read",
            { path: child.artifacts[0].path },
            `read-${index}`,
          ).tool_calls[0],
      ),
    };
  if (!results.some((result) => result.path === "temporary-agent-summary.md"))
    return agentCall("file_write", {
      path: "temporary-agent-summary.md",
      content: fileReads.map((r) => r.content).join("\n"),
      expectedHash: "",
    });
  return {
    role: "assistant",
    content: "已汇总两位临时 Agent 的成果，文件：temporary-agent-summary.md。",
  };
}
