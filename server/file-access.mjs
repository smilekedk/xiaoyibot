import path from "node:path";
import { promises as fs } from "node:fs";
import { validOperationPolicy } from "../shared/operation-policy.mjs";
import { assertWorkspaceScope } from "./workspace.mjs";
export const recoveryFolder = (name) =>
  /^\.xiaoyi-deleted-[a-z0-9]{6}$/i.test(name);
export function containedPath(root, target) {
  const rel = path.relative(root, target);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}
export async function fileTarget(runtime, input, write = false) {
  if (
    typeof input !== "string" ||
    /[\x00-\x1f]/.test(input) ||
    /^\\\\/.test(input) ||
    (process.platform === "win32" &&
      input.replace(/^[A-Za-z]:[\\/]/, "").includes(":"))
  )
    throw new Error(
      "请使用普通本机文件路径，不支持网络共享、设备路径或备用数据流。",
    );
  const root = await fs.realpath(runtime.workspace);
  assertWorkspaceScope(root, await fs.realpath(runtime.store.directory));
  const requested = path.resolve(root, input || ".");
  let existing = requested;
  while (true) {
    try {
      await fs.lstat(existing);
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw error;
      existing = parent;
    }
  }
  const target = path.resolve(
    await fs.realpath(existing),
    path.relative(existing, requested),
  );
  if (target.split(path.sep).some(recoveryFolder))
    throw new Error("此目录保存删除前的原件，请用户在文件管理器中恢复。");
  const inside = containedPath(root, target);
  if (!inside) {
    if (
      !path.isAbsolute(input) ||
      !validOperationPolicy(
        runtime.store.get("settings", "global")?.operationPolicy,
      )
    )
      throw new Error(
        "路径超出授权工作区域；需要先选择统一授权模式，并明确提供工作区外的绝对路径申请授权。",
      );
    if (containedPath(await fs.realpath(runtime.store.directory), target))
      throw new Error("Bot 文件工具不能访问应用数据库和凭据目录。");
  }
  const protectedFiles = [
    runtime.vault.file,
    path.join(runtime.store.directory, ".vault-key"),
    process.env.XIAOYI_CLOUD_TOKEN_FILE,
    process.env.XIAOYI_VAULT_KEY_FILE,
  ].filter(Boolean);
  for (const file of protectedFiles) {
    let canonical;
    try {
      canonical = await fs.realpath(file);
    } catch {
      canonical = path.resolve(file);
    }
    if (containedPath(canonical, target))
      throw new Error("Bot 文件工具不能访问运行凭据。");
  }
  if (!write) await fs.stat(target);
  return { target, inside };
}
export const fileResource = (target) =>
  `file:${process.platform === "win32" ? target.toLowerCase() : target}`;
