import { hash, Suspend, TERMINAL } from "./runtime.mjs";
import { now } from "./store.mjs";
import { toolOutcome, browserWorkChanged } from "./read-evidence.mjs";
import {
  deliverOnVerification,
  editorialRole,
  privateArticleTask,
  singleArticleGoal,
  sitePreparationTask,
} from "./work-instructions.mjs";
import path from "node:path";
import { sameDirectory } from "./workspace.mjs";
import { generatedImageOrigin } from "./editorial-images.mjs";
import { publicationBodyPendingOnly } from "./publication-address.mjs";
import {
  manuscriptGaps,
  requiredLanguages,
  languageKey,
  manuscriptWork,
} from "./manuscripts.mjs";

const research = new Set([
  "bot_recall",
  "web_inspect",
  "web_search",
  "web_read",
  "web_inventory",
  "history_search",
  "history_read",
  "browser_read",
  "browser_open",
  "browser_tabs",
  "file_read",
  "file_list",
]);
const blocked = new Set([
  "paused",
  "waiting_approval",
  "waiting_user",
  "needs_attention",
]);
export const MAX_DRAFT_MEASUREMENTS = 6;
const needsCoordinator = (task) =>
  task?.status === "paused" &&
  ["handoff", "stalled", "coordinator"].includes(task.pauseReason) &&
  !task.pausedByParent;
export const hasUnexecutedToolMarkup = (text) =>
  /<\s*[｜|]{1,2}DSML[｜|]{1,2}\s*(?:calls|invoke)\b|<\s*(?:tool_call|function_calls)\b/i.test(
    String(text || ""),
  );

function samePublicationLanguage(edition, publicLanguage) {
  try {
    const expected = new Intl.Locale(edition);
    const actual = new Intl.Locale(publicLanguage);
    const expectedScript = expected.maximize();
    const actualScript = actual.maximize();
    return (
      expectedScript.language === actualScript.language &&
      expectedScript.script === actualScript.script &&
      (!expected.region || !actual.region || expected.region === actual.region)
    );
  } catch {
    return false;
  }
}

// Only previously named draft files are offered when an author has exhausted
// its research phase. A reference URL or an instruction to write in chat alone
// is not a file assignment. All actual writes still use the regular tool.
function assignedDraftPaths(task, workspace) {
  if (
    !task.parentId ||
    !["delegation", "temporary-agent"].includes(task.source)
  )
    return [];
  if (task.deliveryContract?.outputs?.length)
    return task.deliveryContract.outputs.map((output) => output.path);
  let originalGoal = (task.goal || "").replaceAll("\\", "/");
  if (task.followsTaskId) {
    // The engine quotes the previous delivery for continuity. Its historical
    // errors and mentioned filenames do not assign fresh output files.
    const quotedDelivery = originalGoal.search(
      /\n之前交付(?:（[^）\n]*）)?：/u,
    );
    const currentRequest = originalGoal.lastIndexOf("\n本次要求：");
    if (quotedDelivery >= 0 && currentRequest > quotedDelivery)
      originalGoal =
        originalGoal.slice(0, quotedDelivery) +
        originalGoal.slice(currentRequest);
  }
  const prefix = workspace.replaceAll("\\", "/").replace(/\/+$/, "");
  // A main Bot may name the configured absolute directory. Strip only that
  // exact directory at a path boundary, keeping outside locations excluded.
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const goal = originalGoal.replace(
    new RegExp(
      "(^|[\\s\\x60\"'“‘（(，、：:*])" + escapedPrefix + "/",
      process.platform === "win32" ? "gim" : "gm",
    ),
    "$1",
  );
  if (
    !/(?:file_write|实际落盘|写入文件|交付文件|交付物|保存(?:稿件|到文件)|save (?:the )?(?:draft|file)|write (?:the )?(?:draft|file))/i.test(
      goal,
    )
  )
    return [];
  const instructions = [
    goal,
    ...(task.protocol || [])
      .filter((m) => m.role === "user")
      .map((m) => m.content),
  ].join("\n");
  if (
    /(?:不要|禁止|不得|不准|无需|不能|不)(?:再|创建或)?(?:写入?文件|写任何文件|落盘)|只(?:在|用)聊天|(?:do not|don't|never) (?:write|create|save) (?:any |a )?files?|chat.only/i.test(
      instructions,
    )
  )
    return [];
  const folder =
    goal.match(
      /(?:^|[\s。；;【\[])(?:工作目录|交付目录|输出目录|目錄|目录|output directory|working directory|directory|folder)[】\]]?[ \t]*(?:[（(][^\n）)]{0,48}[）)])?[ \t:：`]*([\p{L}\p{N}_-]+(?:\/[\p{L}\p{N}_.-]+)*\/)(?=$|[\s`。，；;（(])/imu,
    )?.[1] || "";
  // An old draft explicitly named as a template is an input. Never offer
  // its path as a fallback destination when forcing an author to deliver.
  // A sole-output declaration is the deliverable contract. Reference files
  // and previous handoff receipts elsewhere in the goal remain inputs.
  const soleOutputs = Array.from(
    goal.matchAll(
      /(?:^|[\n。！？.!?])\s*(?:请|Please\s+)?(?:只(?:写(?:入)?|创建|保存|交付)|仅(?:写(?:入)?|保存)|only\s+(?:write|save|create)|(?:write|save|create)\s+only)(?:一(?:个|份)|该|这(?:个|份)|\s+(?:one|the|this))?\s*(?:文件|稿件|file)?[\s:：`"'*]*([\p{L}\p{N}_-][\p{L}\p{N}_.-]*(?:\/[\p{L}\p{N}_.-]+)*\.(?:json|md|txt))(?=$|[\s`"'’”()（）\[\]【】,，。；;：:*])/giu,
    ),
    (match) => match[1],
  );
  // A named output followed by "only this file" is equally explicit. Paths
  // subsequently named as required reading are not extra deliverables, even
  // when the coordinator omitted artifactIds from its delegation.
  for (const match of goal.matchAll(
    /(?:输出文件|交付文件|output file|deliverable)[\s:：`"']+([\p{L}\p{N}_-][\p{L}\p{N}_.-]*(?:\/[\p{L}\p{N}_.-]+)*\.(?:json|md|txt))(?=$|[\s`"'，,。；;（(])[^。\n]{0,80}?(?:只(?:写|保存|交付)|仅(?:写|保存))(?:这|该|此)(?:一)?(?:个|份)?文件/giu,
  ))
    soleOutputs.push(match[1]);
  let inputSection = false;
  const outputs = soleOutputs.length
    ? soleOutputs.join("\n")
    : goal
        // A coordinator may put a read-only reference and a new output in
        // one sentence. Classify their clauses rather than the whole line.
        .split(
          /\n|[；;。]|[,，]\s*(?=(?:然后|再|并|但)?\s*(?:用\s*file_write|写入|交付|输出|保存|创建|write\b|save\b|create\b))/iu,
        )
        .filter((line) => {
          const heading = line.match(/^\s*#{1,6}\s+(.+)/);
          if (heading)
            inputSection =
              /必读|证据包|输入|参考|\b(?:inputs?|reference|source material)\b/i.test(
                heading[1],
              ) &&
              !/交付|输出|\b(?:outputs?|deliverables?)\b/i.test(heading[1]);
          const reference =
            /参考|模板|只读|必读|只借(?:字段)?结构|read[ -]?only|\breference\b|\btemplate\b|\binputs?\b|jsonOutline\s*[:=]\s*true/i.test(
              line,
            );
          const output =
            /file_write|(?:写入|保存到|保存为|交付文件|输出文件|创建文件)|\b(?:write|save|create)\s+(?:a |the |new |output |file )/i.test(
              line,
            );
          return !inputSection && !(reference && !output);
        })
        .join("\n");
  const names = Array.from(
    outputs.matchAll(
      /(?:^|[\s`"'“‘（(，、：:*])([\p{L}\p{N}_-][\p{L}\p{N}_.-]*(?:\/[\p{L}\p{N}_.-]+)*\.(?:json|md|txt))(?=$|[\s`"'’”()（）\[\]【】,，。；;：:*])/giu,
    ),
    (m) => m[1],
  );
  const paths = [
    ...new Set(
      names
        .flatMap((n) => {
          if (n.includes("/")) return [n];
          const full = names.filter(
            (value) => value.includes("/") && path.posix.basename(value) === n,
          );
          return full.length ? full : [folder + n];
        })
        .filter((n) => !folder || n.startsWith(folder)),
    ),
  ];
  return paths.length <= 16
    ? paths.filter(
        (n) =>
          !n.split("/").some((p) => p === "." || p === "..") &&
          // Received source manuscripts are inputs, never required new files.
          // Editing an input uses the normal version-checked write tool, not
          // this bounded new-file fallback (which requires expectedHash="").
          !(task.inputArtifacts || []).some(
            (a) =>
              a.path &&
              sameDirectory(
                path.resolve(workspace, n),
                path.resolve(a.workspace || workspace, a.path),
              ),
          ),
      )
    : [];
}

function draftPathKey(workspace, file) {
  const resolved = path.resolve(workspace, file.replaceAll("\\", "/"));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export class WorkDelivery {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
  }
  observe(task, call) {
    const state = task.deliveryFlow || { queries: 0 };
    if (state.lastCall === call.id) return;
    let result = {};
    try {
      result = JSON.parse(call.result || "{}");
    } catch {}
    // Advancing from research to a delivered artifact or a formal review is a
    // real phase boundary. Polling the same receipt must not renew the budget.
    const milestones = [...(state.milestones || [])];
    const candidates = [];
    if (
      call.name === "request_content_review" &&
      result.requestId &&
      !result.error &&
      this.store.get("contentReviewRequests", result.requestId)?.taskId ===
        task.id
    )
      candidates.push(`review:${result.requestId}`);
    if (["media_generate", "wait_for_media"].includes(call.name)) {
      for (const job of Array.isArray(result) ? result : [result])
        if (
          job.status === "completed" &&
          job.id &&
          job.artifactIds?.length &&
          this.store.get("mediaJobs", job.id)?.taskId === task.id
        )
          candidates.push(`media:${job.id}`);
    }
    if (call.name === "wait_for_tasks" && Array.isArray(result)) {
      for (const receipt of result) {
        const child = this.store.get("tasks", receipt.id);
        if (child?.parentId !== task.id) continue;
        if (receipt.status === "completed" && child.status === "completed")
          candidates.push(`child:${child.id}`);
        // submit_work can arrive before the child's final assistant reply.
        for (const artifact of receipt.artifacts || []) {
          const stored = this.store.get("artifacts", artifact.id);
          if (stored?.taskId === child.id && stored.sha256 === artifact.sha256)
            candidates.push(`artifact:${stored.id}:${stored.sha256}`);
        }
      }
    }
    const advanced = candidates.some((key) => !milestones.includes(key));
    for (const key of candidates)
      if (!milestones.includes(key)) milestones.push(key);
    const isRead =
      research.has(call.name) ||
      (call.name === "http_request" && call.args?.method === "GET");
    const produced = [
      "browser_action",
      "browser_fill_from_file",
      "browser_publish_reviewed",
      "browser_select_uploaded_image",
    ].includes(call.name)
      ? browserWorkChanged(call, result)
      : [
          "file_write",
          "file_move",
          "file_copy",
          "review_decision",
          "submit_content_review",
        ].includes(call.name) && !toolOutcome(call, result).error;
    const revisions = [...(state.revisions || [])];
    if (
      task.parentId &&
      call.name === "file_write" &&
      produced &&
      result.sha256
    ) {
      let file = path.resolve(this.runtime.workspace, call.args.path);
      if (process.platform === "win32") file = file.toLowerCase();
      const previous = revisions.find((r) => r.file === file);
      if (previous) {
        previous.count++;
        previous.sha256 = result.sha256;
      } else revisions.push({ file, count: 0, sha256: result.sha256 });
    }
    this.store.patch("tasks", task.id, {
      // A committed assigned draft advances past research. Restore the
      // normal catalog so the author can finish remaining deliverables.
      ...(call.name === "file_write" &&
      produced &&
      result.sha256 &&
      task.deliveryReview?.draftCalls > 0 &&
      !task.deliveryReview?.revisionWrites?.length
        ? { deliveryReview: null }
        : {}),
      deliveryFlow: {
        ...state,
        lastCall: call.id,
        revisions: revisions.slice(-24),
        milestones: milestones.slice(-128),
        queries:
          produced || advanced ? 0 : (state.queries || 0) + Number(isRead),
        ...(produced || advanced ? { synthesisRounds: 0 } : {}),
        ...([
          "browser_action",
          "browser_fill_from_file",
          "browser_publish_reviewed",
          "browser_select_uploaded_image",
        ].includes(call.name) && result.completedActions !== undefined
          ? {
              browserReceipt: {
                ref: `call:${call.id}`,
                pageId: call.args.pageId,
                status: result.status,
                completedActions: result.completedActions,
                remainingActions: result.remainingActions,
                nextActionIndex: result.nextActionIndex,
                completed: result.completed,
                notExecuted: result.notExecuted,
                writeObservation: result.writeObservation,
                notices: result.notices,
                validationErrors: result.validationErrors,
                validationErrorCount: result.validationErrorCount,
              },
            }
          : {}),
      },
    });
  }
  start(task) {
    if (hasUnexecutedToolMarkup(task.stageDelivery?.content)) {
      this.store.patch("tasks", task.id, {
        stageDelivery: null,
        deliveryReview: null,
        deliveryFlow: { ...task.deliveryFlow, queries: 0, synthesisRounds: 0 },
      });
      this.runtime.record("invalid_stage_discarded", task.id, {
        reason:
          "旧版把未执行的工具标记误存为成果；原文保留在执行日志中，本次不再作为交付。",
      });
      task = this.store.get("tasks", task.id);
    }
    if (task.deliveryFlow) return;
    this.store.patch("tasks", task.id, { deliveryFlow: { queries: 0 } });
    for (const call of this.store.recentCalls(task.id, 80))
      if (call.status === "done")
        this.observe(this.store.get("tasks", task.id), call);
  }
  assignments(task) {
    return this.store.db
      .prepare(
        "SELECT body FROM task_summaries WHERE root_id=? AND json_extract(body,'$.parentId')=? ORDER BY seq",
      )
      .all(task.rootId || task.id, task.id)
      .map((row) => JSON.parse(row.body))
      .filter((t) => t.source !== "group-discussion")
      .sort(
        (a, b) =>
          Number(TERMINAL.includes(a.status) && a.agentResultCollected) -
          Number(TERMINAL.includes(b.status) && b.agentResultCollected),
      )
      .slice(0, 12)
      .map((t) => ({
        taskId: t.id,
        botId: t.botId,
        name: this.runtime.chatActor(t.botId).name,
        goal: t.goal.slice(0, 120),
        status: t.status,
        pauseReason: t.pauseReason,
        error: String(t.error || "").slice(0, 200),
        collected: Boolean(t.agentResultCollected),
        assignedLanguages: t.deliveryContract?.languages || [],
        outputFiles: (t.deliveryContract?.outputs || []).map(
          ({ path, language }) => ({ path, language }),
        ),
        stageRef: t.status === "completed" ? undefined : t.stageDelivery?.ref,
        resultAvailable: t.status === "completed",
        preview: String(
          t.status === "completed"
            ? t.result || ""
            : t.stageDelivery?.content || "",
        ).slice(0, 240),
        artifactCount: this.runtime.taskDeliveries(t.id).artifacts.length,
      }));
  }
  review(task) {
    if (task.source === "group-discussion" || task.reviewId) return false;
    if (task.contentReviewId) return false;
    // A new publication uses dependency/evidence state, not a shared counter
    // which turns twelve cached dedup lookups into a forced unresearched draft.
    if (task.executionVersion === 2 && (task.parentId || task.publicationPlan))
      return Boolean(
        task.deliveryReview ||
        task.flow?.reads?.stall?.repeatedSteps?.length >= 4 ||
        task.flow?.warning?.repeats >= 3,
      );
    // A blocked/uncollected child must not disable the parent's progress
    // guard. Waiting tasks don't request a model turn; an active parent that
    // keeps reading still needs to reconcile and use the results it has.
    return Boolean(
      task.deliveryReview ||
      (task.parentId &&
        task.deliveryFlow?.revisions?.some((r) => r.count >= 6)) ||
      (task.parentId &&
        privateArticleTask(this.store.get("tasks", task.rootId) || {}) &&
        editorialRole(task, this.runtime.getBot(task.botId) || {}) ===
          "writer" &&
        task.deliveryFlow?.revisions?.length > 0 &&
        (task.deliveryFlow?.queries || 0) >= 6) ||
      (task.deliveryFlow?.queries || 0) >=
        (sitePreparationTask(task, this.store) ? 8 : 24) ||
      ((task.deliveryFlow?.queries || 0) >= 12 &&
        this.draftTargets(task).length > 0) ||
      task.flow?.reads?.stall?.repeatedSteps?.length >= 4 ||
      task.flow?.warning?.repeats >= 3,
    );
  }
  draftTargets(task) {
    if (
      task.contentReviewRequestId ||
      task.reviewId ||
      task.stageDelivery ||
      (task.deliveryFlow?.revisions?.length &&
        !task.deliveryReview?.draftCalls) ||
      !task.parentId
    )
      return [];
    const root = this.store.get("tasks", task.rootId);
    if (
      !root?.knowledgeContext?.siteOrigin ||
      !singleArticleGoal(root.goal) ||
      !/发布|發佈|publish/i.test(root.goal)
    )
      return [];
    const bot = this.runtime.getBot(task.botId);
    if (
      !bot ||
      bot.permissions?.files === false ||
      this.runtime.accessMode(bot, task) === "read_only"
    )
      return [];
    const paths = assignedDraftPaths(task, this.runtime.workspace);
    if ((task.deliveryReview?.draftCalls || 0) >= paths.length + 1) return [];
    return paths.filter(
      (file) =>
        !(task.deliveryFlow?.revisions || []).some(
          (r) =>
            path
              .relative(this.runtime.workspace, r.file)
              .replaceAll("\\", "/") ===
            (process.platform === "win32" ? file.toLowerCase() : file),
        ),
    );
  }
  // Short-lived, bounded file creation across a forced handoff. Never replay
  // text as tool syntax, overwrite files, or execute half of an invalid batch.
  allowedDraftBatch(task, response, targets) {
    const calls = response.tool_calls;
    if (
      !targets.length ||
      !calls?.length ||
      hasUnexecutedToolMarkup(response.content)
    )
      return false;
    const writes = calls.filter((c) => c.function?.name === "file_write");
    const measurements = calls.filter((c) => c.function?.name === "text_stats");
    if (
      writes.length > targets.length ||
      (task.deliveryReview?.draftCalls || 0) + writes.length >
        assignedDraftPaths(task, this.runtime.workspace).length + 1
    )
      return false;
    if (
      (task.deliveryReview?.draftMeasures || 0) + measurements.length >
      MAX_DRAFT_MEASUREMENTS
    )
      return false;
    const paths = new Set();
    const destinations = new Set(
      targets.map((file) => draftPathKey(this.runtime.workspace, file)),
    );
    return calls.every((c) => {
      try {
        const args = JSON.parse(c.function.arguments);
        if (c.function?.name === "text_stats")
          return typeof args.text === "string" && args.text.length > 0;
        if (c.function?.name !== "file_write") return false;
        const file = draftPathKey(this.runtime.workspace, args.path);
        if (
          !destinations.has(file) ||
          paths.has(file) ||
          args.expectedHash !== "" ||
          typeof args.content !== "string" ||
          args.edits ||
          args.jsonEdits
        )
          return false;
        paths.add(file);
        return true;
      } catch {
        return false;
      }
    });
  }
  revisionTargets(task) {
    const root = this.store.taskSummary(task.rootId);
    const bot = this.runtime.getBot(task.botId);
    if (
      !task.parentId ||
      !root ||
      !privateArticleTask(root) ||
      task.reviewId ||
      task.contentReviewRequestId ||
      !bot?.permissions?.files ||
      this.runtime.accessMode(bot, task) === "read_only" ||
      editorialRole(task, bot) !== "writer"
    )
      return [];
    // A revision may edit this author's own deliverables, never a sibling's
    // manuscript merely supplied as a reference. Follow only its actual chain.
    const owners = new Set([task.id]);
    let previous = task.followsTaskId;
    while (previous && !owners.has(previous) && owners.size <= 16) {
      const source = this.store.taskSummary(previous);
      if (
        !source ||
        source.rootId !== task.rootId ||
        source.parentId !== task.parentId ||
        source.botId !== task.botId ||
        source.botWorkspaceId !== task.botWorkspaceId
      )
        break;
      owners.add(source.id);
      previous = source.followsTaskId;
    }
    const latest = new Map();
    for (const a of [
      ...(task.inputArtifacts || []),
      ...this.runtime.latestTaskArtifacts(task.id),
    ]) {
      if (
        !owners.has(a.taskId) ||
        a.external ||
        !a.path ||
        !/\.(?:json|md|txt)$/i.test(a.path) ||
        !/^[a-f0-9]{64}$/.test(a.sha256 || "") ||
        !sameDirectory(
          a.workspace || this.runtime.workspace,
          this.runtime.workspace,
        )
      )
        continue;
      const key = draftPathKey(this.runtime.workspace, a.path);
      const relative = path.relative(this.runtime.workspace, key);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
        continue;
      latest.set(key, {
        path: relative.replaceAll("\\", "/"),
        sha256: a.sha256,
      });
    }
    return [...latest.values()].slice(0, 16).filter((a) => {
      const key = draftPathKey(this.runtime.workspace, a.path);
      return (
        (task.deliveryReview?.revisionWrites || []).filter((p) => p === key)
          .length < 2 &&
        !(task.deliveryFlow?.revisions || []).some(
          (r) => r.file === key && r.count >= 6,
        )
      );
    });
  }
  canSubmitWrittenWork(task) {
    const bot = this.runtime.getBot(task.botId);
    return Boolean(
      task.parentId &&
      bot &&
      !task.reviewId &&
      !task.contentReviewRequestId &&
      editorialRole(task, bot) === "writer" &&
      this.runtime
        .latestTaskArtifacts(task.id)
        .some((a) => !a.external && /\.(?:json|md|txt)$/i.test(a.path || "")) &&
      !this.missingAssignedFiles(task).length &&
      !this.runtime.agents.pendingResults(task.id).length &&
      !this.runtime.media.pendingFor(task.id).length,
    );
  }
  canShareWrittenManuscript(task) {
    return Boolean(
      task.parentId &&
      !task.contentReviewRequestId &&
      editorialRole(task, this.runtime.getBot(task.botId) || {}) === "writer" &&
      this.runtime
        .latestTaskArtifacts(task.id)
        .some(
          (a) => !a.external && a.manuscriptBodies?.some((b) => b.nonempty),
        ),
    );
  }
  async shareBeforeImageWait(task, children) {
    const root = this.store.taskSummary(task.rootId);
    if (
      !this.canShareWrittenManuscript(task) ||
      this.pendingManuscript(task) ||
      task.steering?.length ||
      task.teamInbox?.length ||
      task.protocol?.some(
        (m) =>
          m.role === "user" &&
          /^(?:用户补充\/纠正：|用户对上级任务 )/.test(m.content || ""),
      ) ||
      !privateArticleTask(root || {}) ||
      /看图写|根据(?:图片|画面)|先[^。\n]{0,20}(?:配图|图片)[^。\n]{0,20}(?:再|然后)[^。\n]{0,10}写|write.{0,20}(?:based on|after).{0,20}image/i.test(
        root.goal || "",
      ) ||
      !children.length ||
      children.some(
        (c) =>
          c.parentId !== task.id ||
          c.rootId !== task.rootId ||
          c.botWorkspaceId !== task.botWorkspaceId ||
          c.agent?.taskType !== "image_generation" ||
          !["queued", "running", "waiting_media"].includes(c.status),
      )
    )
      return;
    const prepared = await this.prepare(task, {
      content:
        "正文已写入，配图仍在生成。此为未经独立审核的阶段成果，可供其他成员按现有文件版本开展翻译；图片完成后由本分工收取，不重新生成。",
    });
    const current = this.store.get("tasks", task.id);
    if (
      !current ||
      current.status !== task.status ||
      current.steering?.length ||
      current.teamInbox?.length ||
      this.runtime.closed ||
      children.some(
        (c) =>
          !["queued", "running", "waiting_media"].includes(
            this.store.taskSummary(c.id)?.status,
          ),
      )
    )
      return;
    const identity = (files) =>
      hash((files || []).map((a) => [a.path, a.sha256]).sort());
    if (
      current.stageDelivery?.waitingImage &&
      identity(current.stageDelivery.manifest) === identity(prepared.manifest)
    )
      return;
    this.save(current, prepared.content, {
      ...prepared,
      preserveImageFinishIntent: true,
    });
    this.store.patch("tasks", task.id, {
      stageDelivery: {
        ...this.store.get("tasks", task.id).stageDelivery,
        waitingImage: true,
      },
    });
  }
  allowedRevisionBatch(task, response, targets) {
    if (
      !response.tool_calls?.length ||
      hasUnexecutedToolMarkup(response.content)
    )
      return false;
    const calls = response.tool_calls;
    // Formal final delivery must remain usable when the read budget expires.
    // It follows the regular save/finalToolReply path and cannot sign a review.
    if (calls.length === 1 && calls[0].function?.name === "submit_work") {
      try {
        const a = JSON.parse(calls[0].function.arguments);
        return (
          this.canSubmitWrittenWork(task) &&
          a.finishTask === true &&
          typeof a.content === "string" &&
          a.content.trim().length >= 20 &&
          !hasUnexecutedToolMarkup(a.content)
        );
      } catch {
        return false;
      }
    }
    if (!targets.length || calls.length > targets.length) return false;
    const seen = new Set();
    return calls.every((c) => {
      try {
        const a = JSON.parse(c.function.arguments);
        if (c.function.name !== "file_write" || typeof a.path !== "string")
          return false;
        const key = draftPathKey(this.runtime.workspace, a.path);
        const target = targets.find(
          (p) => draftPathKey(this.runtime.workspace, p.path) === key,
        );
        if (!target || seen.has(key) || a.expectedHash !== target.sha256)
          return false;
        if (
          [
            typeof a.content === "string",
            Array.isArray(a.edits),
            Array.isArray(a.jsonEdits),
          ].filter(Boolean).length !== 1
        )
          return false;
        seen.add(key);
        return true;
      } catch {
        return false;
      }
    });
  }
  reviewClosing(task) {
    return Boolean(
      task.parentId &&
      (task.contentReviewRequestId ||
        this.runtime.group(task)?.reviewerId === task.botId),
    );
  }
  imageHandoffTools(task) {
    if (
      !task.deliveryContract?.imageRequired ||
      !this.canShareWrittenManuscript(task) ||
      this.pendingManuscript(task) ||
      this.missingAssignedFiles(task).length ||
      task.reviewId ||
      task.contentReviewRequestId ||
      this.runtime.agents.pendingResults(task.id).length ||
      this.runtime.media.pendingFor(task.id).length
    )
      return [];
    // A delivery guard must not hide a required cover dispatch. Only a first
    // dispatch is available here; failed/unknown jobs must be reconciled,
    // never silently replaced to get past the read guard.
    if (
      this.runtime
        .taskDeliveries(task.id)
        .mediaJobs.some((j) => j.kind === "image") ||
      this.store
        .calls(task.id)
        .some(
          (c) =>
            c.name === "spawn_image_agent" &&
            ["done", "running", "needs_attention"].includes(c.status),
        )
    )
      return [];
    const catalogRead = this.store.calls(task.id).some((c) => {
      if (c.name !== "media_connections" || c.status !== "done") return false;
      try {
        return Array.isArray(JSON.parse(c.result));
      } catch {
        return false;
      }
    });
    return catalogRead
      ? ["spawn_image_agent"]
      : ["media_connections", "spawn_image_agent"];
  }
  allowedImageHandoffBatch(task, response, names) {
    return (
      response.tool_calls?.length === 1 &&
      names.includes(response.tool_calls[0].function?.name) &&
      this.imageHandoffTools(task).includes(
        response.tool_calls[0].function.name,
      ) &&
      !hasUnexecutedToolMarkup(response.content)
    );
  }
  async finishAfterImage(task) {
    const intent = task.imageFinishIntent;
    if (
      !intent ||
      task.status !== "running" ||
      task.reviewId ||
      task.contentReviewRequestId ||
      task.steering?.length ||
      task.teamInbox?.length ||
      this.runtime.agents.pendingResults(task.id).length ||
      this.runtime.media.pendingFor(task.id).length ||
      task.protocol?.some(
        (m) =>
          m.role === "user" &&
          /^(?:用户补充\/纠正：|用户对上级任务 )/.test(m.content || ""),
      )
    )
      return;
    const id = "image_finish_" + hash(intent).slice(0, 32);
    if (this.store.call(task.id + ":" + id)) return;
    const content = `作者先前已请求完成交付（原阶段 ${intent.ref}），当时仅缺实际配图。现已收取本任务图片，按未变更的正文版本完成本分工；仍需独立审核，不代表文章已通过审核或发布。`;
    let prepared;
    try {
      prepared = await this.prepare(task, { content });
    } catch {
      return;
    }
    const current = this.store.get("tasks", task.id);
    if (
      !prepared.completionAllowed ||
      this.runtime.closed ||
      current?.status !== "running" ||
      current.steering?.length ||
      current.teamInbox?.length ||
      hash(current.imageFinishIntent) !== hash(intent) ||
      intent.files.some(
        (file) =>
          !prepared.manifest.some(
            (a) =>
              a.id === file.id &&
              a.path === file.path &&
              a.sha256 === file.sha256,
          ),
      )
    )
      return;
    // Replay only the author's explicit finish intent, through the normal
    // submit tool (and its fresh validation). Never manufacture a review.
    const args = { content, finishTask: true, evidenceRefs: [intent.ref] };
    const tool = this.runtime.tools.get("submit_work");
    if (
      !tool?.validate(args) ||
      !this.runtime.groups.available(
        tool,
        this.runtime.getBot(task.botId),
        current,
      )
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
          function: { name: "submit_work", arguments: JSON.stringify(args) },
        },
      ],
    };
  }
  waitToFinish(task) {
    // A bounded writing phase must collect its actual dependencies before
    // closing. Waiting uses the regular durable tools and never resumes a
    // paused child or grants an approval. Repeated blocked receipts do not
    // create fresh waits or model polling.
    if (
      !task.parentId ||
      task.steering?.length ||
      task.teamInbox?.length ||
      task.contentReviewRequestId ||
      task.reviewId ||
      !task.deliveryFlow?.revisions?.length ||
      this.pendingManuscript(task) ||
      editorialRole(task, this.runtime.getBot(task.botId) || {}) !== "writer"
    )
      return;
    const children = this.runtime.agents
      .pendingResults(task.id)
      .filter(
        (child) =>
          child.rootId === task.rootId &&
          child.botWorkspaceId === task.botWorkspaceId,
      )
      .slice(0, 8);
    const media = this.runtime.media.pendingFor(task.id).slice(0, 6);
    const name = children.length
      ? "wait_for_tasks"
      : media.length
        ? "wait_for_media"
        : null;
    if (!name) return;
    const args = children.length
      ? { taskIds: children.map((child) => child.id) }
      : { jobIds: media.map((job) => job.id) };
    const epoch = children.length
      ? children.map((child) => [
          child.id,
          this.notice(child),
          child.coordinatorResumeId || "",
        ])
      : media.map((job) => [job.id, job.status]);
    const callId =
      "delivery_dependency_wait_" + hash({ name, epoch }).slice(0, 32);
    if (
      this.store.call(task.id + ":" + callId) ||
      task.protocol?.some((m) => m.tool_calls?.some((c) => c.id === callId))
    )
      return;
    const tool = this.runtime.tools.get(name);
    if (
      !tool ||
      !tool.validate(args) ||
      !this.runtime.groups.available(
        tool,
        this.runtime.getBot(task.botId),
        task,
      )
    )
      return;
    return {
      role: "assistant",
      _internal: true,
      content: null,
      tool_calls: [
        {
          id: callId,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    };
  }
  deferImageWait(task, children) {
    // A cover is independent of drafting unless the user explicitly asked for
    // image-led writing. Do not park an author before any manuscript exists.
    // This does not collect provisional artifacts or change a child's state.
    const root = this.store.taskSummary(task.rootId);
    if (
      !task.parentId ||
      !privateArticleTask(root || {}) ||
      task.steering?.length ||
      task.teamInbox?.length ||
      task.protocol?.some(
        (m) =>
          m.role === "user" &&
          /^(?:用户补充\/纠正：|用户对上级任务 )/.test(m.content || ""),
      ) ||
      editorialRole(task, this.runtime.getBot(task.botId) || {}) !== "writer" ||
      /看图写|根据(?:图片|画面)|先[^。\n]{0,20}(?:配图|图片)[^。\n]{0,20}(?:再|然后)[^。\n]{0,10}写|write.{0,20}(?:based on|after).{0,20}image/i.test(
        root.goal || "",
      ) ||
      !children.length ||
      children.some(
        (c) =>
          c.parentId !== task.id ||
          c.rootId !== task.rootId ||
          c.botWorkspaceId !== task.botWorkspaceId ||
          c.agent?.taskType !== "image_generation" ||
          !["queued", "running", "waiting_media"].includes(c.status),
      ) ||
      !this.pendingManuscript(task)
    )
      return;
    return children.map((child) => ({
      id: child.id,
      status: child.status,
      partial: true,
      waitDeferred: true,
      note: "配图仍在独立执行，尚无图片成果；本分工的正文文件或语种尚未写齐。先完成正文并 file_write 保存，再等待配图。不需要重新生成、轮询图片或重复读取已取得的资料。",
    }));
  }
  pendingManuscript(task) {
    if (!manuscriptWork(task)) return false;
    const outputs = assignedDraftPaths(task, this.runtime.workspace);
    if (!outputs.length) return false;
    const artifacts = this.runtime
      .latestTaskArtifacts(task.id)
      .filter(
        (a) =>
          !a.external &&
          outputs.some(
            (file) =>
              draftPathKey(this.runtime.workspace, file) ===
              draftPathKey(this.runtime.workspace, a.path),
          ),
      );
    return (
      this.missingAssignedFiles(task).length > 0 ||
      (task.deliveryContract &&
        manuscriptGaps(artifacts, requiredLanguages(task)).length > 0)
    );
  }
  begin(task) {
    if (task.deliveryReview) return;
    this.store.patch("tasks", task.id, {
      deliveryReview: { at: now(), attempts: 0 },
    });
    const revising = task.deliveryFlow?.revisions?.find((r) => r.count >= 6);
    this.runtime.issues.report(
      task,
      {
        category: "workflow",
        title: revising
          ? "反复修改同一成果但未交接"
          : "持续读取资料但未交付阶段结果",
        observed: revising
          ? `同一阶段已修改 ${revising.file} ${revising.count} 次；写入成功不能无限延长自校阶段。`
          : `本阶段已执行 ${task.deliveryFlow?.queries || 0} 次查询或触发重复读取保护。`,
        expected: "尽早交出可用材料，交由主 Bot 推进后续工作。",
        suggestion:
          "先整理已证实内容和缺失项；不要等所有候选完美后才开始第一项交付。",
      },
      "runtime",
    );
    this.runtime.flow.notify(
      task,
      "正在整理已有资料，准备交付可用部分和未解决事项。",
      `delivery-review:${task.steps}`,
    );
  }
  receipt(callId) {
    return this.store.get("stageDeliveries", `stage_${hash(callId)}`)?.receipt;
  }
  waitAfterDispatch(task, assistant) {
    if (
      !assistant?.tool_calls ||
      (assistant._internal && !assistant._editorial) ||
      task.steering?.length ||
      task.teamInbox?.length
    )
      return [];
    const children = new Set();
    for (const tool of assistant.tool_calls) {
      if (
        ![
          "spawn_agent",
          "spawn_image_agent",
          "delegate_task",
          "request_content_review",
          "send_task_message",
        ].includes(tool.function.name)
      )
        continue;
      const call = this.store.call(task.id + ":" + tool.id);
      if (call?.status !== "done" || call.args?.waitForResult !== true)
        continue;
      let receipt;
      try {
        receipt = JSON.parse(call.result);
      } catch {
        continue;
      }
      const child = receipt?.taskId && this.store.get("tasks", receipt.taskId);
      if (
        child?.parentId === task.id &&
        child.rootId === task.rootId &&
        !child.agentResultCollected
      )
        children.add(child.id);
    }
    return [...children];
  }
  retireVerifiedPreparation(task, assistant) {
    if (
      !this.finalToolReply(task, assistant) ||
      !deliverOnVerification(task) ||
      task.steering?.length ||
      task.teamInbox?.length
    )
      return;
    for (const child of this.runtime.agents.pendingResults(task.id)) {
      if (
        !sitePreparationTask(child, this.store) ||
        child.status !== "paused" ||
        child.pauseReason !== "handoff" ||
        child.pausedByParent ||
        child.attentionCall ||
        !child.stageDelivery?.ref ||
        child.stageDelivery.artifacts?.length ||
        this.runtime.active.has(child.id) ||
        this.runtime.media.pendingFor(child.id).length ||
        this.runtime.agents.pendingResults(child.id).length
      )
        continue;
      const calls = this.store.calls(child.id);
      if (
        calls.some(
          (call) =>
            call.status !== "done" ||
            !(
              research.has(call.name) ||
              [
                "enable_task_tools",
                "context_checkpoint",
                "report_runtime_issue",
              ].includes(call.name) ||
              (call.name === "http_request" &&
                (call.args?.method || "GET").toUpperCase() === "GET")
            ),
        )
      )
        continue;
      // Final signed pages prove the user's single publication is delivered.
      // Keep partial findings as partial; never turn an audit into a pass.
      this.runtime.control(
        child.id,
        "cancel",
        "本篇公开页面已通过最终核验，结束已交回的只读表单预检；材料保留。",
      );
      this.runtime.agents.collect(this.store.get("tasks", child.id), task.id, {
        previewLimit: 0,
      });
      this.runtime.record("preparation_retired", task.id, {
        targetTaskId: child.id,
        stageRef: child.stageDelivery.ref,
      });
    }
  }
  finalToolReply(task, assistant) {
    const call = assistant?.tool_calls?.at(-1);
    if (
      !call ||
      task.reviewId ||
      task.contentReviewRequestId ||
      task.protocol.at(-1)?.tool_call_id !== call.id ||
      ![
        "submit_work",
        "research_checkpoint",
        "web_verify_publication",
      ].includes(call.function.name)
    )
      return null;
    const committed = this.store.call(`${task.id}:${call.id}`);
    if (
      committed?.status !== "done" ||
      committed.taskId !== task.id ||
      committed.name !== call.function.name
    )
      return null;
    if (["submit_work", "research_checkpoint"].includes(committed.name)) {
      if (
        committed.args?.finishTask !== true ||
        !task.parentId ||
        !["temporary-agent", "delegation"].includes(task.source) ||
        this.missingAssignedFiles(task).length
      )
        return null;
      const saved = this.receipt(committed.id);
      if (!saved?.saved || saved.ref !== task.stageDelivery?.ref) return null;
      if (saved.completionAllowed === false) return null;
      if (
        this.runtime.research.gaps(task, this.runtime.workArtifacts(task))
          .length
      )
        return null;
      const entry = this.store.contextEntry(
        Number(saved.ref.split(":").at(-1)),
      );
      return entry?.task_id === task.id &&
        entry.message.source?.kind === "stage-delivery" &&
        !hasUnexecutedToolMarkup(entry.message.content)
        ? entry.message.content
        : null;
    }
    const verification = task.publicationVerification;
    const sameManuscript = (a, b) =>
      typeof a === "string" &&
      typeof b === "string" &&
      sameDirectory(
        path.resolve(task.workspace || this.runtime.workspace, a),
        path.resolve(task.workspace || this.runtime.workspace, b),
      );
    if (
      task.parentId ||
      task.steering?.length ||
      task.teamInbox?.length ||
      verification?.callId !== committed.id ||
      !verification.passed
    )
      return null;
    const pages = verification.pages || [];
    const receipt = Object.values(task.publicationSubmissions || {}).find(
      (r) =>
        r.verificationCallId === committed.id &&
        // A completed fresh public proof can resolve an uncertain transport
        // receipt. Keep the original write state for audit and replay locks;
        // A streaming response body is not an in-flight write. Actual pending
        // requests, dispatching writes and explicit rejections never qualify.
        (["responded", "network_error", "http_error", "unconfirmed"].includes(
          r.state,
        ) ||
          publicationBodyPendingOnly(this.store, task.id, r)) &&
        pages.length &&
        pages.every((p) => p.passed && r.verifiedPublicUrls?.includes(p.url)),
    );
    if (
      !receipt ||
      (receipt.state !== "responded" && !privateArticleTask(task))
    )
      return null;
    const automatic = deliverOnVerification(task);
    if (!automatic && committed.args?.finishTask !== true) return null;
    if (privateArticleTask(task)) {
      const signedFiles = receipt.reviewedFiles?.length
        ? receipt.reviewedFiles
        : [
            {
              path: receipt.reviewedPath,
              sha256: receipt.reviewedSha256,
              reviewId: receipt.reviewId,
            },
          ];
      const editions = new Set(
        pages.flatMap((p) => p.manuscriptEditions || []),
      );
      const requested = committed.args?.pages || [];
      if (
        signedFiles.some((file) => {
          const review = this.store.get("contentReviews", file.reviewId);
          return (
            !file.sha256 ||
            !review?.independent ||
            review.verdict !== "pass" ||
            review.rootId !== task.id ||
            review.botId === task.botId ||
            !review.files?.some(
              (f) =>
                sameManuscript(f.path, file.path) && f.sha256 === file.sha256,
            ) ||
            !requested.some(
              (p) =>
                sameManuscript(p.path, file.path) && p.sha256 === file.sha256,
            )
          );
        }) ||
        receipt.origin !== task.knowledgeContext.siteOrigin ||
        Object.values(task.publicationSubmissions).filter(
          (r) => r.state !== "rejected",
        ).length !== 1 ||
        requested.length !== pages.length ||
        !editions.size ||
        editions.size !== pages.length ||
        (requiredLanguages(task).count &&
          editions.size !== requiredLanguages(task).count) ||
        requiredLanguages(task).languages.some(
          (l) =>
            !pages.some(
              (p) => languageKey(p.publicLanguage) === languageKey(l),
            ),
        ) ||
        (/英[、/,，\s]*中[、/,，\s]*日|中[、/,，\s]*英[、/,，\s]*日/u.test(
          task.goal,
        ) &&
          !["en", "zh", "ja"].every((lang) =>
            pages.some((p) => p.publicLanguage?.split("-")[0] === lang),
          )) ||
        new Set(pages.map((p) => p.url)).size !== pages.length ||
        new Set(pages.map((p) => p.edition)).size !== editions.size ||
        pages.some(
          (p, i) =>
            !editions.has(p.edition) ||
            !samePublicationLanguage(p.edition, p.publicLanguage) ||
            !signedFiles.some(
              (file) =>
                sameManuscript(requested[i].path, file.path) &&
                p.sourceSha256 === file.sha256 &&
                requested[i].sha256 === file.sha256,
            ) ||
            !p.titleMatches ||
            !p.cover?.matches,
        )
      )
        return null;
    }
    return (
      "文章已发布，以下公开页面已与交付稿和封面逐页核验。\n" +
      pages.map((p) => "- " + p.url).join("\n")
    );
  }
  missingAssignedFiles(task) {
    const root = this.store.get("tasks", task.rootId);
    const bot = this.runtime.getBot(task.botId);
    if (
      !root ||
      !bot ||
      !privateArticleTask(root) ||
      editorialRole(task, bot) !== "writer" ||
      task.protocol?.some(
        (m) =>
          m.role === "user" &&
          /^(?:用户补充\/纠正：|用户对上级任务 )/.test(m.content),
      )
    )
      return [];
    const key = (file) => {
      const resolved = path.resolve(this.runtime.workspace, file);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    const delivered = new Set(
      (task.followsTaskId && task.deliveryContract
        ? this.runtime.handoffInputs(task, { includeOwn: true })
        : this.runtime.latestTaskArtifacts(task.id)
      )
        .filter((a) => !a.external && a.path && a.sha256)
        .map((a) =>
          key(path.resolve(a.workspace || this.runtime.workspace, a.path)),
        ),
    );
    return assignedDraftPaths(task, this.runtime.workspace).filter(
      (file) => !delivered.has(key(file)),
    );
  }
  async continueIncompleteAuthor(task, response) {
    const missing = [
      ...this.missingAssignedFiles(task),
      ...(task.stageDelivery?.gaps || []),
    ];
    if (!missing.length) return false;
    const attempts = (task.missingOutputAttempts || 0) + 1;
    if (attempts >= 2) {
      await this.acceptReview(task, {
        ...response,
        content:
          "稿件尚未交齐，缺少文件 " +
          missing.join("、") +
          "。\n" +
          (response.content || ""),
      });
      return true;
    }
    this.runtime.contexts.append(
      task.id,
      [
        response,
        {
          role: "assistant",
          _internal: true,
          content:
            "当前分工尚未产生这些文件的交付记录 " +
            missing.join("、") +
            "。下一步计划不能算完成。继续用已有资料和已启用工具写稿、生成并交付文件；不要从头查资料。只有用户确实改了交付要求才可省略；真实阻碍请交回已有材料及缺口。",
        },
      ],
      { steps: task.steps + 1, missingOutputAttempts: attempts },
    );
    this.runtime.issues.report(
      task,
      {
        category: "workflow",
        title: "作者在交稿前返回结束响应",
        observed: "尚未交付 " + missing.join("、"),
        expected: "交付指派稿件后完成；无法交付时明确交回缺口。",
        suggestion: "保留已有来源继续写稿，避免主 Bot 再次派活和重读。",
      },
      "runtime",
    );
    return true;
  }
  async prepare(task, args) {
    const owned = this.runtime
      .latestTaskArtifacts(task.id)
      .filter((a) => !a.external);
    const declared = new Set(
      (task.deliveryContract?.outputs || []).map((o) =>
        draftPathKey(this.runtime.workspace, o.path),
      ),
    );
    const inherited =
      task.followsTaskId && declared.size
        ? this.runtime
            .handoffInputs(task)
            .filter(
              (a) =>
                !a.external &&
                declared.has(draftPathKey(this.runtime.workspace, a.path)) &&
                !owned.some(
                  (b) =>
                    draftPathKey(this.runtime.workspace, b.path) ===
                    draftPathKey(this.runtime.workspace, a.path),
                ),
            )
        : [];
    const manifest = await this.runtime.handoffArtifacts(
      task,
      [...owned, ...inherited].map((a) => a.id),
    );
    const gaps = this.missingAssignedFiles(task).map(
      (file) => `缺少交付文件：${file}`,
    );
    gaps.push(...this.runtime.research.gaps(task, manifest));
    gaps.push(
      ...(await this.runtime.publicationPlans.fieldGaps(task, manifest)),
    );
    let imageOnlyGap = false;
    if (task.deliveryContract) {
      for (const output of task.deliveryContract.outputs || [])
        if (
          !manifest.some(
            (a) =>
              draftPathKey(this.runtime.workspace, a.path) ===
              draftPathKey(this.runtime.workspace, output.path),
          )
        )
          gaps.push(`缺少交付文件：${output.path}`);
      const manuscripts = declared.size
        ? manifest.filter((a) =>
            declared.has(draftPathKey(this.runtime.workspace, a.path)),
          )
        : manifest;
      if (["writing", "translation"].includes(task.workContract?.kind))
        for (const output of task.deliveryContract.outputs || []) {
          const expectedMime = {
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
          }[path.extname(output.path).toLowerCase()];
          if (!expectedMime) continue;
          const image = manifest.find(
            (a) =>
              draftPathKey(this.runtime.workspace, a.path) ===
              draftPathKey(this.runtime.workspace, output.path),
          );
          if (
            image &&
            (image.mediaKind !== "image" || image.image?.mime !== expectedMime)
          )
            gaps.push(
              `约定图片 ${output.path} 的实际格式未经核对或不符。使用 file_copy(imageFormat) 做真实转码并交回新版本，不能只改扩展名。`,
            );
        }
      if (manuscriptWork(task))
        gaps.push(...manuscriptGaps(manuscripts, requiredLanguages(task)));
      if (task.deliveryContract.imageRequired) {
        const inputs = this.runtime.handoffInputs(task);
        const currentImage = [...manifest, ...inputs].find((a) => {
          const origin = generatedImageOrigin(this.runtime, task, a);
          const source = origin && this.store.get("tasks", origin.taskId);
          return (
            origin &&
            source?.rootId === task.rootId &&
            source?.knowledgeContext?.siteOrigin ===
              task.knowledgeContext?.siteOrigin
          );
        });
        if (!currentImage) {
          imageOnlyGap = gaps.length === 0;
          const unknown = this.runtime
            .taskDeliveries(task.id)
            .mediaJobs.find(
              (job) => job.kind === "image" && job.status === "unknown",
            );
          gaps.push(
            unknown
              ? `本分工的图片请求 ${unknown.id} 结果未知，尚未取得图片文件。先核对原请求回执，不能因超时再次生成；保留稿件与这个阻碍。`
              : "本分工还缺实际生成图片的成果；提示词不算图片。用 spawn_image_agent 并行生成，wait_for_tasks 收取。",
          );
        } else if (!manifest.some((a) => a.id === currentImage.id))
          manifest.push(
            ...(await this.runtime.handoffArtifacts(task, [currentImage.id])),
          );
      }
    }
    const summaries = manifest
      .filter((a) => a.manuscriptBodies?.length)
      .map((a) => ({
        artifactId: a.id,
        path: a.path,
        sha256: a.sha256,
        bodies: a.manuscriptBodies,
      }));
    const slugs = new Set(
      summaries.flatMap((a) => a.bodies.map((b) => b.slug)).filter(Boolean),
    );
    const conflicts = [];
    const commentary = String(args.content).replace(
      /\bslug\s*[:=：]\s*[`"']?([\w-]+)[`"']?/gi,
      (claim, value) => {
        if (!slugs.size || slugs.has(value)) return claim;
        conflicts.push(value);
        return "【旧 slug 描述已忽略，使用上方实际稿件清单】";
      },
    );
    if (conflicts.length)
      this.runtime.issues.report(
        task,
        {
          category: "workflow",
          title: "交稿附言与实际稿件标识不一致",
          observed: `附言 ${conflicts.join("、")}；实际文件 ${[...slugs].join("、")}`,
          suggestion: "交接采用已校验文件清单，避免把过期摘要传给后续作者。",
        },
        "runtime",
      );
    return {
      manifest,
      imageOnlyGap,
      gaps: [...new Set(gaps)],
      completionAllowed: gaps.length === 0,
      content:
        (summaries.length
          ? `已校验的实际稿件清单（标题、语言、slug 和版本以文件为准，以下附言不能覆盖这些字段）：\n${JSON.stringify(summaries)}\n`
          : "") +
        (gaps.length ? `未完成项：${gaps.join("；")}\n` : "") +
        (summaries.length || gaps.length
          ? `作者附言：\n${commentary}`
          : commentary),
    };
  }
  save(
    task,
    content,
    {
      forced = false,
      evidenceRefs = [],
      callId,
      manifest,
      gaps = [],
      completionAllowed,
      finishTask = false,
      imageOnlyGap = false,
      preserveImageFinishIntent = false,
    } = {},
  ) {
    if (callId && this.receipt(callId)) return this.receipt(callId);
    return this.store.transaction(() => {
      const text = this.runtime.vault.redact(String(content || "").trim());
      if (!text) throw new Error("阶段交付应包含具体内容。");
      for (const ref of evidenceRefs) this.runtime.contexts.read({ ref }, task);
      task = this.store.get("tasks", task.id);
      const seq = this.store.appendContext(task.id, {
        role: "assistant",
        content: text,
        source: { kind: "stage-delivery" },
      });
      const delivery = {
        id: `delivery_${seq}`,
        ref: `context:${seq}`,
        content: text.slice(0, 6000),
        totalCharacters: text.length,
        truncated: text.length > 6000,
        evidenceRefs,
        createdAt: now(),
        status: "partial",
        completionAllowed,
        gaps,
        ...(manifest ? { manifest } : {}),
        forced,
        artifacts:
          manifest ||
          this.runtime
            .latestTaskArtifacts(task.id)
            .map((a) => this.runtime.artifactInfo(a)),
      };
      this.store.patch("tasks", task.id, {
        stageDelivery: delivery,
        imageFinishIntent:
          finishTask && imageOnlyGap && this.canShareWrittenManuscript(task)
            ? {
                ref: delivery.ref,
                files: (manifest || []).map(({ id, path, sha256 }) => ({
                  id,
                  path,
                  sha256,
                })),
              }
            : preserveImageFinishIntent &&
                task.imageFinishIntent?.files.every((file) =>
                  (manifest || []).some(
                    (a) =>
                      a.id === file.id &&
                      a.path === file.path &&
                      a.sha256 === file.sha256,
                  ),
                )
              ? task.imageFinishIntent
              : null,
        deliveryReview: null,
        flow: this.runtime.flow.reset(task),
        deliveryFlow: {
          ...task.deliveryFlow,
          queries: 0,
          synthesisRounds:
            (task.deliveryFlow?.synthesisRounds || 0) + Number(forced),
        },
      });
      this.runtime.record("stage_delivery", task.id, {
        name: "阶段成果已保存，尚非最终完成",
        result: text.slice(0, 1600),
        ref: delivery.ref,
      });
      this.runtime.flow.notify(
        task,
        task.parentId
          ? "阶段成果已交回主 Bot，由主 Bot 核对并安排后续工作。"
          : "阶段成果已保存，将依据已有材料继续推进交付。",
        delivery.id,
      );
      const receipt = {
        saved: true,
        ...delivery,
        artifacts: delivery.artifacts.slice(0, 4),
        artifactCount: delivery.artifacts.length,
        content: text.slice(0, 1500),
        nextOffset: text.length > 1500 ? 1500 : null,
        note: "这份交付只代表阶段材料；不证明文章已写完、审核通过或已发布。完整正文使用 history_read 按 ref/nextOffset 回读。",
      };
      if (callId)
        this.store.put("stageDeliveries", {
          id: `stage_${hash(callId)}`,
          taskId: task.id,
          receipt,
        });
      return receipt;
    });
  }
  async accept(args, ctx) {
    const receiptId = `accepted_delivery_${hash({ parent: ctx.task.id, callId: ctx.callId })}`;
    const saved = this.store.get("acceptedDeliveries", receiptId);
    if (saved) return saved;
    const completedReview = (child) => {
      const review = this.store.get(
        "contentReviews",
        child.contentReviewId || "",
      );
      const request =
        child.contentReviewRequestId &&
        this.store.get("contentReviewRequests", child.contentReviewRequestId);
      if (
        child.status !== "completed" ||
        !review?.independent ||
        review.taskId !== child.id ||
        review.rootId !== child.rootId ||
        review.botId !== child.botId ||
        (child.contentReviewRequestId &&
          (!request ||
            request.childId !== child.id ||
            request.reviewId !== review.id ||
            request.rootId !== child.rootId))
      )
        return null;
      return {
        id: review.id,
        verdict: review.verdict,
        independent: true,
        files: review.files,
      };
    };
    const validate = () => {
      const child = this.store.get("tasks", args.taskId);
      if (
        !child ||
        child.parentId !== ctx.task.id ||
        child.rootId !== ctx.task.rootId
      )
        throw new Error("只能接收自己直属子任务的阶段成果。");
      if (
        (child.status !== "completed" &&
          (child.status !== "paused" || child.pauseReason !== "handoff")) ||
        child.pausedByParent ||
        child.stageDelivery?.ref !== args.stageRef
      )
        throw new Error(
          "只能接收当前阶段交接，不能结束用户暂停、授权等待、已取消或旧阶段。",
        );
      if (
        child.reviewId ||
        ((child.contentReviewRequestId ||
          child.contentReviewId ||
          this.runtime.group(child)?.reviewerId === child.botId) &&
          !completedReview(child))
      )
        throw new Error(
          "审核任务必须提交正式审核记录，不能用接收阶段成果代替。",
        );
      if (
        this.runtime.active.has(child.id) ||
        this.runtime.agents
          .pendingResults(child.id)
          .some((t) => !TERMINAL.includes(t.status)) ||
        this.runtime.media.pendingFor(child.id).length
      )
        throw new Error("子任务仍有执行或未完成的依赖，暂不能接收。");
      if (
        !args.artifactIds.every((id) =>
          child.stageDelivery.artifacts?.some((a) => a.id === id),
        )
      )
        throw new Error("只能接收本阶段列出的具体文件版本。");
      return child;
    };
    let child = validate();
    const artifacts = await this.runtime.handoffArtifacts(
      child,
      args.artifactIds,
    );
    ctx.checkpoint?.(true);
    child = validate();
    return this.store.transaction(() => {
      // A normal final response can finish the child between the parent's
      // stage receipt and this call. Collect that exact delivered version;
      // never replace the child's final answer or manufacture a completion.
      if (child.status === "completed") {
        this.runtime.agents.collect(child, ctx.task.id, { previewLimit: 0 });
        const receipt = {
          taskId: child.id,
          status: "completed",
          accepted: true,
          alreadyCompleted: true,
          stageRef: args.stageRef,
          artifacts,
          ...(completedReview(child)
            ? { contentReview: completedReview(child) }
            : {}),
          note: "子任务已自行完成，已接收同一阶段的精确文件版本，可继续交接；最终答复保留在 read_agent_result。无需再次接收或读取未变更全文，此接收不代替审核。",
        };
        this.store.put("acceptedDeliveries", { id: receiptId, ...receipt });
        return receipt;
      }
      const original =
        this.store.contextEntry(Number(args.stageRef.split(":").at(-1)))
          ?.message?.content || child.stageDelivery.content;
      const result = `主 Bot 已接收这些阶段成果，转交后续环节；不代表独立审核或发布已通过。\n接收说明：${this.runtime.vault.redact(args.summary)}\n原始交付：${original}`;
      const updated = this.store.patch("tasks", child.id, {
        status: "completed",
        result,
        completedAt: now(),
        error: null,
        pauseReason: null,
        siteApprovals: [],
        acceptedDelivery: {
          byTaskId: ctx.task.id,
          stageRef: args.stageRef,
          artifactIds: args.artifactIds,
        },
      });
      const receipt = {
        taskId: child.id,
        status: "completed",
        accepted: true,
        stageRef: args.stageRef,
        artifacts,
        note: "成果已接收，可按 artifactIds 交给下一成员。此接收不产生审核通过或新的操作权限；未解决项仍在原交付中。",
      };
      this.store.put("acceptedDeliveries", { id: receiptId, ...receipt });
      this.runtime.notifyHandoff(updated, "completed");
      this.runtime.agents.collect(updated, ctx.task.id, { previewLimit: 0 });
      this.runtime.record("stage_accepted", ctx.task.id, {
        targetTaskId: child.id,
        stageRef: args.stageRef,
        artifacts,
      });
      this.runtime.record("completed", child.id, { acceptedBy: ctx.task.id });
      this.runtime.changed();
      return receipt;
    });
  }
  async saveVerifiedStage(task, content) {
    const prepared = await this.prepare(task, { content });
    const fresh = this.store.get("tasks", task.id);
    // Hash verification can yield. A user stop received during that read wins.
    if (
      !fresh ||
      fresh.status !== task.status ||
      this.runtime.closed ||
      fresh.steering?.length ||
      fresh.teamInbox?.length
    )
      return;
    return this.save(fresh, prepared.content, { ...prepared, forced: true });
  }
  async acceptReview(task, response, draftTargets = [], revisionTargets = []) {
    if (
      response.tool_calls?.length ||
      !response.content?.trim() ||
      hasUnexecutedToolMarkup(response.content)
    ) {
      const fresh = this.store.get("tasks", task.id),
        attempts = (fresh.deliveryReview?.attempts || 0) + 1;
      this.store.patch("tasks", task.id, {
        deliveryReview: { ...fresh.deliveryReview, attempts },
        steps: fresh.steps + 1,
      });
      const rejected = this.runtime.contexts.archive(task.id, {
        role: "assistant",
        content: `交付整理未通过，以下响应中的工具均未执行，文件也未写入。这是诊断记录。\n${JSON.stringify(response)}`,
      });
      this.runtime.record("delivery_retry", task.id, {
        error:
          "要求整理交付时模型仍返回工具调用或未执行的工具标记，未执行也未作为成果交付。",
        responseRef: `context:${rejected._contextId}`,
        allowedDrafts: draftTargets,
      });
      this.runtime.contexts.append(task.id, [
        {
          _internal: true,
          role: "assistant",
          content: revisionTargets.length
            ? `本轮工具均未执行。查询预算已用完，请用已取得内容通过 file_write 局部修订以下当前版本，再 submit_work(finishTask=true) 交稿；不要继续回读。允许的路径与 expectedHash：${JSON.stringify(revisionTargets)}。只有实际缺失内容才交回明确缺口；交稿不代表独立审核通过。`
            : draftTargets.length
              ? `上一轮响应未通过交付校验，工具均未执行。当前只允许 file_write 新建这些完整相对路径 ${draftTargets.join("、")}，expectedHash 必须为空字符串，content 填实际稿件，每个文件只调用一次。已有 textRef 可配合 draftFields 直接写入。先写稿，写入成功后正常工具会恢复，再处理配图或其余交付；这一批不能混入生图、查询等其他调用。可用 text_stats 核对待写正文，本阶段总共最多 ${MAX_DRAFT_MEASUREMENTS} 次。不要写 XML/DSML 标记。也可直接以正文交回已证实内容和明确缺口。`
              : "上一轮整理没有交付可用正文：响应包含未执行的工具调用或标记，全部作废。现在只用已有证据输出可直接使用的稿件/核验结论及明确缺口；禁止 XML、DSML 或模拟工具调用，不要再描述准备查什么。",
        },
      ]);
      if (
        attempts >= 2 &&
        (this.canSubmitWrittenWork(fresh) ||
          this.canShareWrittenManuscript(fresh))
      ) {
        // Never strand newly written bytes behind an obsolete stage/hash when
        // a writer fails to close. Transfer a truthful partial snapshot; the
        // coordinator must explicitly accept it and still obtain review.
        const saved = await this.saveVerifiedStage(
          fresh,
          "查询保护已停止本分工。已写入的最新文件版本随本阶段交回，作者未能完成最终交付说明；尚未证明返修要求全部完成。主 Bot 应核对明确缺口后接收并送独立审核，或将具体问题交回作者；不得据此宣称审核通过或发布。",
        );
        if (!saved) return;
        throw new Suspend("paused", {
          pauseReason: "handoff",
          error: "已保存最新稿件的部分交接，等待主 Bot 接收并核对未完成项。",
        });
      }
      if (attempts >= 2)
        throw new Suspend("paused", {
          pauseReason: "stalled",
          error: `模型在重复读取保护后仍未交出阶段结果，已停止继续查询。${fresh.flow?.reads?.stall ? `涉及：${fresh.flow.reads.stall.target}，内容没有变化。` : ""}原始材料保留，主 Bot 可读取并改派。`,
        });
      return;
    }
    const delivery = await this.saveVerifiedStage(task, response.content);
    if (!delivery) return;
    this.store.patch("tasks", task.id, {
      steps: this.store.get("tasks", task.id).steps + 1,
    });
    this.runtime.taskReply(task, response.content, {
      interim: true,
      stageDelivery: true,
    });
    if (task.parentId)
      throw new Suspend("paused", {
        pauseReason: "handoff",
        error: "已交回阶段成果，等待主 Bot 核对、接力或补充具体缺口后继续。",
      });
    if (
      (this.store.get("tasks", task.id).deliveryFlow?.synthesisRounds || 0) >= 3
    )
      throw new Suspend("paused", {
        pauseReason: "stalled",
        error:
          "已交付三轮阶段材料，仍未推进实际执行。已有交付保留，请核对阻碍后继续。",
      });
    // The next turn gets the stored deliverable, not another silent fresh search.
    this.runtime.contexts.append(task.id, [
      {
        role: "assistant",
        content: `阶段材料已保存：${delivery.ref}。必须据此推进下一项交付，不能把阶段材料当成整个任务完成。`,
      },
    ]);
    throw new Suspend("queued", { nextRunAt: Date.now() + 100 });
  }
  descendantBlockers(child) {
    if (child.status !== "waiting_children" || !child.rootId) return [];
    const result = [],
      seen = new Set([child.id]);
    const visit = (parent, depth) => {
      if (depth > 8 || result.length >= 8) return;
      for (const id of parent.waitingChildren || []) {
        if (seen.has(id)) continue;
        seen.add(id);
        const task = this.store.taskSummary(id);
        if (
          !task ||
          task.rootId !== child.rootId ||
          task.botWorkspaceId !== child.botWorkspaceId
        )
          continue;
        // A wait may name a deeper descendant, but never a peer or other tree.
        let ancestor = task,
          valid = false,
          ancestry = new Set();
        while (ancestor?.parentId && !ancestry.has(ancestor.id)) {
          ancestry.add(ancestor.id);
          if (ancestor.parentId === parent.id) {
            valid = true;
            break;
          }
          ancestor = this.store.taskSummary(ancestor.parentId);
        }
        if (!valid) continue;
        if (blocked.has(task.status)) {
          const latest = this.store.recentCalls(task.id, 1)[0];
          result.push({
            taskId: task.id,
            parentId: task.parentId,
            status: task.status,
            pauseReason: task.pauseReason,
            error: String(task.error || "").slice(0, 300),
            tool: latest?.name,
            callId: latest?.id,
            requiresUser:
              task.status === "waiting_approval" ||
              task.status === "waiting_user" ||
              (task.status === "paused" && !needsCoordinator(task)),
          });
        } else if (task.status === "waiting_children") visit(task, depth + 1);
        if (result.length >= 8) break;
      }
    };
    visit(child, 0);
    return result;
  }
  notice(child) {
    const descendants = this.descendantBlockers(child);
    return hash({
      delivery: child.stageDelivery?.id,
      status:
        blocked.has(child.status) || TERMINAL.includes(child.status)
          ? child.status
          : null,
      completedAt: child.completedAt,
      review: child.contentReviewId,
      reason: child.pauseReason,
      error: child.error,
      ...(descendants.length ? { descendants } : {}),
    });
  }
  receivedStage(parent, child) {
    const ref = parent.receivedStageRefs?.[child.id];
    if (ref) return ref === child.stageDelivery?.ref;
    // Older task records kept only the notification hash. An already seen
    // active stage survives its author's transition to completed.
    const previous = parent.waitNotices?.[child.id];
    return (
      !!child.stageDelivery?.ref &&
      !!previous &&
      previous ===
        hash({
          delivery: child.stageDelivery.id,
          status: null,
          reason: child.pauseReason,
          error: child.error,
        })
    );
  }
  stageStatus(task) {
    if (
      task.stageDelivery?.waitingImage &&
      ["running", "queued", "waiting_children", "waiting_media"].includes(
        task.status,
      )
    )
      return {
        handoffReady: false,
        artifactStatus: "provisional",
        nextActions: [
          "使用本次已收取的正文 artifactIds 与哈希安排独立输出的翻译；配图仍由原作者等待",
        ],
        note: "正文版本已明确交回，可只读用于后续翻译；配图尚未完成，本分工和独立审核均未完成。不能把阶段稿视为批准发布，来源文件变化时必须重新交接。",
      };
    const handoffReady =
      task.status === "paused" &&
      task.pauseReason === "handoff" &&
      !task.pausedByParent;
    return {
      handoffReady,
      artifactStatus: "provisional",
      nextActions: handoffReady
        ? [
            "accept_task_delivery：接收当前 stageRef 和 artifactIds，再读取或交接文件",
            "send_task_message(resume=true)：仅补具体缺口",
          ]
        : needsCoordinator(task)
          ? [
              "send_task_message(resume=true)：指定具体缺口后恢复",
              "control_delegated_task(cancel)：保留成果并结束分支",
            ]
          : [
              "wait_for_tasks：等待 status=completed 后接收精确文件版本；勿先读取正在修改的文件",
            ],
      note: handoffReady
        ? "阶段文件尚未作为新版本接收，此分支不会自行恢复。先 accept_task_delivery 接收，再读取或交给下一成员；不代表审核通过。如果子任务在此期间自行完成，同一 stageRef 仍可接收。"
        : needsCoordinator(task)
          ? "此分支需要主 Bot 处理具体阻碍，继续空等不会产生结果；不要把阶段材料当作完成。"
          : "这是阶段汇报，子任务可能仍在修改文件。先等待最终交付，不能据此读取旧哈希对应的新内容或让下一成员覆盖文件。用户暂停与授权等待需保留。",
    };
  }
  ready(parent, tasks) {
    const discussionOnly =
      tasks.length && tasks.every((t) => t?.source === "group-discussion");
    return (
      Boolean(parent.teamInbox?.length) ||
      tasks.every(
        (t) => t && (TERMINAL.includes(t.status) || needsCoordinator(t)),
      ) ||
      tasks.some(
        (t) =>
          t &&
          ((!discussionOnly &&
            TERMINAL.includes(t.status) &&
            (!t.agentResultCollected || t.parentId !== parent.id) &&
            parent.waitNotices?.[t.id] !== this.notice(t)) ||
            (!TERMINAL.includes(t.status) &&
              (t.stageDelivery ||
                blocked.has(t.status) ||
                this.descendantBlockers(t).length) &&
              parent.waitNotices?.[t.id] !== this.notice(t))),
      )
    );
  }
  collect(parent, tasks) {
    const waitNotices = { ...parent.waitNotices };
    const receivedStageRefs = { ...parent.receivedStageRefs };
    const handoffUpdates = [...(parent.handoffUpdates || [])];
    // Keep every member's status visible in one response instead of allowing
    // the first long result to push later members into a truncated envelope.
    const previewLimit = Math.max(400, Math.floor(6000 / tasks.length));
    const result = tasks.map((t) => {
      const current = this.notice(t);
      const seen = waitNotices[t.id] === current;
      waitNotices[t.id] = current;
      if (TERMINAL.includes(t.status)) {
        const receipt = this.runtime.agents.collect(t, parent.id, {
          previewLimit: seen ? 160 : Math.min(2400, previewLimit),
        });
        return seen
          ? {
              ...receipt,
              alreadyDelivered: true,
              readMore:
                "此版本已交回。继续处理现有成果；确需原文时按 nextOffset 调用 read_agent_result。",
            }
          : receipt;
      }
      if (t.parentId === parent.id && t.stageDelivery?.ref)
        receivedStageRefs[t.id] = t.stageDelivery.ref;
      if (
        !seen &&
        t.parentId === parent.id &&
        t.rootId === parent.rootId &&
        t.botWorkspaceId === parent.botWorkspaceId &&
        t.knowledgeContext?.siteOrigin ===
          parent.knowledgeContext?.siteOrigin &&
        t.stageDelivery?.waitingImage &&
        ["running", "queued", "waiting_children", "waiting_media"].includes(
          t.status,
        )
      ) {
        for (const artifact of t.stageDelivery.manifest || []) {
          if (
            !artifact.external &&
            artifact.manuscriptBodies?.some((b) => b.nonempty) &&
            sameDirectory(
              artifact.workspace || this.runtime.workspace,
              this.runtime.workspace,
            ) &&
            !handoffUpdates.some(
              (a) => a.id === artifact.id && a.sha256 === artifact.sha256,
            )
          )
            handoffUpdates.push(artifact);
        }
      }
      const blockers = this.descendantBlockers(t);
      return {
        id: t.id,
        botId: t.botId,
        assignmentRole:
          editorialRole(t, this.runtime.getBot(t.botId) || {}) || "other",
        alreadyDelivered: seen,
        status: t.status,
        pauseReason: t.pauseReason,
        result: t.stageDelivery?.content.slice(0, previewLimit) || "",
        resultTruncated: (t.stageDelivery?.totalCharacters || 0) > previewLimit,
        nextOffset:
          (t.stageDelivery?.totalCharacters || 0) > previewLimit
            ? previewLimit
            : null,
        stageRef: t.stageDelivery?.ref,
        error: t.error,
        artifacts: t.stageDelivery?.artifacts?.slice(0, 4) || [],
        artifactCount: t.stageDelivery?.artifacts?.length || 0,
        nextArtifactOffset:
          (t.stageDelivery?.artifacts?.length || 0) > 4 ? 4 : null,
        partial: true,
        requiresCoordinatorAction: needsCoordinator(t) || blockers.length > 0,
        ...this.stageStatus(t),
        ...(blockers.length
          ? {
              blockingDescendants: blockers,
              note: "下级分支已因这些具体事项停住，继续等待不会推进。可以沟通缺口或结束确实不需要的分支；不能代替用户授权，也不能恢复用户主动暂停的任务。",
            }
          : {}),
      };
    });
    this.store.patch("tasks", parent.id, {
      waitNotices,
      receivedStageRefs,
      handoffUpdates,
    });
    return result;
  }
  guidance(task, reviewing = false, editor) {
    const revised = task.deliveryFlow?.revisions?.find((r) => r.count >= 3);
    if (editor && !reviewing && !task.deliveryReview) {
      let measured = "";
      if (editor === "writer" && !task.deliveryFlow?.revisions?.length) {
        const root = this.store.taskSummary(task.rootId);
        const range = root?.goal?.match(
          /英文(?:正文)?\s*(\d{2,4})\s*[–—\-~至]\s*(\d{2,4})\s*词/,
        );
        if (
          range &&
          privateArticleTask(root) &&
          Number(range[1]) < Number(range[2])
        ) {
          // Never use an earlier in-range count after a newer draft was measured.
          const call = this.store
            .recentCalls(task.id, 30)
            .findLast((c) => c.name === "text_stats");
          let r;
          try {
            r = call?.status === "done" ? JSON.parse(call.result) : null;
          } catch {}
          if (
            r &&
            !r.error &&
            r.textRef &&
            r.latinWords >= Number(range[1]) &&
            r.latinWords <= Number(range[2])
          ) {
            measured = `\n当前英文稿已实测 ${r.latinWords} 词，满足最终用户 ${range[1]}–${range[2]} 词要求，原文引用 ${r.textRef}。区间中部只是首次起草建议，不是达标后继续删词的要求；保留此事实版本完成对应翻译，通过 draftFields 直接写入。不得只为接近中间值再测/改英文；确有事实问题须同步修正各语种，写入回执会重新统计。`;
          }
        }
      }
      return (
        measured +
        (revised
          ? `\n${revised.file} 已修改 ${revised.count} 次。只处理剩余的明确问题后交接。`
          : "") +
        (task.teamLastRef ? "\n最近收到的同事消息 " + task.teamLastRef : "") +
        (task.stageDelivery
          ? "\n已有阶段交付 " + task.stageDelivery.ref + "，继续处理剩余要求。"
          : "")
      );
    }
    return `${revised ? `\n同一成果 ${revised.file} 已连续修改 ${revised.count} 次。检查剩余硬性错误后交付，由独立审核成员接力；不要继续无期限自校。` : ""}\n交付要求：以用户的最终结果为目标，不能把分派成功、正在研究或阶段材料当作完成。复杂工作先完成一个可验收成果，再扩大数量；网站发文应走完选题、正文、核对、获准发布和实际页面验证，只有发布回执与实际网址可证明发布。不要为凑齐全部候选而推迟第一份可用稿。稿件写成后只做一轮自校，就交独立审核；不要因措辞偏好反复改同一文件。写入返回的 JSON 字段统计可直接用于核对字数，不必每次重新读全文。\n查询只服务具体缺口；已有来源直接利用，不要求下一位 Bot 从头重查全部材料。协作消息用 send_task_message，必须填写接收者 taskId；可在工作中提问或给出具体纠正，不必等任务结束。该消息不是用户授权。子任务等待阶段交接时，主 Bot 核对已落盘文件后可 accept_task_delivery 接收并转交下一成员；这不代替独立审核和发布。需要补缺口时可 send_task_message(resume=true) 指定只补哪些缺口，或取消并改派；用户暂停及授权等待必须保留。每阶段用 submit_work 交回可直接使用的具体结果、证据与未解决项；普通进度话术不是成果。等待子任务时可收取部分结果或阻碍；主 Bot 必须处理，而不是无限等待。等待主 Bot 安排的子任务可先用其结果写作，或给出具体补充后恢复/取消。不要为绕过授权而禁止所有交付；权限等待按实际规则处理。\n${task.parentId ? `直属主任务 ID：${task.parentId}。需要协调时给该任务发消息。\n` : ""}${task.teamLastRef ? `最近收到的协作消息原文：${task.teamLastRef}。\n` : ""}${task.stageDelivery ? `最近阶段交付：${task.stageDelivery.ref}\n${task.stageDelivery.content.slice(0, 3500)}\n` : ""}${reviewing ? "本次为交付整理轮，禁止调用工具。仅用正文输出可给下一位 Bot 直接使用的阶段成果（例如已有选题清单、事实与来源对应、草稿段落），并明确哪些尚未核实、缺少什么。可以交付部分，不得编造补全；不要只说还需要研究或正在整理。不要重查、调用工具或宣称整个任务完成。若已有文件，列出当前文件版本、已完成的硬性要求和确实未解决项，交主 Bot 决定是否接受后进入独立审核；不要整篇重写。" : ""}`;
  }
}
