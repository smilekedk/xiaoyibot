import path from "node:path";
import { promises as fs, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";

// Resolve the existing ancestor before mkdir so a rejected nested selection
// never creates folders inside a different workspace, including junctions.
export function canonicalWorkspacePath(input) {
  const target = path.resolve(input);
  let existing = target;
  while (true) {
    try {
      return path.resolve(
        realpathSync(existing),
        path.relative(existing, target),
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw error;
      existing = parent;
    }
  }
}

export function workspacePathsOverlap(a, b) {
  const contains = (root, target) => {
    const rel = path.relative(root, target);
    return (
      !rel ||
      (rel !== ".." &&
        !rel.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(rel))
    );
  };
  return contains(a, b) || contains(b, a);
}

export function sameDirectory(a, b) {
  const normalize = (value) =>
    process.platform === "win32"
      ? path.resolve(value).toLowerCase()
      : path.resolve(value);
  return normalize(a) === normalize(b);
}

export function assertWorkspaceScope(directory, dataDirectory) {
  const contains = (root, target) => {
    const relative = path.relative(root, target);
    return (
      !relative ||
      (!relative.startsWith(`..${path.sep}`) &&
        relative !== ".." &&
        !path.isAbsolute(relative))
    );
  };
  const reject = (message) => {
    throw Object.assign(new Error(message), { invalidWorkspace: true });
  };
  if (contains(directory, dataDirectory))
    reject(
      "工作区域不能包含应用数据目录，请选择独立文件夹或原有的 workspace 子目录",
    );
  const profile = path.join(dataDirectory, "browsers");
  let canonicalProfile = profile;
  try {
    canonicalProfile = realpathSync(profile);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const reserved of new Set([profile, canonicalProfile])) {
    if (contains(reserved, directory) || contains(directory, reserved))
      reject(
        "工作区域不能包含浏览器资料等内部数据，请选择独立文件夹或原有的 workspace 子目录",
      );
  }
}

export async function prepareWorkspace(value, dataDirectory) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    !path.isAbsolute(value.trim()) ||
    /[\x00-\x1f]/.test(value)
  )
    throw new Error("请输入完整的文件夹路径，例如 D:\\小易工作区");
  const selected = path.resolve(value.trim());
  const data = await fs.realpath(dataDirectory);
  const guard = (directory) => assertWorkspaceScope(directory, data);
  guard(selected);
  let probe;
  try {
    await fs.mkdir(selected, { recursive: true });
    const canonical = await fs.realpath(selected);
    guard(canonical);
    if (!(await fs.stat(canonical)).isDirectory())
      throw new Error("所选路径不是文件夹");
    const entries = await fs.opendir(canonical);
    await entries.close();
    const checkFile = path.join(
      canonical,
      `.xiaoyi-write-check-${randomUUID()}`,
    );
    await fs.writeFile(checkFile, "", { flag: "wx" });
    probe = checkFile;
    await fs.unlink(probe);
    probe = null;
    return canonical;
  } catch (error) {
    throw new Error(`无法使用这个工作区域：${error.message}`);
  } finally {
    if (probe) await fs.unlink(probe).catch(() => {});
  }
}
