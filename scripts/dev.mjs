import { spawn } from "node:child_process";
const children = [];
const server = spawn(process.execPath, ["server/index.mjs"], {
  stdio: "inherit",
  env: { ...process.env, XIAOYI_DEV_ORIGIN: "http://127.0.0.1:5173" },
});
children.push(server);
const vite = spawn(
  process.execPath,
  ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1"],
  { stdio: "inherit" },
);
children.push(vite);
function close() {
  children.forEach((c) => c.kill());
}
process.on("SIGINT", close);
process.on("SIGTERM", close);
process.on("exit", close);
