import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./store.mjs";
import { Vault } from "./vault.mjs";
import { Runtime } from "./runtime.mjs";
import { serve } from "./http.mjs";
import { acquireInstanceWithRetry } from "./instance.mjs";
import { executionConfig } from "./execution-config.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const execution = executionConfig();
const directory = process.env.XIAOYI_DATA || path.join(root, ".local");
const release = await acquireInstanceWithRetry(directory);
process.on("exit", release);
const store = new Store(directory);
const vault = new Vault(directory, { masterKey: execution.vaultKey });
vault.redact(""); // Fail startup if the supplied key cannot decrypt existing credentials.
if (execution.token) vault.rememberTransient(execution.token);
const runtime = new Runtime(store, vault, {
  seedBotKind: "main",
  executionMode: execution.mode,
  browserHeadless: true,
});
runtime.on("runtime-error", (error) =>
  console.error("调度器错误:", error.message),
);
const api = await serve(runtime, {
  port: Number(process.env.XIAOYI_PORT || 43721),
  devOrigin: process.env.XIAOYI_DEV_ORIGIN || "",
  ...execution,
});
console.log(`小易 Bot 已启动：${api.url}`);
process.parentPort?.postMessage({ type: "ready", url: api.url });
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await runtime.close();
  await api.close();
  store.close();
  release();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.parentPort?.on("message", (event) => {
  if (event.data?.type === "shutdown") shutdown();
});
