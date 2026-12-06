import { id, now } from "./store.mjs";
import { createHash } from "node:crypto";
import { canReuseDeepSeekKey } from "./web-services.mjs";
import { validateReasoning } from "../shared/model-options.mjs";
import { outputMode } from "../shared/output-limits.mjs";
import {
  capabilitySettings,
  replacementModel,
} from "../shared/model-capabilities.mjs";
import { PROVIDERS } from "./model.mjs";

const loopback = (url) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

// An explicitly detached Bot must survive startup without migrating its old API back.
const isUnbound = (bot) =>
  bot?.modelConnectionId === "" && bot.model === "" && !bot.baseUrl;

export const modelKeyId = (bot) =>
  bot.modelConnectionId
    ? `model:${bot.modelConnectionId}`
    : bot.ownerBotId || bot.id;

const agentModelId = (connectionId, model) =>
  `am_${createHash("sha256")
    .update(JSON.stringify([connectionId, model]))
    .digest("hex")
    .slice(0, 24)}`;

export class ModelConnections {
  constructor(store, vault) {
    this.store = store;
    this.vault = vault;
  }
  publicList(bots = this.store.all("bots")) {
    const counts = new Map();
    for (const { modelConnectionId } of bots)
      counts.set(modelConnectionId, (counts.get(modelConnectionId) || 0) + 1);
    return this.store.all("modelConnections").map((item) => {
      const hasKey = this.vault.has(`model:${item.id}`);
      let local = false;
      try {
        local = ["localhost", "127.0.0.1", "[::1]"].includes(
          new URL(item.baseUrl).hostname,
        );
      } catch {}
      return {
        ...item,
        hasKey,
        configured: hasKey || local,
        botCount: counts.get(item.id) || 0,
      };
    });
  }
  agentCandidates() {
    const bots = this.store.all("bots");
    const profiles = this.store.all("agentModelProfiles");
    return this.publicList(bots).flatMap((connection) => {
      const linked = bots.filter((b) => b.modelConnectionId === connection.id);
      const saved = profiles.filter((p) => p.connectionId === connection.id);
      return [
        ...new Set([
          connection.defaultModel,
          ...linked.map((b) => b.model),
          ...saved.map((p) => p.model),
        ]),
      ]
        .filter((model) => typeof model === "string" && model.trim())
        .map((model) => {
          const sources = linked.filter((b) => b.model === model);
          const profile = saved.find((p) => p.model === model);
          const source = connection.shared ? undefined : sources[0];
          let validUrl = false;
          try {
            const url = new URL(connection.baseUrl);
            validUrl =
              !url.username &&
              !url.password &&
              (url.protocol === "https:" ||
                (url.protocol === "http:" &&
                  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
          } catch {}
          const enabled = profile?.enabled !== false;
          const capability = capabilitySettings({}, profile);
          return {
            id: agentModelId(connection.id, model),
            connectionId: connection.id,
            connectionName: connection.name,
            provider: connection.provider,
            model,
            purpose:
              profile?.purpose ??
              sources
                .map((b) => `${b.name}：${b.role}`)
                .join("；")
                .slice(0, 600),
            enabled,
            available:
              enabled &&
              connection.configured &&
              validUrl &&
              capability.toolSupport !== "unsupported",
            unavailableReason: !enabled
              ? "已停用自动选择"
              : !connection.configured
                ? "API 尚未配置密钥"
                : !validUrl
                  ? "API 地址不可用"
                  : capability.toolSupport === "unsupported"
                    ? "不支持工具调用，不能用于自动工作"
                    : "",
            vision: profile?.vision ?? Boolean(source?.vision),
            ...capability,
            capabilitySource: profile?.capabilities?.length
              ? "user_configured"
              : "unknown",
            reasoningEffort:
              profile?.reasoningEffort ?? source?.reasoningEffort ?? "default",
            reasoningProtocol:
              profile?.reasoningProtocol ?? source?.reasoningProtocol ?? "auto",
            // Model-specific parameters must never come from a different provider.
            config: {
              modelConnectionId: connection.id,
              provider: connection.provider,
              baseUrl: connection.baseUrl,
              model,
              extraBody: source?.extraBody || {},
              temperature: source?.temperature,
              maxOutputTokens: source?.maxOutputTokens ?? null,
              outputMode: outputMode(source),
              contextMode: source?.contextMode || "auto",
              contextBudget: source?.contextBudget || 60000,
              reasoningEffort:
                profile?.reasoningEffort ??
                source?.reasoningEffort ??
                "default",
              reasoningProtocol:
                profile?.reasoningProtocol ??
                source?.reasoningProtocol ??
                "auto",
            },
          };
        });
    });
  }
  agentCatalog() {
    return this.agentCandidates().map(({ config, ...item }) => item);
  }
  agentPage(offset = 0) {
    const available = this.agentCatalog().filter((p) => p.available);
    const models = [];
    let next = offset;
    for (const item of available.slice(offset, offset + 20)) {
      // Only selection metadata goes to the model. Bound even legacy values;
      // the opaque profile ID still resolves the exact saved model internally.
      const candidate = {
        id: item.id,
        connectionName: String(item.connectionName).slice(0, 80),
        provider: String(item.provider).slice(0, 40),
        model: item.model.slice(0, 200),
        ...(item.model.length > 200 ? { modelNameTruncated: true } : {}),
        purpose: item.purpose.slice(0, 600),
        vision: item.vision,
        ...(item.capabilities.length
          ? {
              capabilities: item.capabilities,
              maxComplexity: item.maxComplexity,
            }
          : {}),
        ...(item.toolSupport !== "unknown"
          ? { toolSupport: item.toolSupport }
          : {}),
        ...(item.costTier ? { costTier: item.costTier } : {}),
        capabilitySource: item.capabilitySource,
      };
      if (
        models.length &&
        JSON.stringify(this.vault.redact([...models, candidate])).length > 8000
      )
        break;
      models.push(candidate);
      next++;
    }
    return {
      models,
      offset,
      total: available.length,
      nextOffset: next < available.length ? next : null,
    };
  }
  saveAgentModel(input, options = {}) {
    if (!this.store.db.isTransaction)
      return this.store.transaction(() => this.saveAgentModel(input, options));
    const { createOnly = false, editOnly = false } = options;
    if (
      typeof input.connectionId !== "string" ||
      !this.store.get("modelConnections", input.connectionId)
    )
      throw new Error("请选择已接入的 API 连接。");
    const model = typeof input.model === "string" ? input.model.trim() : "";
    if (!model || model.length > 200)
      throw new Error("模型 ID 应为 1–200 个字符。");
    const key = agentModelId(input.connectionId, model);
    if (input.id && input.id !== key)
      throw new Error(
        "已有候选模型的 API 和模型 ID 不能修改，请添加新的候选模型。",
      );
    const existing = this.agentCatalog().find((p) => p.id === key);
    if (createOnly && existing)
      throw new Error("此连接已接入相同模型，请从列表编辑模型能力。");
    if (editOnly && (!input.id || !existing))
      throw new Error("待编辑的共享模型不存在，请刷新列表。");
    const purpose = input.purpose ?? existing?.purpose ?? "";
    if (typeof purpose !== "string" || purpose.length > 600)
      throw new Error("用途说明最多 600 个字符。");
    for (const field of ["enabled", "vision"])
      if (input[field] !== undefined && typeof input[field] !== "boolean")
        throw new Error("模型开关格式无效。");
    const reasoning = {
      reasoningEffort:
        input.reasoningEffort ?? existing?.reasoningEffort ?? "default",
      reasoningProtocol:
        input.reasoningProtocol ?? existing?.reasoningProtocol ?? "auto",
    };
    validateReasoning({
      ...reasoning,
      model,
      provider: this.store.get("modelConnections", input.connectionId).provider,
    });
    this.store.put("agentModelProfiles", {
      id: key,
      connectionId: input.connectionId,
      model,
      ...reasoning,
      purpose: purpose.trim(),
      ...capabilitySettings(input, existing),
      enabled: input.enabled ?? existing?.enabled ?? true,
      vision: input.vision ?? existing?.vision ?? false,
      updatedAt: now(),
    });
    this.rebindBots();
    return this.agentCatalog().find((p) => p.id === key);
  }
  saveConnection(input, connectionId = null) {
    if (!this.store.db.isTransaction)
      return this.store.transaction(() =>
        this.saveConnection(input, connectionId),
      );
    const previous = connectionId
      ? this.store.get("modelConnections", connectionId)
      : null;
    if (connectionId && !previous)
      throw new Error("API 连接已不存在，请刷新模型库。");
    if (input.id || input.connectionId) throw new Error("连接标识由系统管理。");
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 80)
      throw new Error("连接名称应为 1–80 个字符。");
    if (
      this.store
        .all("modelConnections")
        .some((c) => c.id !== connectionId && c.name === name)
    )
      throw new Error("该连接名称已存在，请使用其他名称或编辑已有连接。");
    const provider = input.provider ?? previous?.provider;
    if (!PROVIDERS.some((p) => p.id === provider))
      throw new Error("请选择有效的服务商。");
    let url;
    try {
      url = new URL(input.baseUrl ?? previous?.baseUrl);
    } catch {
      throw new Error("请填写完整的 API 地址。");
    }
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" && loopback(url))
      )
    )
      throw new Error(
        "API 地址需要 HTTPS 或本机 HTTP，且不能包含凭据、查询参数或片段。",
      );
    const baseUrl = url.href.replace(/\/+$/, "");
    if (
      previous &&
      (provider !== previous.provider ||
        baseUrl !== new URL(previous.baseUrl).href.replace(/\/+$/, ""))
    )
      throw new Error(
        "如需更换服务商或 API 地址，请新增独立连接并填写对应的密钥。",
      );
    if (previous && (input.model !== undefined || input.profile !== undefined))
      throw new Error("请在共享模型列表中单独添加或编辑模型。");
    if (
      input.profile !== undefined &&
      (!input.profile ||
        typeof input.profile !== "object" ||
        Array.isArray(input.profile))
    )
      throw new Error("模型能力配置无效。");
    if (input.clearKey !== undefined && typeof input.clearKey !== "boolean")
      throw new Error("密钥清除开关无效。");
    if (
      input.apiKey !== undefined &&
      (typeof input.apiKey !== "string" ||
        input.apiKey.length > 8192 ||
        /[\r\n]/.test(input.apiKey))
    )
      throw new Error("API Key 格式无效。");
    const key = input.apiKey?.trim();
    if (input.clearKey && (!previous || key))
      throw new Error("不能同时清除和填写密钥。");
    if (
      !previous &&
      (typeof input.model !== "string" ||
        !input.model.trim() ||
        input.model.trim().length > 200)
    )
      throw new Error("首个模型 ID 应为 1–200 个字符。");
    const connection = previous
      ? { ...previous, name }
      : {
          id: id("model_"),
          name,
          provider,
          baseUrl,
          defaultModel: input.model.trim(),
          shared: true,
          createdAt: now(),
        };
    const keyId = `model:${connection.id}`;
    if (!previous && !loopback(url) && !key)
      throw new Error("请填写这个服务商的 API Key。");
    const changedKey = Boolean(key || input.clearKey);
    this.store.put("modelConnections", connection);
    if (changedKey) this.vault.set(keyId, key || "");
    if (!previous)
      this.saveAgentModel({
        ...input.profile,
        id: undefined,
        connectionId: connection.id,
        model: connection.defaultModel,
      });
    else if (key) this.rebindBots();
    return this.publicList().find((c) => c.id === connection.id);
  }
  rebindBots(bots = this.store.all("bots").filter(isUnbound)) {
    const candidates = bots.length ? this.agentCandidates() : [];
    let rebound = 0;
    for (const bot of bots) {
      const next = replacementModel(candidates, bot);
      if (!next && isUnbound(bot)) continue;
      const binding = {
        modelConnectionId: next?.connectionId || "",
        provider: next?.provider || "",
        baseUrl: next?.config.baseUrl || "",
        model: next?.model || "",
        reasoningEffort: next?.reasoningEffort || "default",
        reasoningProtocol: next?.reasoningProtocol || "auto",
        extraBody: {},
        temperature: undefined,
        outputMode: "model",
        maxOutputTokens: null,
      };
      if (next) {
        rebound++;
        if (bot.vision && !next.vision) binding.vision = false;
      }
      if (bot.webKeySource === "model" && !canReuseDeepSeekKey(binding))
        binding.webKeySource = "separate";
      this.store.patch("bots", bot.id, binding);
    }
    return { rebound, unbound: bots.length - rebound };
  }
  removeConnection(connectionId) {
    return this.store.transaction(() => {
      const bots = this.store
        .all("bots")
        .filter((b) => b.modelConnectionId === connectionId);
      this.store.delete("modelConnections", connectionId);
      for (const profile of this.store.all("agentModelProfiles"))
        if (profile.connectionId === connectionId)
          this.store.delete("agentModelProfiles", profile.id);
      this.vault.set(`model:${connectionId}`, "");
      return this.rebindBots(bots);
    });
  }
  enableLegacyAuto() {
    const bots = this.store
      .all("bots")
      .filter((b) => b.modelRouting !== "auto" && !b.modelRoutingExplicit);
    this.store.transaction(() => {
      for (const bot of bots)
        this.store.patch("bots", bot.id, { modelRouting: "auto" });
    });
    return { count: bots.length };
  }
  migrate() {
    for (const bot of this.store.all("bots")) {
      if (bot.modelConnectionId || isUnbound(bot)) continue;
      const connectionId = `legacy_${bot.id}`;
      const key = this.vault.get(bot.id);
      this.store.transaction(() => {
        if (key) {
          this.vault.set(`model:${connectionId}`, key);
          this.vault.set(bot.id, "");
        }
        this.store.put("modelConnections", {
          id: connectionId,
          name: `${bot.name}的 API`,
          provider: bot.provider,
          baseUrl: bot.baseUrl,
          defaultModel: bot.model,
          createdAt: now(),
        });
        this.store.patch("bots", bot.id, { modelConnectionId: connectionId });
      });
    }
  }
  prepare(input, existing, bot) {
    const explicit = input.modelConnectionId !== undefined;
    const apiChanged = ["apiKey", "baseUrl", "provider", "clearKey"].some(
      (key) => input[key] !== undefined && input[key] !== "",
    );
    if (
      !apiChanged &&
      ((!explicit && isUnbound(existing)) || isUnbound(input))
    ) {
      Object.assign(bot, {
        modelConnectionId: "",
        provider: "",
        baseUrl: "",
        model: "",
      });
      return { editing: false };
    }
    let connectionId = explicit
      ? input.modelConnectionId
      : existing?.modelConnectionId;
    if (!explicit && !existing && !apiChanged) {
      const connections = this.publicList();
      connectionId =
        connections.find((item) => item.configured)?.id ??
        connections.find(
          (item) =>
            !item.shared &&
            item.provider === bot.provider &&
            item.baseUrl === bot.baseUrl,
        )?.id;
    }
    if (connectionId !== undefined && typeof connectionId !== "string")
      throw new Error("模型连接无效");
    const prior = connectionId
      ? this.store.get("modelConnections", connectionId)
      : null;
    if (connectionId && !prior)
      throw new Error("选择的 API 连接已不存在，请重新选择。");
    const editing =
      !prior || input.editModelConnection === true || (!explicit && apiChanged);
    if (prior?.shared && editing)
      throw new Error(
        "请在共享模型库编辑 API 连接。Bot 设置只能选择已接入的模型。",
      );
    const profile = editing
      ? {
          id: prior?.id || id("model_"),
          name: String(
            input.modelConnectionName || prior?.name || `${bot.name}的 API`,
          )
            .trim()
            .slice(0, 80),
          provider: bot.provider,
          baseUrl: bot.baseUrl,
          defaultModel: bot.model,
          createdAt: prior?.createdAt || now(),
          ...(!prior && !apiChanged && !explicit ? { placeholder: true } : {}),
        }
      : prior;
    const url = new URL(profile.baseUrl);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      throw new Error("API 地址应为不含账号密码的 HTTP/HTTPS 地址。");
    if (input.apiKey !== undefined && typeof input.apiKey !== "string")
      throw new Error("API Key 格式无效");
    if (
      editing &&
      prior &&
      !input.apiKey &&
      !input.clearKey &&
      this.vault.has(`model:${profile.id}`) &&
      new URL(prior.baseUrl).origin !== url.origin
    )
      throw new Error("更换 API 域名需要重新填写该服务商的密钥。");
    if (editing)
      for (const linked of this.store.all("bots")) {
        if (linked.id === bot.id || linked.modelConnectionId !== profile.id)
          continue;
        if (
          linked.webProvider === "deepseek" &&
          linked.webKeySource === "model" &&
          !canReuseDeepSeekKey({ ...linked, ...profile })
        )
          throw new Error(
            `“${linked.name}”正在复用此连接的 DeepSeek 搜索 Key，请先为它配置独立搜索 Key。`,
          );
      }
    bot.modelConnectionId = profile.id;
    bot.provider = profile.provider;
    bot.baseUrl = profile.baseUrl;
    if ((!existing || isUnbound(existing)) && input.model === undefined)
      bot.model = profile.defaultModel;
    return {
      profile,
      editing,
      apiKey: input.clearKey ? "" : input.apiKey || undefined,
    };
  }
  commit({ profile, editing, apiKey }, bot, { transaction = true } = {}) {
    const write = () => {
      if (editing && apiKey !== undefined)
        this.vault.set(`model:${profile.id}`, apiKey);
      if (editing) {
        this.store.put("modelConnections", profile);
        for (const linked of this.store.all("bots"))
          if (linked.modelConnectionId === profile.id)
            this.store.patch("bots", linked.id, {
              provider: profile.provider,
              baseUrl: profile.baseUrl,
            });
      }
      this.store.put("bots", bot);
      if (editing) this.rebindBots();
    };
    if (transaction) this.store.transaction(write);
    else write();
  }
}
