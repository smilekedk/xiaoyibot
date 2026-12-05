import { sameDirectory } from "./workspace.mjs";

// Copies retain an explicit, executor-created lineage. Equal hashes alone do
// not make an old image or a different workspace's image eligible.
export function generatedImageOrigin(runtime, task, artifact) {
  const seen = new Set();
  let current = artifact?.id && runtime.store.get("artifacts", artifact.id);
  let expectedHash = artifact?.sha256;
  while (current && seen.size < 16 && !seen.has(current.id)) {
    seen.add(current.id);
    if (
      current.external ||
      current.mediaKind !== "image" ||
      !current.sha256 ||
      current.sha256 !== expectedHash ||
      !sameDirectory(
        current.workspace || runtime.workspace,
        runtime.workspace,
      ) ||
      runtime.store.taskSummary(current.taskId)?.rootId !== task.rootId ||
      runtime.store.taskSummary(current.taskId)?.knowledgeContext
        ?.siteOrigin !== task.knowledgeContext?.siteOrigin
    )
      return;
    const job =
      current.mediaJobId && runtime.store.get("mediaJobs", current.mediaJobId);
    if (
      job?.kind === "image" &&
      job.status === "completed" &&
      job.taskId === current.taskId &&
      job.artifactIds?.includes(current.id)
    )
      return current;
    if (current.imageTransform) {
      const change = current.imageTransform;
      if (
        change.kind !== "encode" ||
        !["png", "jpeg", "webp"].includes(change.format) ||
        change.resultSha256 !== current.sha256 ||
        !/^[a-f0-9]{64}$/i.test(change.sourceSha256 || "") ||
        current.image?.mime !== `image/${change.format}`
      )
        return;
      expectedHash = change.sourceSha256;
    } else expectedHash = current.sha256;
    current =
      current.sourceArtifactId &&
      runtime.store.get("artifacts", current.sourceArtifactId);
  }
}
