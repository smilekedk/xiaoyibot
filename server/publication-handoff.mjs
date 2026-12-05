import { hash } from "./runtime.mjs";
import { automaticEditorialTask } from "./editorial-handoff.mjs";
import { deliverOnVerification } from "./work-instructions.mjs";
import { knownUpload } from "./upload-receipts.mjs";
import { sameDirectory } from "./workspace.mjs";
import { reviewedFields } from "./reviewed-publication.mjs";
import { publicationBodyPendingOnly } from "./publication-address.mjs";

const parsed = (value) => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};
const sameFile = (a, b) =>
  typeof a === "string" && typeof b === "string" && sameDirectory(a, b);
const successful = (call) =>
  call?.status === "done" &&
  !parsed(call.result)?.error &&
  parsed(call.result)?.status === "completed";

// Reuse only the structure of a verified page in this Bot's own site/workspace.
// The current signed manuscript, actual selected upload and live HTTP bytes
// still go through the ordinary verification tool and permission checks.
export function publicationVerificationHandoff(runtime, task) {
  try {
    return verifiedHandoff(runtime, task);
  } catch {
    return;
  } // Legacy/incomplete receipts fall back to normal model handling.
}
function verifiedHandoff(runtime, task) {
  if (
    !automaticEditorialTask(task) ||
    !deliverOnVerification(task) ||
    task.publicationVerification
  )
    return;
  const submissions = Object.values(task.publicationSubmissions || {}).filter(
    (s) => s.state !== "rejected",
  );
  if (submissions.length !== 1) return;
  const submission = submissions[0],
    origin = task.knowledgeContext.siteOrigin;
  const bodyPendingOnly = publicationBodyPendingOnly(
    runtime.store,
    task.id,
    submission,
  );
  if (
    (!bodyPendingOnly &&
      !["responded", "network_error", "http_error"].includes(
        submission.state,
      )) ||
    submission.origin !== origin ||
    !submission.reviewedPath ||
    !submission.reviewedSha256
  )
    return;
  if (
    runtime.agents.pendingResults(task.id).length ||
    runtime.media.pendingFor(task.id).length
  )
    return;
  const publish = runtime.store.call(submission.callId),
    receipt = parsed(publish?.result);
  const signedFiles = submission.reviewedFiles?.length
    ? submission.reviewedFiles
    : [
        {
          path: submission.reviewedPath,
          sha256: submission.reviewedSha256,
          reviewId: submission.reviewId,
        },
      ];
  if (
    publish?.status !== "done" ||
    receipt?.status !== "completed" ||
    publish.taskId !== task.id ||
    !["browser_action", "browser_publish_reviewed"].includes(publish.name) ||
    receipt?.writeObservation?.state !== submission.state ||
    !receipt.writeObservation.requests?.length ||
    receipt.writeObservation.requests.some(
      (r) => r.status === "pending" || (r.bodyPending && !bodyPendingOnly),
    ) ||
    !receipt.writeObservation.requests.some(
      (r) =>
        ["POST", "PUT", "PATCH"].includes(r.method) &&
        r.status >= 200 &&
        r.status < 300,
    )
  )
    return;
  if (
    signedFiles.some((file) => {
      const review = runtime.store.get("contentReviews", file.reviewId);
      return (
        !file.sha256 ||
        !review?.independent ||
        review.verdict !== "pass" ||
        review.botId === task.botId ||
        review.rootId !== task.id ||
        runtime.store.taskSummary(review.taskId)?.status !== "completed" ||
        !review.files?.some(
          (f) => sameFile(f.path, file.path) && f.sha256 === file.sha256,
        )
      );
    })
  )
    return;
  const binding =
    task.reviewedPublicationDrafts?.[JSON.stringify([origin, submission.slug])];
  if (!binding) return;
  const fields = reviewedFields(binding);
  if (
    !fields.length ||
    fields.some(
      (f) =>
        !signedFiles.some(
          (file) => sameFile(f.path, file.path) && f.sha256 === file.sha256,
        ),
    )
  )
    return;
  const currentCalls = runtime.store.db
    .prepare("SELECT body FROM calls WHERE task_id=? ORDER BY rowid DESC")
    .all(task.id)
    .map((r) => parsed(r.body));
  const selected = currentCalls.find(
    (c) =>
      c?.name === "browser_select_uploaded_image" &&
      c.args?.pageId === publish.args?.pageId &&
      c.finishedAt <= publish.startedAt &&
      successful(c),
  );
  if (
    !selected ||
    !knownUpload(runtime.store, task, origin, selected.args.sha256)
  )
    return;
  const images = runtime
    .handoffInputs(task, { includeOwn: true })
    .filter(
      (a) =>
        !a.external &&
        a.sha256 === selected.args.sha256 &&
        sameDirectory(a.workspace || runtime.workspace, runtime.workspace) &&
        runtime.store.taskSummary(a.taskId)?.rootId === task.id,
    );
  const image = images.at(-1);
  if (!image) return;
  const prior = runtime.store.db
    .prepare(
      `SELECT id,body FROM task_summaries
    WHERE bot_id=? AND ephemeral=0 AND id=root_id AND status='completed' AND id<>?
      AND json_extract(body,'$.botWorkspaceId')=? AND json_extract(body,'$.conversationId')=?
      AND json_extract(body,'$.knowledgeContext.siteOrigin')=? AND COALESCE(json_extract(body,'$.knowledgeContext.groupId'),'')=''
      AND json_extract(body,'$.publicationVerification.passed')=1 ORDER BY created DESC LIMIT 1`,
    )
    .get(task.botId, task.id, task.botWorkspaceId, task.conversationId, origin);
  const previous = parsed(prior?.body),
    verification = previous?.publicationVerification;
  const call = verification?.callId && runtime.store.call(verification.callId),
    result = parsed(call?.result);
  const priorSubmissions = Object.values(
    previous?.publicationSubmissions || {},
  ).filter((s) => s.state !== "rejected");
  if (
    !call ||
    call.taskId !== prior.id ||
    call.status !== "done" ||
    call.name !== "web_verify_publication" ||
    !result?.passed ||
    priorSubmissions.length !== 1 ||
    priorSubmissions[0].origin !== origin ||
    priorSubmissions[0].verificationCallId !== call.id ||
    call.args?.sitemapUrl !== new URL("/sitemap.xml", origin).href ||
    !call.args?.pages?.length ||
    call.args.pages.length !== result.pages?.length ||
    !result.pages.every(
      (p) =>
        p.passed &&
        p.titleMatches &&
        p.cover?.matches &&
        new URL(p.url).origin === origin &&
        priorSubmissions[0].verifiedPublicUrls?.includes(p.url),
    )
  )
    return;
  const pages = call.args.pages.map((p) => {
    // Match the executed title/body bindings to exactly one current signed
    // file. Never infer ownership from file names, order or another task.
    const candidates = signedFiles.filter((file) =>
      [p.titlePointer, ...p.contentPointers].every((pointer) =>
        fields.some(
          (f) =>
            sameFile(f.path, file.path) &&
            f.sha256 === file.sha256 &&
            f.pointer === pointer,
        ),
      ),
    );
    if (candidates.length !== 1) return null;
    return {
      path: candidates[0].path,
      sha256: candidates[0].sha256,
      contentSelector: p.contentSelector,
      imageSelector: p.imageSelector,
      titlePointer: p.titlePointer,
      contentPointers: p.contentPointers,
      ...(p.language ? { language: p.language } : {}),
      ...(p.slugPointer ? { slugPointer: p.slugPointer } : {}),
      ...(p.metadataPointers ? { metadataPointers: p.metadataPointers } : {}),
      ...(p.linkPointers ? { linkPointers: p.linkPointers } : {}),
      ...(p.altPointer ? { altPointer: p.altPointer } : {}),
    };
  });
  if (
    pages.some((p) => !p) ||
    signedFiles.some(
      (file) =>
        !pages.some(
          (p) => sameFile(p.path, file.path) && p.sha256 === file.sha256,
        ),
    )
  )
    return;
  const titles = [
    ...new Map(
      fields
        .filter((f) => /(?:\/title$|^\/title\/|:title$)/.test(f.pointer))
        .map((f) => [JSON.stringify([f.path, f.sha256, f.pointer]), f]),
    ).values(),
  ];
  if (
    titles.length !== pages.length ||
    titles.some(
      (f) =>
        !pages.some(
          (page) =>
            page.titlePointer === f.pointer &&
            sameFile(page.path, f.path) &&
            page.sha256 === f.sha256,
        ),
    )
  )
    return;
  const args = {
    pages,
    image: { path: image.path, sha256: image.sha256 },
    sitemapUrl: new URL("/sitemap.xml", origin).href,
    finishTask: true,
  };
  const id = "publication_verify_" + hash(submission.callId).slice(0, 32),
    tool = runtime.tools.get("web_verify_publication");
  if (
    !tool ||
    !tool.validate(args) ||
    !runtime.groups.available(tool, runtime.getBot(task.botId), task) ||
    runtime.store.call(task.id + ":" + id) ||
    task.protocol.some((m) => m.tool_calls?.some((c) => c.id === id))
  )
    return;
  return {
    role: "assistant",
    _internal: true,
    content: null,
    tool_calls: [
      {
        id,
        type: "function",
        function: {
          name: "web_verify_publication",
          arguments: JSON.stringify(args),
        },
      },
    ],
  };
}
