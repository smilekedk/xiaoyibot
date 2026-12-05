const option = (id, label) => ({ id, label });
const defaults = [option("default", "模型默认")];
export function reasoningOptions(config = {}) {
  const model = String(config.model || "").toLowerCase();
  const protocol = config.reasoningProtocol || "auto";
  let kind = protocol;
  if (protocol === "auto") {
    kind = "none";
    if (
      config.provider === "deepseek" &&
      /^(deepseek-flash|deepseek-v4)/.test(model)
    )
      kind = "deepseek";
    else if (config.provider === "glm" && /^glm-5\.3/.test(model))
      kind = "glm-fixed";
    else if (config.provider === "glm" && /^glm-5\.2/.test(model))
      kind = "glm-effort";
    else if (
      config.provider === "glm" &&
      /^glm-(4\.[567]|5(?:\D|$))/.test(model)
    )
      kind = "glm-toggle";
    else if (
      config.provider === "qwen" &&
      /^(qwen-plus|qwen-flash|qwen3\.[5678]-(plus|max|flash))/.test(model)
    )
      kind = "qwen-budget";
  }
  const off = option("off", "关闭思考");
  const low = option("low", "低");
  const medium = option("medium", "中");
  const high = option("high", "高");
  const max = option("max", "最高");
  const choices = {
    none: [],
    deepseek: [off, low, high, max],
    "glm-fixed": [low, high, max],
    "glm-effort": [off, high, max],
    "glm-toggle": [off, option("enabled", "开启思考")],
    "qwen-budget": [off, low, medium, high],
    effort: [low, medium, high],
  };
  return {
    kind,
    options: [...defaults, ...(choices[kind] || [])],
    hint:
      kind === "none"
        ? "该模型的思考参数尚未识别，保持服务商默认；兼容接口可在下方明确选择参数协议。"
        : kind === "qwen-budget"
          ? "低／中／高分别使用 1,024／4,096／16,384 个思考 Token 的预算；请确保输出上限足够。"
          : kind === "glm-fixed"
            ? "此模型必须开启思考，只显示接口支持的强度。"
            : kind === "glm-toggle"
              ? "此型号支持思考开关，未提供强度分档。"
              : "只发送此接口支持的思考参数；模型默认保留高级参数中的原有设置。",
  };
}
export function validateReasoning(config) {
  if (
    ![
      "auto",
      "deepseek",
      "glm-fixed",
      "glm-effort",
      "glm-toggle",
      "qwen-budget",
      "effort",
      "none",
    ].includes(config.reasoningProtocol || "auto")
  )
    throw new Error("思考参数协议无效。");
  if (
    !reasoningOptions(config).options.some(
      (o) => o.id === (config.reasoningEffort || "default"),
    )
  )
    throw new Error("当前模型不支持此思考强度，请重新选择。");
}
export function applyReasoning(body, config) {
  validateReasoning(config);
  const effort = config.reasoningEffort || "default";
  if (effort === "default") return body;
  // Explicit controls take precedence over old provider-specific extra fields.
  const result = { ...body };
  for (const key of [
    "thinking",
    "enable_thinking",
    "thinking_budget",
    "reasoning_effort",
  ])
    delete result[key];
  const { kind } = reasoningOptions(config);
  if (kind === "qwen-budget") {
    result.enable_thinking = effort !== "off";
    if (effort !== "off")
      result.thinking_budget = { low: 1024, medium: 4096, high: 16384 }[effort];
  } else if (kind === "effort") result.reasoning_effort = effort;
  else {
    result.thinking = {
      ...(body.thinking || {}),
      type: effort === "off" ? "disabled" : "enabled",
    };
    if (!["off", "enabled"].includes(effort)) result.reasoning_effort = effort;
  }
  return result;
}
