import { id, now } from "./store.mjs";
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
export class UsageLedger {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
    const tracked = new Set(this.store.all("modelUsage").map((r) => r.taskId));
    for (const task of this.store.all("tasks"))
      if (!tracked.has(task.id) && (task.usage?.input || task.usage?.output)) {
        const bot = this.store.get(
          "bots",
          task.agent?.ownerBotId || task.botId,
        );
        this.store.put("modelUsage", {
          id: `legacy:${task.id}`,
          taskId: task.id,
          botId: bot?.id || task.botId,
          botName: bot?.name || task.agent?.name || "已删除的 Bot",
          model: "旧版记录（模型未分项）",
          provider: "legacy",
          connectionId: "",
          createdAt: task.updatedAt || task.createdAt,
          input: count(task.usage.input),
          output: count(task.usage.output),
          reasoning: 0,
          cached: 0,
          legacy: true,
        });
      }
  }
  record(bot, task, usage) {
    const owner = this.store.get("bots", bot.ownerBotId || bot.id);
    return this.store.put("modelUsage", {
      id: id("usage_"),
      taskId: task?.id || null,
      botId: owner?.id || bot.id,
      botName: owner?.name || bot.name,
      agentId: bot.ephemeral ? bot.id : null,
      model: bot.model,
      provider: bot.provider,
      connectionId: bot.modelConnectionId || "",
      reasoningEffort: bot.reasoningEffort || "default",
      input: count(usage.prompt_tokens),
      output: count(usage.completion_tokens),
      reasoning: count(usage.completion_tokens_details?.reasoning_tokens),
      cached: count(
        usage.prompt_cache_hit_tokens ??
          usage.prompt_tokens_details?.cached_tokens,
      ),
      createdAt: now(),
      legacy: false,
    });
  }
  summary({ from, to, botId, model, timeZone = "Asia/Shanghai" } = {}) {
    let format;
    try {
      format = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
    } catch {
      throw new Error("用量统计时区无效。");
    }
    for (const value of [from, to])
      if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value))
        throw new Error("用量查询日期无效。");
    if (from && to && from > to) throw new Error("开始日期不能晚于结束日期。");
    const all = this.store.all("modelUsage");
    const dates = new Map();
    const date = (stamp) => {
      if (!dates.has(stamp)) dates.set(stamp, format.format(new Date(stamp)));
      return dates.get(stamp);
    };
    const rows = all.filter((r) => {
      const day = date(r.createdAt);
      return (
        (!from || day >= from) &&
        (!to || day <= to) &&
        (!botId || r.botId === botId) &&
        (!model ||
          JSON.stringify([r.connectionId, r.provider, r.model]) === model)
      );
    });
    const blank = () => ({
      input: 0,
      output: 0,
      reasoning: 0,
      cached: 0,
      requests: 0,
      legacy: 0,
    });
    const total = blank(),
      bots = new Map(),
      models = new Map(),
      days = new Map();
    for (const row of rows) {
      const modelKey = JSON.stringify([
        row.connectionId,
        row.provider,
        row.model,
      ]);
      if (!bots.has(row.botId))
        bots.set(row.botId, { id: row.botId, name: row.botName, ...blank() });
      if (!models.has(modelKey))
        models.set(modelKey, {
          id: modelKey,
          name: row.model,
          provider: row.provider,
          ...blank(),
        });
      const day = date(row.createdAt);
      if (!days.has(day)) days.set(day, { day, ...blank(), bots: {} });
      const daily = days.get(day);
      daily.bots[row.botId] =
        (daily.bots[row.botId] || 0) + row.input + row.output;
      for (const item of [
        total,
        bots.get(row.botId),
        models.get(modelKey),
        daily,
      ]) {
        for (const key of ["input", "output", "reasoning", "cached"])
          item[key] += row[key] || 0;
        item.requests += row.legacy ? 0 : 1;
        item.legacy += row.legacy ? 1 : 0;
      }
    }
    return {
      total,
      byBot: [...bots.values()],
      byModel: [...models.values()],
      days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
      options: {
        bots: [
          ...new Map(
            all.map((r) => [r.botId, { id: r.botId, name: r.botName }]),
          ).values(),
        ],
        models: [
          ...new Map(
            all.map((r) => [
              JSON.stringify([r.connectionId, r.provider, r.model]),
              {
                id: JSON.stringify([r.connectionId, r.provider, r.model]),
                name: `${r.provider} / ${r.model}`,
              },
            ]),
          ).values(),
        ],
      },
      timeZone,
    };
  }
}
