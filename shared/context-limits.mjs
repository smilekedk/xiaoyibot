// Verified against https://api-docs.deepseek.com/zh-cn/quick_start/pricing/ on 2026-10-31.
// 200k UTF-16 characters use at most 600k UTF-8 bytes; leave room for the
// official 384k output window and protocol overhead within its 1M context.
export function contextMode(bot = {}) {
  return (
    bot.contextMode ||
    (bot.contextBudget && bot.contextBudget !== 60000 ? "custom" : "auto")
  );
}
export function contextBudget(bot = {}) {
  if (contextMode(bot) === "custom") return Number(bot.contextBudget) || 60000;
  let host = "";
  try {
    host = new URL(bot.baseUrl).hostname;
  } catch {}
  return host === "api.deepseek.com" &&
    /^(deepseek-flash|deepseek-v4-(?:flash|pro)|deepseek-v4-flash-vision-exp)$/.test(
      bot.model || "",
    )
    ? 200000
    : 60000;
}
