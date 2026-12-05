export const EXECUTION_PROTOCOL = 1;
export function executionOrigin(value) {
  const url = new URL(String(value).trim());
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error(
      "服务器地址须为 HTTPS 来源地址，不含路径或账号；本机隧道可用 http://127.0.0.1:端口。",
    );
  return url.origin;
}
export function validateCloudToken(value) {
  if (!/^[A-Za-z0-9_-]{43,256}$/.test(value || ""))
    throw new Error(
      "连接密钥须为至少 43 位的随机密钥，请使用服务器初始化命令生成。",
    );
  return value;
}
