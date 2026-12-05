import { readFileSync } from "node:fs";
const key = readFileSync(process.env.XIAOYI_CLOUD_TOKEN_FILE, "utf8").trim();
const response = await fetch(
  `http://127.0.0.1:${process.env.XIAOYI_PORT || 43721}/api/health`,
  {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(4000),
  },
);
if (!response.ok || (await response.json()).mode !== "cloud") process.exit(1);
