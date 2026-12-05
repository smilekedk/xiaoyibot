// A bounded API worker, explicitly selected with spawn_image_agent. It never
// expands a simple generation request into OCR, shell scripts or publication.
export const imageWorkerTools = new Set([
  "media_generate",
  "wait_for_media",
  "media_status",
]);
export const isImageWorker = (task) =>
  task?.source === "temporary-agent" &&
  task.agent?.taskType === "image_generation";

export function imageWorkerStep(runtime, task, assistant) {
  if (!isImageWorker(task)) return;
  if (task.steering?.length || task.teamInbox?.length) return { blocked: true };
  const call = assistant?.tool_calls?.at(-1);
  const committed = call && runtime.store.call(`${task.id}:${call.id}`);
  if (!committed || committed.status !== "done")
    throw new Error(
      "图片生成调用未完成，需上级检查工具可用性；不会改为模型自行执行其他操作。",
    );
  let receipt;
  try {
    receipt = JSON.parse(committed.result);
  } catch {
    /* Validate persisted state below. */
  }
  const jobs = runtime.store
    .all("mediaJobs")
    .filter((j) => j.taskId === task.id && j.botId === task.botId);
  if (jobs.length !== 1)
    throw new Error(
      "图片生成分支未取得唯一生成回执；已有记录保留，不会自动重新提交。" +
        String(receipt?.error || "").slice(0, 400),
    );
  const job = jobs[0];
  if (runtime.media.pendingFor(task.id).length) {
    return {
      wait: {
        role: "assistant",
        _internal: true,
        content: null,
        tool_calls: [
          {
            id: "collect_image_" + job.id,
            type: "function",
            function: {
              name: "wait_for_media",
              arguments: JSON.stringify({ jobIds: [job.id] }),
            },
          },
        ],
      },
    };
  }
  if (
    job.kind !== "image" ||
    job.status !== "completed" ||
    !job.artifactIds?.length
  )
    throw new Error(
      "图片生成未完成：" + String(job.error || job.status).slice(0, 400),
    );
  const artifacts = job.artifactIds.map((id) =>
    runtime.store.get("artifacts", id),
  );
  if (
    artifacts.some(
      (a) =>
        !a ||
        a.taskId !== task.id ||
        a.mediaJobId !== job.id ||
        !a.sha256 ||
        !a.image?.width ||
        !a.image?.height,
    )
  )
    throw new Error("生成回执缺少可核对的图片版本或像素信息。");
  return {
    result:
      "图片已由媒体 API 生成并保存在本工作区。以下是实际文件回执；不代表已做目视检查、内容审核或网站上传。\n" +
      JSON.stringify({
        jobId: job.id,
        artifacts: artifacts.map((a) => runtime.artifactInfo(a)),
      }),
  };
}
