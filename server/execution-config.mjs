import { readFileSync } from "node:fs";
import { executionOrigin, validateCloudToken } from "../shared/execution.mjs";

export function executionConfig(env = process.env) {
  const mode = env.XIAOYI_EXECUTION_MODE || "local";
  if (!["local", "cloud"].includes(mode))
    throw new Error("XIAOYI_EXECUTION_MODE 只能为 local 或 cloud。");
  if (mode === "local") return { mode, host: "127.0.0.1" };
  const secret = (name) =>
    env[`${name}_FILE`]
      ? readFileSync(env[`${name}_FILE`], "utf8").trim()
      : env[name];
  const token = validateCloudToken(secret("XIAOYI_CLOUD_TOKEN"));
  const vaultKey = secret("XIAOYI_VAULT_KEY");
  if (!/^[a-fA-F0-9]{64}$/.test(vaultKey || ""))
    throw new Error(
      "云端运行必须配置独立的 32 字节加密主密钥 XIAOYI_VAULT_KEY_FILE。",
    );
  const publicOrigin = executionOrigin(env.XIAOYI_PUBLIC_ORIGIN || "");
  return {
    mode,
    token,
    vaultKey,
    publicOrigin,
    host: env.XIAOYI_HOST || "127.0.0.1",
  };
}
