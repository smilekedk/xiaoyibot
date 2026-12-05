// Presentation only. Execution and authorization still use server policies.
export function panelSchedules(schedules, conversationId, botId) {
  return schedules
    .filter((s) =>
      conversationId.startsWith("group:")
        ? s.conversationId === conversationId ||
          s.scopeConversationId === conversationId
        : s.botId === botId || s.conversationId === conversationId,
    )
    .sort(
      (a, b) =>
        Number(b.enabled) - Number(a.enabled) ||
        String(a.nextRunAt || "~").localeCompare(String(b.nextRunAt || "~")) ||
        a.id.localeCompare(b.id),
    );
}

export function scheduleState(schedule) {
  if (!schedule.enabled) return schedule.completedAt ? "已触发" : "已暂停";
  if (schedule.kind !== "webhook") return "已启用";
  if (!schedule.webhookConfigured) return "待配置事件";
  return schedule.lastEventAt ? "已收到事件" : "待首个事件";
}

export function panelConnections(state, bot, group) {
  const members = group
    ? state.bots.filter((b) => group.members.includes(b.id))
    : bot
      ? [bot]
      : [];
  return [
    ...(state.mcpServers || []).flatMap((s) => {
      const assigned = members.filter((b) => b.mcpServerIds?.includes(s.id));
      if (!assigned.length) return [];
      const usable = assigned.filter((b) =>
        s.transport === "http"
          ? b.permissions?.network
          : b.permissions?.shell !== "deny",
      );
      return [
        {
          id: `mcp:${s.id}`,
          name: s.name,
          type: "MCP",
          members: assigned.map((b) => b.name),
          status: !s.enabled
            ? "已停用"
            : !usable.length
              ? "工具权限未开放"
              : s.testedAt
                ? "最近测试通过"
                : "待连接测试",
          testedAt: s.testedAt,
          toolCount: s.tools?.length || 0,
        },
      ];
    }),
    ...(state.connections || []).flatMap((c) => {
      const assigned = members.filter((b) => c.botIds?.includes(b.id));
      return assigned.length
        ? [
            {
              id: `app:${c.id}`,
              name: c.name,
              type: "应用 API",
              members: assigned.map((b) => b.name),
              status: "已配置 · 连通性未验证",
              origin: c.origin,
            },
          ]
        : [];
    }),
  ];
}
