import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
for (const dir of ["server", "shared", "desktop", "scripts", "test"]) {
  for (const file of readdirSync(dir).filter((f) => /\.(mjs|cjs)$/.test(f))) {
    const result = spawnSync(process.execPath, ["--check", `${dir}/${file}`], {
      stdio: "inherit",
    });
    if (result.status) process.exit(result.status);
  }
}
console.log("JavaScript 语法检查通过");
