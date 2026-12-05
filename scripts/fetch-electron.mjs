// Optional recovery helper for slow Electron release downloads on Windows.
// Fetch bounded byte ranges, validate the official SHA-256, then unpack locally.
import { spawn } from "node:child_process";
import { promises as fs, createReadStream, createWriteStream } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { once } from "node:events";
const root = process.cwd();
const version = JSON.parse(
  await fs.readFile("node_modules/electron/package.json", "utf8"),
).version;
const name = `electron-v${version}-win32-x64.zip`;
const checksums = await fs.readFile("electron-checksums.txt", "utf8");
const expected = checksums
  .split(/\r?\n/)
  .map((line) => line.trim().split(/\s+/))
  .find((parts) => parts[1]?.replace(/^\*/, "") === name)?.[0];
if (!expected || !/^[a-f0-9]{64}$/.test(expected))
  throw new Error("Official checksum missing");
const size = Number(process.argv[2]);
if (!Number.isSafeInteger(size) || size < 1000000)
  throw new Error("Pass the Content-Length verified from the official release");
const url = `https://cdn.npmmirror.com/binaries/electron/v${version}/${name}`;
const directory = path.join(root, ".local", "downloads", `parts-${version}`);
await fs.mkdir(directory, { recursive: true });
const partSize = 1024 * 1024;
const total = Math.ceil(size / partSize);
let next = 0;
let complete = 0;
const run = (args) =>
  new Promise((resolve, reject) => {
    const child = spawn("curl.exe", args, {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let error = "";
    child.stderr.on("data", (d) => {
      error += d;
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(error || `curl ${code}`)),
    );
  });
async function worker() {
  while (next < total) {
    const index = next++;
    const start = index * partSize;
    const end = Math.min(size, start + partSize) - 1;
    const part = path.join(directory, `${index}.part`);
    if ((await fs.stat(part).catch(() => null))?.size !== end - start + 1) {
      await run([
        "--fail",
        "--location",
        "--silent",
        "--show-error",
        "--retry",
        "2",
        "--max-time",
        "100",
        "--max-filesize",
        String(end - start + 1),
        "--range",
        `${start}-${end}`,
        "--output",
        part,
        url,
      ]);
      if ((await fs.stat(part)).size !== end - start + 1)
        throw new Error(`Invalid range ${index}`);
    }
    complete++;
    if (complete % 8 === 0 || complete === total)
      console.log(`Electron download: ${complete}/${total} parts`);
  }
}
await Promise.all(Array.from({ length: 24 }, worker));
const zip = path.join(root, ".local", "downloads", name);
const output = createWriteStream(zip);
const checksum = createHash("sha256");
for (let i = 0; i < total; i++)
  for await (const chunk of createReadStream(
    path.join(directory, `${i}.part`),
  )) {
    checksum.update(chunk);
    if (!output.write(chunk)) await once(output, "drain");
  }
output.end();
await once(output, "finish");
if (checksum.digest("hex") !== expected)
  throw new Error("SHA-256 mismatch: do not use this archive");
const destination = path.join(root, "node_modules", "electron", "dist");
if (!destination.startsWith(root + path.sep))
  throw new Error("Invalid extraction destination");
await new Promise((resolve, reject) => {
  const child = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Expand-Archive -LiteralPath $env:XIAOYI_ZIP -DestinationPath $env:XIAOYI_DEST -Force",
    ],
    {
      env: { ...process.env, XIAOYI_ZIP: zip, XIAOYI_DEST: destination },
      windowsHide: true,
      stdio: "inherit",
    },
  );
  child.on("error", reject);
  child.on("exit", (code) =>
    code === 0 ? resolve() : reject(new Error("Extraction failed")),
  );
});
await fs.writeFile(
  path.join(root, "node_modules", "electron", "path.txt"),
  "electron.exe",
);
console.log(
  `Electron ${version} installed. Official SHA-256 verified: ${expected}`,
);
