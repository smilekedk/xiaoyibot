// Independent web services: the reasoning model can use any provider.
// Protocol: https://api-docs.deepseek.com/zh-cn/guides/search/
import { setTimeout as delay } from "node:timers/promises";

export function canReuseDeepSeekKey(bot) {
  try {
    const url = new URL(bot.baseUrl);
    return (
      bot.provider === "deepseek" &&
      url.origin === "https://api.deepseek.com" &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export function webServiceKey(bot, vault) {
  if (bot.webKeySource === "model") {
    if (!canReuseDeepSeekKey(bot))
      throw new Error(
        "仅 DeepSeek 官方模型连接可以复用模型 Key；其他服务商请单独配置 DeepSeek 搜索 Key。",
      );
    const key = vault.get(
      bot.modelConnectionId
        ? `model:${bot.modelConnectionId}`
        : bot.ownerBotId || bot.id,
    );
    if (!key)
      throw new Error("请先在共享模型库为绑定的 DeepSeek 连接填写 API Key。");
    return key;
  }
  const key = vault.get(`web:${bot.ownerBotId || bot.id}`);
  if (!key)
    throw new Error(
      "请在 Bot 设置的「网络搜索与网页读取」中填写 DeepSeek 搜索 API Key。",
    );
  return key;
}

export async function deepSeekWeb(
  operation,
  input,
  { bot, runtime, signal, checkpoint },
) {
  if (!bot.permissions.network) throw new Error("此 Bot 没有网络权限");
  if (!["search", "fetch"].includes(operation))
    throw new Error("不支持的网络接口");
  // Choosing another reasoning model does not rebind the owner's search Key.
  for (let attempt = 0; attempt < 3; attempt++) {
    checkpoint?.(true);
    // Delays and DNS checks can outlive a rebind. Fetch the current owner's
    // routing and its secret together on every actual request.
    const credentialBot = runtime.store.get(
      "bots",
      bot.ephemeral ? bot.ownerBotId : bot.id,
    );
    if (
      !credentialBot?.permissions?.network ||
      credentialBot.webProvider !== "deepseek"
    )
      throw new Error("当前 Bot 的 DeepSeek 网络服务未启用。");
    const key = webServiceKey(credentialBot, runtime.vault);
    let response;
    try {
      response = await fetch(`https://api.deepseek.com/v1/tools/${operation}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(input),
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      // A network failure can occur after the provider accepted a paid request.
      throw new Error(
        "DeepSeek 网络服务连接失败或超时；未自动重复提交，请检查网络后重试。",
      );
    }
    if ([408, 429].includes(response.status) || response.status >= 500) {
      await response.body?.cancel();
      if (attempt < 2) {
        await delay(500 * 2 ** attempt, undefined, { signal });
        continue;
      }
    }
    if (!response.ok) {
      await response.body?.cancel();
      const detail = {
        401: "请检查搜索 API Key",
        402: "账户余额不足",
        403: "目标网页被服务商拒绝",
        404: "目标网页无法抓取，可尝试浏览器访问",
        429: "请求限流，请稍后重试",
      }[response.status];
      // Error bodies may echo the Key, query or remote page. Do not log them.
      throw new Error(
        `DeepSeek ${operation === "search" ? "搜索" : "抓取"}返回 HTTP ${response.status}${detail ? `：${detail}` : ""}`,
      );
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("DeepSeek 网络服务返回空响应");
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 5_000_000) {
        await reader.cancel();
        throw new Error("网页响应超过 5 MB，请使用浏览器读取。");
      }
      chunks.push(value);
    }
    let data;
    try {
      data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new Error("DeepSeek 网络服务返回了无效 JSON");
    }
    if (operation === "search" && !Array.isArray(data?.results))
      throw new Error("DeepSeek 搜索结果格式无效");
    if (operation === "fetch" && typeof data?.content !== "string")
      throw new Error("DeepSeek 网页正文格式无效");
    return data;
  }
}
