import {
  createWriteStream,
  mkdirSync,
  readFileSync,
  createReadStream,
} from "node:fs";
import path from "node:path";
import archiver from "archiver";
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
mkdirSync("release", { recursive: true });
const outputPath = path.resolve(`release/小易 Bot Cloud ${version}.zip`);
const output = createWriteStream(outputPath);
const archive = archiver("zip", { zlib: { level: 9 } });
const done = new Promise((resolve, reject) => {
  output.on("close", resolve);
  output.on("error", reject);
  archive.on("error", reject);
});
archive.pipe(output);
for (const file of [
  "package.json",
  "package-lock.json",
  "index.html",
  "vite.config.mjs",
  "LICENSE",
  "NOTICE",
  "README.md",
])
  archive.append(createReadStream(file), { name: file });
for (const directory of [
  "server",
  "shared",
  "src",
  "public",
  "deploy",
  "docs",
  "assets/ocr",
])
  archive.directory(directory, directory);
for (const file of ["cloud-init.mjs", "cloud-server.mjs", "cloud-health.mjs"])
  archive.file(`scripts/${file}`, { name: `scripts/${file}` });
archive.file(".dockerignore", { name: ".dockerignore" });
await archive.finalize();
await done;
console.log(
  `Cloud deployment bundle: ${outputPath} (${archive.pointer()} bytes). No local databases, API credentials or browser profiles included.`,
);
