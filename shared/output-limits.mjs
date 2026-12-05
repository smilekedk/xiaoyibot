// Provider specifications verified 2026-10-30. Match the API host as well as
// the model: a gateway bearing the same model name may have different limits.
export const MAX_OUTPUT_RECOVERIES = 3;
const deepseekSource =
  "https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/";
const glmSource = "https://docs.bigmodel.cn/api-reference/模型-api/对话补全";
const qwenSource =
  "https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions";

export function modelOutput(config = {}) {
  let host = "";
  try {
    host = new URL(config.baseUrl).hostname;
  } catch {}
  const model = String(config.model || "").toLowerCase();
  if (
    host === "api.deepseek.com" &&
    [
      "deepseek-flash",
      "deepseek-v4-flash",
      "deepseek-v4-flash-vision-exp",
      "deepseek-v4-pro",
    ].includes(model)
  )
    return { tokens: 393216, source: deepseekSource };
  if (host === "open.bigmodel.cn") {
    if (/^glm-(5(?:\.[123])?|5-turbo|4\.[67](?:-flash|-flashx)?)$/.test(model))
      return { tokens: 131072, source: glmSource };
    if (/^glm-4\.5(?:-air|-airx|-flash|-x)?$/.test(model))
      return { tokens: 98304, source: glmSource };
  }
  if (
    [
      "dashscope.aliyuncs.com",
      "dashscope-intl.aliyuncs.com",
      "dashscope-us.aliyuncs.com",
    ].includes(host)
  ) {
    if (
      /^(?:zhipu\/)?glm-5(?:\.[123])?(?:-fast-preview|-flash|-flashx)?$/.test(
        model,
      )
    )
      return { tokens: 131072, source: qwenSource };
    if (/^qwen(?:-|\d)/.test(model))
      return { tokens: null, providerDefaultMax: true, source: qwenSource };
  }
  return { tokens: null, source: null };
}

export function outputMode(config = {}) {
  // Migrate the old built-in 4096 default lazily. Explicit custom settings
  // (including a deliberately selected 4096 in the new UI) remain custom.
  return (
    config.outputMode ||
    (config.maxOutputTokens && config.maxOutputTokens !== 4096
      ? "custom"
      : "model")
  );
}
export function outputLimit(config = {}) {
  if (Object.hasOwn(config, "_requestOutputTokens"))
    return config._requestOutputTokens;
  return outputMode(config) === "custom"
    ? config.maxOutputTokens
    : modelOutput(config).tokens;
}
export function validateOutput(config) {
  if (!["model", "custom"].includes(outputMode(config)))
    throw new Error("输出长度模式无效。");
  if (outputMode(config) !== "custom") return;
  if (
    !Number.isSafeInteger(config.maxOutputTokens) ||
    config.maxOutputTokens < 1
  )
    throw new Error("自定义输出上限应为正整数 Token 数。");
  const known = modelOutput(config).tokens;
  if (known && config.maxOutputTokens > known)
    throw new Error(`此接口的模型最大输出为 ${known.toLocaleString()} Token。`);
}
export function applyOutputLimit(body, config) {
  const result = { ...body };
  const field = Object.hasOwn(body, "max_completion_tokens")
    ? "max_completion_tokens"
    : "max_tokens";
  // The visible output setting is authoritative, including old extraBody caps.
  delete result.max_tokens;
  delete result.max_completion_tokens;
  const limit = outputLimit(config);
  if (limit != null) result[field] = limit;
  return result;
}
