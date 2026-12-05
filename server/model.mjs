import { applyReasoning } from "../shared/model-options.mjs";
import { applyOutputLimit, outputLimit } from "../shared/output-limits.mjs";
import { modelProtocol, providerErrorHint } from "./model-protocol.mjs";
export const PROVIDERS = [
  {
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-flash",
  },
  {
    id: "glm",
    name: "智谱 GLM",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "",
  },
  {
    id: "qwen",
    name: "通义千问 Qwen",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
  },
  { id: "custom", name: "自定义兼容接口", baseUrl: "", model: "" },
];
export class ModelError extends Error {
  constructor(message, retryable = false) {
    super(message);
    this.retryable = retryable;
  }
}
// An overloaded provider can be down for minutes. Keep only the uncompleted
// model turn queued. The persisted scheduler never replays committed tools.
export function modelRetryDelay(error, retries, recoveringProvider = false) {
  if (!error.retryable) return null;
  const delays =
    error.providerUnavailable || recoveringProvider
      ? [3000, 15000, 45000, 120000, 240000, 480000, 900000]
      : [2000, 4000, 8000];
  if (retries >= delays.length) return null;
  return Math.max(delays[retries], Math.min(error.retryAfterMs || 0, 900000));
}
export function modelRequestMessages(
  bot,
  messages,
  tools,
  body = applyReasoning({ ...bot.extraBody }, bot),
) {
  return modelProtocol(messages, {
    requireReasoning:
      (bot.provider === "deepseek" || bot.reasoningProtocol === "deepseek") &&
      (/^(deepseek-flash|deepseek-v4|deepseek-reasoner)/i.test(bot.model) ||
        body.thinking?.type === "enabled") &&
      body.thinking?.type !== "disabled" &&
      tools.length > 0,
  });
}
export function modelRequestBody(bot, messages, tools) {
  const body = applyOutputLimit(
    applyReasoning(
      {
        ...(bot.extraBody || {}),
        model: bot.model,
        messages,
        stream: false,
        ...(tools.length ? { tools } : {}),
        ...(bot.temperature != null ? { temperature: bot.temperature } : {}),
      },
      bot,
    ),
    bot,
  );
  body.messages = modelRequestMessages(bot, messages, tools, body);
  if (bot._requestToolChoice === "none") body.tool_choice = "none";
  return body;
}

export async function complete(
  bot,
  messages,
  tools,
  key,
  signal,
  onUsage = () => {},
) {
  if (bot._modelUnavailable) throw new ModelError(bot._modelUnavailable);
  if (!bot.baseUrl || !bot.model)
    throw new ModelError("请先在「设置与连接 → 共享模型库」接入模型。");
  const url = new URL(bot.baseUrl.replace(/\/+$/, "") + "/chat/completions");
  if (
    !["https:", "http:"].includes(url.protocol) ||
    (url.protocol === "http:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    throw new ModelError("API 地址需要 HTTPS；本机推理接口可以使用 HTTP");
  const body = modelRequestBody(bot, messages, tools);
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.any([
        signal || new AbortController().signal,
        // Large thinking/output windows can legitimately take more than 2 min.
        // User pause/cancel still aborts immediately through the other signal.
        AbortSignal.timeout(
          outputLimit(bot) == null || outputLimit(bot) >= 65536
            ? 1_800_000
            : 120_000,
        ),
      ]),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw Object.assign(
      new ModelError("模型连接失败或超时，请检查接口地址和网络", true),
      { providerUnavailable: true },
    );
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new ModelError(
      "模型接口返回了重定向，未向其他地址转发对话；请在连接设置中填写最终 API 地址。",
    );
  }
  if (!response.ok) {
    let hint = "";
    let outputLimitRejected = false;
    try {
      const reader = response.body?.getReader();
      if (reader) {
        const chunks = [];
        let size = 0;
        try {
          while (size <= 16384) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size <= 16384) chunks.push(value);
          }
        } finally {
          await reader.cancel();
        }
        if (size <= 16384) {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          hint = providerErrorHint(body);
          outputLimitRejected =
            [400, 422].includes(response.status) &&
            /max[_ -]?(?:(?:completion|output)[_ -]?)?tokens/i.test(
              `${body?.error?.param || ""} ${body?.error?.message || ""}`,
            );
        }
      }
    } catch {}
    const retryAfter = response.headers.get("retry-after");
    const retryAfterMs = !retryAfter
      ? 0
      : /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1000
        : Math.max(0, Date.parse(retryAfter) - Date.now()) || 0;
    throw Object.assign(
      new ModelError(
        `模型接口返回 HTTP ${response.status}${response.status === 401 ? "：请检查 API Key" : response.status === 429 ? "：请求限流或额度不足" : hint}`,
        response.status === 429 || response.status >= 500,
      ),
      {
        outputLimitRejected,
        providerUnavailable: [502, 503, 504].includes(response.status),
        retryAfterMs,
      },
    );
  }
  let data;
  try {
    data = await response.json();
  } catch (error) {
    // fetch resolves after headers. A later disconnect has not delivered a
    // complete model turn and must not fail/cancel its existing child work.
    if (signal?.aborted) throw error;
    if (error instanceof SyntaxError)
      throw new ModelError(
        "模型接口返回了无效 JSON；未执行响应中的工具，请检查服务商接口。",
      );
    throw Object.assign(
      new ModelError(
        "模型响应接收中断，将有限重试本次请求；已执行的操作不会重放。",
        true,
      ),
      { responseInterrupted: true },
    );
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new ModelError(
      "模型接口响应格式无效；未执行响应中的工具，请检查服务商接口。",
    );
  const choice = data.choices?.[0];
  const message = choice?.message || {};
  const interrupted =
    choice?.finish_reason &&
    !["stop", "tool_calls"].includes(choice.finish_reason);
  if (data.usage) onUsage(data.usage);
  if (!interrupted && !message.content && !message.tool_calls?.length)
    throw new ModelError(
      "模型未返回内容或有效的工具调用；将有限重试本次模型请求，已执行工具不会重放。",
      true,
    );
  return {
    role: "assistant",
    content: message.content ?? null,
    ...(interrupted ? { _finishReason: String(choice.finish_reason) } : {}),
    ...(message.tool_calls?.length
      ? {
          tool_calls: message.tool_calls.map((c) => ({
            id: c.id,
            type: "function",
            function: {
              name: c.function.name,
              arguments: c.function.arguments,
            },
          })),
        }
      : {}),
    ...(typeof message.reasoning_content === "string"
      ? { reasoning_content: message.reasoning_content }
      : {}),
  };
}
