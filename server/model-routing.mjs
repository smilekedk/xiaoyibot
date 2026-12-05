import {
  assessTask,
  chooseCandidate,
  MODEL_CAPABILITIES,
  COMPLEXITIES,
} from "../shared/model-capabilities.mjs";
import { hash } from "./runtime.mjs";

export class ModelRouting {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
  }
  binding(bot) {
    return hash([
      bot.modelRouting,
      bot.modelConnectionId,
      bot.provider,
      bot.baseUrl,
      bot.model,
      bot.vision,
    ]);
  }
  candidates() {
    return this.runtime.modelConnections.agentCandidates();
  }
  record(task, value) {
    this.store.patch("tasks", task.id, { modelSelection: value });
    this.runtime.record("task_model_selected", task.id, value);
    return value;
  }
  sharedFallback(candidates, bot) {
    const eligible = candidates.filter(
      (p) => p.available && (!bot.vision || p.vision),
    );
    if (
      eligible.some(
        (p) =>
          p.connectionId === bot.modelConnectionId && p.model === bot.model,
      )
    )
      return null;
    return (
      eligible.find((p) => p.toolSupport === "supported") || eligible[0] || null
    );
  }
  decision(task, bot, demand, { profileId, reason, adjustments = 0 } = {}) {
    const candidates = this.candidates();
    const available = chooseCandidate(
      candidates.filter((p) => !profileId || p.id === profileId),
      demand,
      { vision: Boolean(bot.vision) },
    );
    if (profileId && !available)
      throw new Error(
        "此模型未启用、能力不足或未确认支持工具调用；请先检查候选模型能力配置。",
      );
    const selected = available || this.sharedFallback(candidates, bot);
    return {
      mode: available ? "selected" : selected ? "shared_default" : "inherited",
      profileId: selected?.id || "",
      connectionId: selected?.connectionId || bot.modelConnectionId || "",
      model: selected?.model || bot.model,
      provider: selected?.provider || bot.provider,
      demand,
      adjustments,
      binding: this.binding(bot),
      reason: this.runtime.vault.redact(
        reason ||
          (available
            ? `按已配置能力选择：${MODEL_CAPABILITIES[demand.capability]} / ${COMPLEXITIES[demand.complexity]}任务；满足能力后优先较低成本。能力来自用户配置，尚非质量实测。`
            : selected
              ? "没有匹配的能力配置，使用已接入的共享模型作为后备。"
              : "没有能力配置完整且匹配的可用模型，继续使用 Bot 原模型。"),
      ),
    };
  }
  resolve(task, bot) {
    if (bot.ephemeral) return bot;
    let route = this.store.taskSummary(task.id)?.modelSelection;
    if (bot.modelRouting !== "auto") {
      if (
        route &&
        (route.mode !== "fixed" || route.binding !== this.binding(bot))
      )
        this.record(task, {
          ...route,
          mode: "fixed",
          profileId: "",
          binding: this.binding(bot),
          connectionId: bot.modelConnectionId || "",
          model: bot.model,
          provider: bot.provider,
          reason: "已切回固定模型。",
        });
      return bot;
    }
    if (!route || route.binding !== this.binding(bot) || route.mode === "fixed")
      route = this.record(
        task,
        this.decision(task, bot, assessTask(task, bot.role)),
      );
    const candidates = this.candidates();
    const profile = candidates.find((p) => p.id === route.profileId);
    let selected =
      route.mode === "selected"
        ? chooseCandidate(profile ? [profile] : [], route.demand, {
            vision: Boolean(bot.vision),
          })
        : route.mode === "shared_default" &&
            profile?.available &&
            (!bot.vision || profile.vision)
          ? profile
          : null;
    if (!selected) {
      selected = this.sharedFallback(candidates, bot);
      if (route.mode !== "inherited" || selected)
        this.record(task, {
          ...route,
          mode: selected ? "shared_default" : "inherited",
          profileId: selected?.id || "",
          connectionId: selected?.connectionId || bot.modelConnectionId || "",
          model: selected?.model || bot.model,
          provider: selected?.provider || bot.provider,
          reason: selected
            ? "使用当前可用的共享后备模型。"
            : "回退到 Bot 原模型，本任务不反复切换。",
        });
      if (!selected) {
        const original = candidates.find(
          (p) =>
            p.connectionId === bot.modelConnectionId && p.model === bot.model,
        );
        if (!original?.available || (bot.vision && !original.vision))
          return {
            ...bot,
            _modelUnavailable:
              "共享模型库中没有可用于此任务的模型，请检查密钥、工具调用和模型能力。",
          };
        return bot;
      }
    }
    return {
      ...bot,
      ...selected.config,
      vision: Boolean(bot.vision && selected.vision),
    };
  }
  select(task, bot, args) {
    if (bot.ephemeral || bot.modelRouting !== "auto")
      throw new Error("此 Bot 未开启按任务自动选模。");
    this.resolve(task, bot);
    const old = this.store.taskSummary(task.id).modelSelection;
    const demand = {
      capability: args.capability,
      complexity: args.complexity,
      basis: "Bot 根据本次任务判断",
    };
    const next = this.decision(task, bot, demand, {
      profileId: args.modelProfileId,
      reason: String(args.reason).slice(0, 400),
      adjustments: old.adjustments + 1,
    });
    if (
      old.mode === next.mode &&
      old.profileId === next.profileId &&
      old.demand.capability === demand.capability &&
      old.demand.complexity === demand.complexity
    )
      return old;
    if (old.adjustments >= 2)
      throw new Error(
        "本任务已调整模型两次，请使用当前模型完成任务，避免反复切换。",
      );
    return this.record(task, next);
  }
  prompt(task, bot) {
    if (bot.ephemeral || bot.modelRouting !== "auto") return "";
    const route = this.store.taskSummary(task.id)?.modelSelection;
    return `\n当前任务选模：${JSON.stringify(route && { model: route.model, demand: route.demand, reason: route.reason })}。初始难度由描述估计；确有能力不匹配时用 select_task_model 提交能力、难度和理由，可从 list_agent_models 选择候选，下一次模型请求生效。能力/成本为用户配置，不是已验证的质量排名；不要仅凭模型名猜测。最多调整两次，无必要不调用、不反复比较。换模型不改变工具权限、审核或任务范围。\n`;
  }
}
