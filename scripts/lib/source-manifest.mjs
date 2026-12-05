import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
const digest = (value) => createHash("sha256").update(value).digest("hex");
export function sourceManifest(root = process.cwd()) {
  const files = [];
  const visit = (relative) => {
    const full = path.join(root, relative),
      stat = fs.lstatSync(full);
    if (stat.isSymbolicLink())
      throw Error("Source manifest cannot follow a symlink: " + relative);
    if (stat.isDirectory())
      for (const name of fs.readdirSync(full).sort())
        visit(path.posix.join(relative, name));
    else files.push({ file: relative, sha256: digest(fs.readFileSync(full)) });
  };
  for (const dir of [
    "server",
    "shared",
    "src",
    "desktop",
    "scripts",
    "test",
    "assets",
  ])
    visit(dir);
  for (const file of [
    "package.json",
    "package-lock.json",
    "index.html",
    "vite.config.mjs",
    "README.md",
  ])
    visit(file);
  files.sort((a, b) => a.file.localeCompare(b.file));
  return {
    version: JSON.parse(fs.readFileSync(path.join(root, "package.json")))
      .version,
    at: new Date().toISOString(),
    manifestHash: digest(JSON.stringify(files)),
    files,
  };
}
export function verifySourceManifest(manifest, root = process.cwd()) {
  const current = sourceManifest(root);
  if (
    current.version !== manifest.version ||
    current.manifestHash !== manifest.manifestHash
  )
    throw Error(
      "Reviewed source tree changed, including added or removed files",
    );
  return current;
}
