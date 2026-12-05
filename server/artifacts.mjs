import path from "node:path";
import { promises as fs, createReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";

// Serve verified, private snapshots. A workspace file can be overwritten by a
// later task or external editor while a client is downloading the old result.
export async function artifactSnapshot(store, artifact, source) {
  const resolveSource = () =>
    typeof source === "function" ? source() : source;
  if (!/^[a-f0-9]{64}$/i.test(artifact.sha256 || "")) return resolveSource();
  const directory = path.join(store.directory, "artifact-cache");
  const target = path.join(directory, artifact.sha256.toLowerCase());
  const digest = async (file) => {
    const sum = createHash("sha256");
    for await (const chunk of createReadStream(file)) sum.update(chunk);
    return sum.digest("hex");
  };
  try {
    if ((await digest(target)) === artifact.sha256.toLowerCase()) return target;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await fs.mkdir(directory, { recursive: true });
  const temporary = path.join(directory, `${randomUUID()}.pending`);
  try {
    await fs.copyFile(await resolveSource(), temporary);
    if ((await digest(temporary)) !== artifact.sha256.toLowerCase())
      throw Object.assign(
        new Error(
          "成果文件已变化，请重新核对版本；旧成果链接不会返回新的文件内容。",
        ),
        { artifactChanged: true },
      );
    try {
      await fs.link(temporary, target);
    } catch (error) {
      if (
        error.code !== "EEXIST" ||
        (await digest(target)) !== artifact.sha256.toLowerCase()
      )
        throw error;
    }
    return target;
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}
