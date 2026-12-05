import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
const directory = path.resolve(process.argv[2] || ".cloud");
mkdirSync(directory, { recursive: true, mode: 0o700 });
for (const [name, value] of [
  ["cloud-token", randomBytes(32).toString("base64url")],
  ["vault-key", randomBytes(32).toString("hex")],
  ["server.env", "XIAOYI_DOMAIN=bot.example.com"],
]) {
  try {
    writeFileSync(path.join(directory, name), `${value}\n`, {
      flag: "wx",
      mode: name === "server.env" ? 0o600 : 0o444,
    });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}
console.log(
  `云端配置保存在 ${directory}。已有文件未覆盖。以后设置 server.env 中的域名；客户端连接密钥位于 cloud-token。请保管 vault-key，恢复凭据时需要同一密钥。`,
);
