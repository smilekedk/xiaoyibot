import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { sameDirectory } from "./workspace.mjs";
import { assertReviewedManuscript } from "./content-reviews.mjs";
import { jsonPointer } from "./structured-text.mjs";

export const reviewedFieldKey = (field) =>
  JSON.stringify([field.target, field.before || []]);
export function reviewedFields(binding) {
  return (binding?.fields || []).map((field) => ({
    ...field,
    path: field.path || binding.path,
    sha256: field.sha256 || binding.sha256,
    before: field.before || [],
  }));
}

// Routing evidence is independent of the model's compacted working window.
// Read only this task's bounded, executor-owned archive; never send that tail
// back to the model. Keep the latest user boundary even when it precedes it.
export function publicationPhaseTask(task, store) {
  if (task.parentId || !task.knowledgeContext?.siteOrigin) return task;
  const recent = store.recentContext(task.id);
  const entries = new Map();
  for (const message of [...(task.protocol || []), ...recent]) {
    if (message._contextId) entries.set(message._contextId, message);
  }
  if (!recent.length) return task;
  return {
    ...task,
    publicationPreparationProtocol: [...entries.values()].sort(
      (a, b) => a._contextId - b._contextId,
    ),
  };
}

// Before the first signed fill there is no reviewedPublicationDrafts binding
// yet. Do not let that gap leave a reviewed coordinator in unlimited discovery.
// This only narrows its catalog after real editable controls were observed;
// it does not infer a field mapping or execute a write.
export function publicationFillPreparation(task) {
  if (
    task.parentId ||
    !task.knowledgeContext?.siteOrigin ||
    task.steering?.length ||
    task.teamInbox?.length ||
    Object.values(task.publicationSubmissions || {}).some(
      (s) => s.state !== "rejected",
    )
  )
    return;
  let reads = 0,
    observed;
  const protocol = task.publicationPreparationProtocol || task.protocol || [];
  // Older browser_read receipts omitted pageId. Their paired task-local call
  // still identifies the observed page; switching between open and read must
  // not silently grant another supplemental observation budget.
  const readPages = new Map();
  for (const message of protocol)
    for (const call of message.tool_calls || []) {
      if (call.function?.name !== "browser_read") continue;
      try {
        const { pageId } = JSON.parse(call.function.arguments);
        if (typeof pageId === "string" && pageId)
          readPages.set(call.id, pageId);
      } catch {
        // Malformed or missing calls cannot provide page identity.
      }
    }
  const stop =
    /(?:先别|暂不|不要|禁止|取消|停止).{0,12}(?:发布|修改|填写)|(?:do not|don't|stop|cancel|pause)\s+(?:the\s+)?(?:publish|edit|fill)/i;
  const isStop = (content) => {
    const text = String(content || "");
    // The original publication goal often says not to edit OLD drafts. It is
    // not a later instruction to stop this reviewed article. Later corrections
    // still take precedence and keep the ordinary catalog available.
    const original =
      text.replace(/^当前目标：\s*/u, "").trim() ===
      String(task.goal || "").trim();
    return !original && stop.test(text);
  };
  if (isStop(protocol.findLast((m) => m.role === "user")?.content)) return;
  const prepared = (anchor) =>
    reads >= 6 && observed
      ? {
          reads,
          key: createHash("sha256")
            .update(JSON.stringify([observed.pageId, observed.url, anchor]))
            .digest("hex"),
        }
      : undefined;
  for (const message of protocol.toReversed()) {
    if (message.role === "user") {
      if (isStop(message.content)) return;
      return prepared(message._contextId || message.content);
    }
    if (message.role !== "tool") continue;
    if (
      [
        "file_write",
        "file_move",
        "file_delete",
        "request_content_review",
        "send_task_message",
      ].includes(message._toolName)
    )
      return;
    let result;
    try {
      result = JSON.parse(message.content);
    } catch {
      continue;
    }
    if (
      [
        "browser_action",
        "browser_fill_from_file",
        "browser_publish_reviewed",
        "browser_select_uploaded_image",
      ].includes(message._toolName)
    )
      return prepared(message._contextId || message.tool_call_id);
    if (
      ["browser_read", "browser_open"].includes(message._toolName) &&
      !observed
    ) {
      if (result.error || result.activeOverlay || result.observationUnavailable)
        return;
      if (result.url) {
        try {
          if (new URL(result.url).origin !== task.knowledgeContext.siteOrigin)
            return;
        } catch {
          return;
        }
        if (
          result.inputs?.some(
            (e) =>
              e.visible &&
              !e.disabled &&
              !e.readOnly &&
              (e.contentEditable ||
                ["INPUT", "TEXTAREA", "SELECT"].includes(e.tag)),
          )
        )
          observed = {
            pageId: result.pageId || readPages.get(message.tool_call_id),
            url: result.url,
          };
        else if (!result.requestedFields) return;
      }
    }
    if (
      [
        "browser_read",
        "browser_open",
        "file_read",
        "history_read",
        "history_search",
        "file_list",
        "web_read",
        "web_inspect",
      ].includes(message._toolName)
    )
      reads++;
  }
  return prepared("task-start");
}

export function publicationFillExtras(task, preparation) {
  const start = task.publicationFillReadStart;
  return Boolean(
    preparation &&
    task.publicationFillKey === preparation.key &&
    Number.isSafeInteger(start) &&
    preparation.reads >= start &&
    preparation.reads < start + 2,
  );
}

// After signed fills, repeated observation is preparation, not new delivery.
// Narrow the next catalog to preflight once enough observations are available.
// This neither submits nor declares the manuscript ready: the real publishing
// tool still checks final file hashes, independent review and live DOM values.
export function publicationPreparation(task) {
  if (
    task.parentId ||
    !task.knowledgeContext?.siteOrigin ||
    task.steering?.length ||
    task.teamInbox?.length ||
    publicationBindingRecovery(task) ||
    Object.values(task.publicationSubmissions || {}).some(
      (s) => s.state !== "rejected",
    )
  )
    return;
  const bindings = Object.entries(task.reviewedPublicationDrafts || {}).filter(
    ([key, b]) => {
      try {
        return (
          JSON.parse(key)[0] === task.knowledgeContext.siteOrigin &&
          reviewedFields(b).some(
            (f) =>
              typeof f.pointer === "string" &&
              /\/body$/.test(f.pointer) &&
              /^[a-f0-9]{64}$/.test(f.sha256),
          )
        );
      } catch {
        return false;
      }
    },
  );
  if (!bindings.length) return;
  let reads = 0;
  const retry = Object.values(task.publicationSubmissions || {}).find(
    (s) =>
      s.state === "rejected" &&
      s.origin === task.knowledgeContext.siteOrigin &&
      ([400, 422].includes(s.status) || s.reason === "client_validation") &&
      bindings.some(([key]) => JSON.parse(key)[1] === s.slug),
  );
  const prepared = (anchor) => ({
    reads,
    needsCorrection: Boolean(retry),
    key: createHash("sha256")
      .update(JSON.stringify([bindings, anchor]))
      .digest("hex"),
  });
  for (const message of (
    task.publicationPreparationProtocol ||
    task.protocol ||
    []
  ).toReversed()) {
    if (message.role === "user") {
      // A correction or maintenance resume starts a fresh observation budget,
      // but does not erase the durable, explicitly rejected form. Otherwise
      // repeated metadata reads can continue forever after any resumed retry.
      if (
        retry &&
        reads >= 4 &&
        !/(?:先别|暂不|不要|禁止|取消|停止)\s*发布|(?:do not|don't|stop|cancel|pause)\s+(?:the\s+)?publish/i.test(
          message.content || "",
        )
      )
        return prepared([
          "retry",
          retry.callId,
          message._contextId || message.content,
        ]);
      return;
    }
    if (message.role !== "tool") continue;
    if (["file_write", "file_move", "file_delete"].includes(message._toolName))
      return;
    if (
      ["browser_fill_from_file", "browser_publish_reviewed"].includes(
        message._toolName,
      )
    ) {
      let result;
      try {
        result = JSON.parse(message.content);
      } catch {
        return;
      }
      const anchor =
        message._toolName === "browser_fill_from_file"
          ? !result.error && result.status === "completed"
          : result.fieldMismatch ||
            (retry &&
              ["http_error", "unchanged_rejected_form"].includes(
                result.writeObservation?.state,
              )) ||
            /与已审核稿件不一致.*本次未发布/.test(result.error || "");
      if (!anchor || reads < 4) return;
      return prepared(message._contextId || message.tool_call_id);
    }
    if (
      [
        "browser_read",
        "file_read",
        "history_read",
        "web_read",
        "web_inspect",
      ].includes(message._toolName)
    )
      reads++;
  }
}

export function publicationPreparationExtras(task, preparation) {
  const start = task.publicationPreparationReadStart;
  return Boolean(
    preparation &&
    task.publicationPreparationKey === preparation.key &&
    Number.isSafeInteger(start) &&
    preparation.reads >= start &&
    preparation.reads < start + 4,
  );
}

// A missing tab on a shared editor is a known binding defect, not a new
// research question. The catalog can focus on repairing it; all execution
// still goes through the ordinary file, review, permission and DOM checks.
export function publicationBindingRecovery(task) {
  if (task.parentId || !task.knowledgeContext?.siteOrigin) return;
  if (
    Object.values(task.publicationSubmissions || {}).some(
      (s) => s.state !== "rejected",
    )
  )
    return;
  const repairs = [];
  for (const [key, binding] of Object.entries(
    task.reviewedPublicationDrafts || {},
  )) {
    let origin, slug;
    try {
      [origin, slug] = JSON.parse(key);
    } catch {
      continue;
    }
    if (origin !== task.knowledgeContext.siteOrigin) continue;
    const fields = reviewedFields(binding);
    for (const field of fields) {
      if (
        field.before.length ||
        !field.path ||
        !/^[a-f0-9]{64}$/.test(field.sha256) ||
        typeof field.pointer !== "string"
      )
        continue;
      if (
        !fields.some(
          (other) =>
            other.target === field.target &&
            other.before.length &&
            (other.path !== field.path || other.pointer !== field.pointer),
        )
      )
        continue;
      const contexts = new Set(
        fields
          .filter(
            (other) =>
              other.path === field.path &&
              other.sha256 === field.sha256 &&
              parentPointer(other.pointer) === parentPointer(field.pointer) &&
              other.before.length,
          )
          .map((other) => JSON.stringify(other.before)),
      );
      if (contexts.size === 1) continue; // The ordinary verifier can use the unique same-edition context.
      repairs.push({
        origin,
        slug,
        path: field.path,
        sha256: field.sha256,
        pointer: field.pointer,
        target: field.target,
      });
    }
  }
  return repairs.length
    ? { key: JSON.stringify(repairs), fields: repairs }
    : undefined;
}

// Live binding metadata belongs to this root task. A page containing text is
// not proof that the executor still has the corresponding signed-file link.
// Show that distinction without reopening manuscripts or re-requesting review.
function draftEditorUrl(task, binding, site, store) {
  const valid = (value) => {
    try {
      const url = new URL(value);
      return url.origin === site &&
        /^https?:$/.test(url.protocol) &&
        !url.username &&
        !url.password
        ? url.href
        : undefined;
    } catch {
      return undefined;
    }
  };
  if (valid(binding?.editorUrl)) return valid(binding.editorUrl);
  // Old tasks may predate durable locations. Recover only an actual signed
  // fill in this task, never a guessed route or another Bot's page history.
  const fields = reviewedFields(binding);
  for (const call of (store?.calls(task.id) || []).toReversed()) {
    if (
      call.taskId !== task.id ||
      call.name !== "browser_fill_from_file" ||
      call.status !== "done"
    )
      continue;
    let result;
    try {
      result = JSON.parse(call.result);
    } catch {
      continue;
    }
    if (!(result.completedActions > 0) || !valid(result.url)) continue;
    if (
      fields.some(
        (field) =>
          field.path &&
          sameFile(field.path, call.args?.path || "") &&
          field.sha256 === call.args?.sha256 &&
          result.sourceFile?.sha256 === field.sha256 &&
          call.args.fields?.some(
            (f) => f.target === field.target && f.pointer === field.pointer,
          ),
      )
    )
      return valid(result.url);
  }
}

function pendingReviewedFiles(task, binding, site, slug, store) {
  if (!store?.db) return [];
  const requests = store.db
    .prepare(
      "SELECT body FROM records WHERE kind='contentReviewRequests' AND json_extract(body,'$.rootId')=? ORDER BY rowid DESC",
    )
    .all(task.id)
    .map((row) => JSON.parse(row.body));
  const seen = [],
    pending = [],
    fields = reviewedFields(binding);
  for (const request of requests) {
    const review =
      request.reviewId && store.get("contentReviews", request.reviewId);
    for (const file of request.files || []) {
      if (seen.some((previous) => sameFile(previous, file.path))) continue;
      seen.push(file.path);
      if (
        request.status !== "pass" ||
        review?.verdict !== "pass" ||
        !review.independent ||
        review.rootId !== task.id ||
        review.requestId !== request.id ||
        review.taskId !== request.childId ||
        review.botId !== request.reviewerId ||
        !review.files?.some(
          (f) => sameFile(f.path, file.path) && f.sha256 === file.sha256,
        ) ||
        !request.articleSlugs?.some(
          (s) =>
            s.origin === site && s.slug === slug && sameFile(s.path, file.path),
        )
      )
        continue;
      const index = request.fieldIndexes?.find(
        (f) => sameFile(f.path, file.path) && f.sha256 === file.sha256,
      );
      const bodies = (index?.fields || [])
        .map(([pointer]) => pointer)
        .filter((p) => /(?:^|\/)body$/.test(p));
      const signed = fields.filter(
        (f) => sameFile(f.path, file.path) && f.sha256 === file.sha256,
      );
      const missing = bodies.filter(
        (pointer) => !signed.some((f) => f.pointer === pointer),
      );
      if (
        bodies.length
          ? missing.length
          : !signed.some((f) => /(?:^|\/)body$/.test(f.pointer))
      )
        pending.push({
          path: file.path,
          sha256: file.sha256,
          reviewId: review.id,
          bodyPointers: missing,
        });
    }
  }
  return pending;
}

export function reviewedDraftProgress(task, store) {
  if (task.parentId || !task.knowledgeContext?.siteOrigin) return "";
  const recovery = publicationBindingRecovery(task);
  if (recovery)
    return (
      "\n当前发布绑定有明确缺口：" +
      JSON.stringify(
        recovery.fields.map((field) => ({
          ...field,
          editorUrl: draftEditorUrl(
            task,
            task.reviewedPublicationDrafts[
              JSON.stringify([field.origin, field.slug])
            ],
            field.origin,
            store,
          ),
        })),
      ) +
      "\n先仅修复上面列出的字段：browser_fill_from_file 使用这里的 path、sha256、pointer、target，并在该字段 before 加上当前实际页签选择器。已存在的正文不是绑定已修复的证明；单纯切换页签或读取文字不会改变这份清单。缺少当前控件时用 browser_tabs/browser_open 和 browser_read(controlsOnly=true) 观察一次。无需逐语种重读或重填其它已绑定字段，也不为此重新改稿或送审。修复后常规工具自动恢复，继续发布前核对；用户最新要求和正常授权仍优先。确有其它需要可 enable_task_tools 加载对应工具。\n"
    );
  const drafts = [];
  for (const [key, binding] of Object.entries(
    task.reviewedPublicationDrafts || {},
  )) {
    let site, slug;
    try {
      [site, slug] = JSON.parse(key);
    } catch {
      continue;
    }
    if (site !== task.knowledgeContext.siteOrigin) continue;
    const files = new Map();
    for (const field of reviewedFields(binding)) {
      if (!field.path || !field.sha256 || typeof field.pointer !== "string")
        continue;
      const id = JSON.stringify([field.path, field.sha256]);
      if (!files.has(id))
        files.set(id, {
          path: field.path,
          sha256: field.sha256,
          pointers: [],
          bodies: [],
        });
      const file = files.get(id);
      file.pointers.push(field.pointer);
      if (/(?:^|\/)body$/.test(field.pointer))
        file.bodies.push({
          pointer: field.pointer,
          target: field.target,
          before: field.before,
          ...(field.legacy ? { legacy: true } : {}),
        });
    }
    const submission = Object.values(
      task.publicationSubmissions || {},
    ).findLast((s) => s.origin === site && s.slug === slug);
    const pendingFiles = pendingReviewedFiles(task, binding, site, slug, store);
    drafts.push({
      site,
      slug,
      editorUrl: draftEditorUrl(task, binding, site, store),
      submission: submission?.state || "未提交",
      ...(submission?.state === "rejected"
        ? {
            lastRejection: publicationRejectionEvidence(
              task,
              submission,
              store,
            ),
          }
        : {}),
      pendingReviewedFiles: pendingFiles,
      bodyBindingsRecorded:
        !pendingFiles.length &&
        [...files.values()].every((file) => file.bodies.length > 0),
      files: [...files.values()].map((file) => ({
        ...file,
        pointers: [...new Set(file.pointers)],
        bodies: file.bodies.filter(
          (body, i, all) =>
            all.findIndex((other) => other.pointer === body.pointer) === i,
        ),
      })),
    });
    if (drafts.length >= 3) break;
  }
  return drafts.length
    ? "\n本任务已执行的审核稿填表绑定（仅操作记录，不代表当前网页仍相同或已发布）：" +
        JSON.stringify(drafts) +
        "\neditorUrl 是本任务实际填过的草稿编辑地址；标签页失效后可直接重新打开它并获取当前控件，不必回读历史寻找地址，也不能因此重建稿件。pendingReviewedFiles 列出当前同篇独立审核已通过、但尚无正文填表记录的文件与实际 bodyPointers；先按已观察的页签和控件补齐它们，不要因其尚未出现在 files 中而漏掉。bodyBindingsRecorded=true 仅表示已知正文有签名记录，当前没有已知的绑定缺口；不要重复执行历史补绑。它不是网站必填项已完成或已发布的证明，提交仍须重新核对文件、独立审核和网页内容。false 时处理 pendingReviewedFiles 和没有 bodies 的文件。网站返回 rejected 时先查看 validationErrors/notices，只补明确缺项；缺封面或来源不要求重填正文或重复送审。browser_publish_reviewed 会自动滚动加载延迟字段再核对；若仍不符，仅处理 fieldMismatch.target 对应控件。不可用同一 JSON pointer 的另一个控件替代。用户最新要求和权限始终优先。\n"
    : "";
}

// A normal page read must not replace the last submission's validation receipt.
// Project only bounded, task/site-owned facts from the original executor call;
// never ask the model to recover a long historical transcript for these gaps.
export function publicationRejectionEvidence(task, submission, store) {
  if (
    !store?.call ||
    !task.id ||
    submission?.state !== "rejected" ||
    submission.origin !== task.knowledgeContext?.siteOrigin ||
    !submission.callId
  )
    return undefined;
  const call = store.call(submission.callId);
  if (
    !call ||
    !["browser_action", "browser_publish_reviewed"].includes(call.name) ||
    (call.taskId !== task.id &&
      store.taskSummary?.(call.taskId)?.rootId !== task.id)
  )
    return undefined;
  let result;
  try {
    result =
      typeof call.result === "string" ? JSON.parse(call.result) : call.result;
    if (new URL(result.url).origin !== submission.origin) return undefined;
  } catch {
    return undefined;
  }
  const text = (s, max) =>
    typeof s === "string" ? s.slice(0, max) : undefined;
  return {
    ref: `call:${submission.callId}`,
    observedAt: call.finishedAt,
    status: submission.status,
    notices: (Array.isArray(result.notices) ? result.notices : [])
      .slice(-4)
      .map((s) => text(s, 1200))
      .filter(Boolean),
    validationErrors: (Array.isArray(result.validationErrors)
      ? result.validationErrors
      : []
    )
      .filter((e) => e && typeof e === "object")
      .slice(0, 24)
      .map((e) => ({
        fieldId: text(e.fieldId, 180),
        label: text(e.label, 160),
        message: text(e.message, 400),
        selector: text(e.selector, 1000),
      })),
    note: "这是上次实际提交被拒时的缺项，修正后可能已变化。只检查并修正明确缺项，不反复回读全文；封面或确认框缺失不需重新送审，若确需改正文则修改后重新审核最终版本。不要把拦住的重复点击计为新提交；缺项处理完再核对并提交。",
  };
}

const sameFile = (a, b) => sameDirectory(path.resolve(a), path.resolve(b));
const parentPointer = (pointer) => pointer.slice(0, pointer.lastIndexOf("/"));

export function assertReviewedEditor(binding, args, editorUrl) {
  if (
    args.bindingScope === "auxiliary" ||
    !binding?.editorUrl ||
    binding.editorUrl === editorUrl
  )
    return;
  // A saved draft may acquire a different URL. Move its anchor only after a
  // verify-only batch checks every existing body for this exact source file.
  // Filling an unrelated media form must never move the article's anchor.
  const bodies = reviewedFields(binding).filter(
    (field) =>
      !field.legacy &&
      sameFile(field.path, args.path) &&
      /(?:^|\/)body$/.test(field.pointer),
  );
  if (
    args.verifyOnly &&
    bodies.length &&
    bodies.every((field) =>
      args.fields.some(
        (candidate) =>
          candidate.target === field.target &&
          candidate.pointer === field.pointer &&
          JSON.stringify(candidate.replaceBefore || candidate.before || []) ===
            JSON.stringify(field.before),
      ),
    )
  )
    return;
  throw Object.assign(
    new Error(
      `此稿的编辑地址为 ${binding.editorUrl}，当前是 ${editorUrl}；本批尚未操作。媒体或其它辅助页面使用 bindingScope=auxiliary，不能混入文章绑定。若同一草稿保存后地址确实改变，用 verifyOnly=true 按原文件和实际页签核对已绑定正文，通过后才能更新编辑地址；不要重建稿件或重复送审。`,
    ),
    { noEffect: true },
  );
}

export function reviewedNavigationMismatch(field, failedTarget, relatedFields) {
  return {
    path: field.path,
    sha256: field.sha256,
    pointer: field.pointer,
    target: field.target,
    before: field.before || [],
    replaceBefore: field.storedBefore || field.before || [],
    reason: "navigation_unavailable",
    failedTarget,
    relatedFields: relatedFields.slice(0, 40).map((item) => ({
      path: item.path,
      sha256: item.sha256,
      target: item.target,
      pointer: item.pointer,
      replaceBefore: item.storedBefore || item.before || [],
    })),
    ...(relatedFields.length > 40 ? { relatedFieldsTruncated: true } : {}),
  };
}

function inheritReviewedNavigation(fields) {
  // Reuse only a unique navigation already bound to this file and edition.
  // Never infer a language from the currently visible, shared input alone.
  for (const field of fields.filter((f) => !f.before.length)) {
    const contexts = new Map(
      fields
        .filter(
          (other) =>
            !other.legacy &&
            other.before.length &&
            sameFile(other.path, field.path) &&
            parentPointer(other.pointer) === parentPointer(field.pointer),
        )
        .map((other) => [JSON.stringify(other.before), other.before]),
    );
    if (contexts.size === 1) field.before = [...contexts.values()][0];
  }
}

export function assertUnambiguousReviewedFields(binding, args) {
  const previous = reviewedFields(binding);
  let before = [];
  for (const field of args.fields) {
    if (field.before) before = field.before;
    if (
      field.replaceBefore &&
      !previous.some(
        (prior) =>
          sameFile(prior.path, args.path) &&
          prior.target === field.target &&
          prior.pointer === field.pointer &&
          JSON.stringify(prior.before) === JSON.stringify(field.replaceBefore),
      )
    )
      throw Object.assign(
        new Error(
          "指定的旧字段绑定不存在或已变化，整批未填写。请使用 fieldMismatch 中准确的 replaceBefore。",
        ),
        { noEffect: true },
      );
    const item = { ...field, before, path: args.path };
    const conflict = previous.find(
      (prior) =>
        prior.target === item.target &&
        (!before.length ||
          reviewedFieldKey(prior) === reviewedFieldKey(item)) &&
        (prior.pointer !== field.pointer ||
          (!sameFile(prior.path, args.path) && prior.sha256 !== args.sha256)),
    );
    if (conflict)
      throw Object.assign(
        new Error(
          `共享编辑框 ${field.target} 缺少独立语种页签（未提供或与另一语种重复）：已有 ${conflict.path} ${conflict.pointer}，本次是 ${args.path} ${field.pointer}。整批尚未填写，原绑定未改变。请在本语种首字段 before 提供该语种实际观察到的页签选择器后重试；无需重新读稿或送审。`,
        ),
        { noEffect: true },
      );
    previous.push(item);
  }
  // Evaluate the whole prospective batch, including the first/default tab.
  // A later explicit tab must not leave an earlier shared input unbound until
  // publication. Merge a copy so a rejected batch cannot mutate old receipts.
  const projected = reviewedFields(mergeReviewedFields(binding, args));
  inheritReviewedNavigation(projected);
  const unscoped = projected.filter(
    (field) =>
      !field.legacy &&
      !field.before.length &&
      sameFile(field.path, args.path) &&
      args.fields.some(
        (item) =>
          item.target === field.target && item.pointer === field.pointer,
      ) &&
      projected.some(
        (other) => other.target === field.target && other.before.length,
      ),
  );
  if (unscoped.length)
    throw Object.assign(
      new Error(
        `共享编辑框缺少明确语种页签：${unscoped
          .slice(0, 8)
          .map((f) => `${f.path} ${f.pointer} → ${f.target}`)
          .join(
            "；",
          )}。整批尚未填写，原绑定未改变。请为每种语言（包括默认已打开的语言）的首字段提供实际观察到的 before 页签；无需重新读稿或送审。`,
      ),
      { noEffect: true },
    );
}

export function mergeReviewedFields(binding, args) {
  const fields = new Map(
    reviewedFields(binding).map((f, index) => {
      const original = binding.fields[index];
      const scoped =
        original.path && original.sha256 && !original.legacy
          ? f
          : { ...f, legacy: true };
      return [
        reviewedFieldKey(scoped),
        // A newly signed file may change only one field. Compare every bound
        // field to that new version at publication, not to an obsolete file hash.
        sameDirectory(path.resolve(f.path), path.resolve(args.path))
          ? { ...scoped, sha256: args.sha256 }
          : scoped,
      ];
    }),
  );
  let before = [];
  for (const field of args.fields) {
    if (field.before) before = field.before;
    // Legacy bindings had one file for all targets and no language context.
    // A verified refill supersedes that target's old unscoped entry, even
    // when its new tab selector changes the key. Keep all other legacy
    // entries pending; never silently drop an unrefilled field.
    for (const [key, prior] of fields)
      if (
        (prior.legacy && prior.target === field.target) ||
        (field.replaceBefore &&
          prior.target === field.target &&
          prior.pointer === field.pointer &&
          sameFile(prior.path, args.path) &&
          JSON.stringify(prior.before) ===
            JSON.stringify(field.replaceBefore)) ||
        (before.length &&
          !prior.before.length &&
          prior.target === field.target &&
          prior.pointer === field.pointer &&
          sameFile(prior.path, args.path))
      )
        fields.delete(key);
    const item = {
      target: field.target,
      pointer: field.pointer,
      before,
      path: args.path,
      sha256: args.sha256,
    };
    fields.set(reviewedFieldKey(item), item);
  }
  return {
    path: args.path,
    sha256: args.sha256,
    fields: [...fields.values()],
    ...(args.editorUrl || binding?.editorUrl
      ? { editorUrl: args.editorUrl || binding.editorUrl }
      : {}),
  };
}

export async function loadReviewedFields({
  runtime,
  task,
  binding,
  origin,
  slug,
  workspacePath,
  hash,
}) {
  const files = new Map(),
    fields = [];
  const pending = reviewedFields(binding).filter((field) => field.legacy);
  if (pending.length)
    throw new Error(
      `旧版填表记录尚有 ${pending.length} 个字段未重新绑定来源。请用 browser_fill_from_file 按已有审核稿和实际页签重新填写这些字段，无需复制稿件或重复送审：${pending.map((field) => `${field.target} (${field.pointer})`).join("；")}。本次未发布。`,
    );
  for (const field of reviewedFields(binding)) {
    const key = JSON.stringify([field.path, field.sha256]);
    let source = files.get(key);
    if (!source) {
      const file = await workspacePath(runtime.workspace, field.path);
      const stat = await fs.stat(file);
      const bytes =
        stat.isFile() && stat.size <= 1_000_000
          ? await fs.readFile(file)
          : null;
      if (!bytes || hash(bytes) !== field.sha256)
        throw new Error(
          `稿件 ${field.path} 已变更，请交接并审核新版本后重新填写受影响字段。`,
        );
      runtime.validateDeliveryBytes(task, field.path, file, bytes);
      const reviewId = await assertReviewedManuscript(
        runtime.store,
        task.rootId || task.id,
        field.path,
        field.sha256,
        file,
        (name) => workspacePath(runtime.workspace, name),
        slug,
        origin,
      );
      if (!reviewId)
        throw new Error(`稿件 ${field.path} 的独立审核记录不可用。`);
      source = {
        path: field.path,
        sha256: field.sha256,
        reviewId,
        document: JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")),
      };
      files.set(key, source);
    }
    const expected = jsonPointer(source.document, field.pointer);
    const value =
      Array.isArray(expected) && expected.every((v) => typeof v === "string")
        ? expected.join("\n")
        : expected;
    if (typeof value !== "string")
      throw new Error(`稿件 ${field.path} 的 ${field.pointer} 不是文本。`);
    fields.push({ ...field, value, storedBefore: field.before });
  }
  // Every edition that contributed fields must retain its own signed body.
  // This also detects old records where a shared editor selector replaced an
  // earlier language's body binding. Do not silently certify a partial draft.
  const missingBodies = new Map();
  for (const field of fields) {
    const source = files.get(JSON.stringify([field.path, field.sha256]));
    const parent = parentPointer(field.pointer);
    let section;
    try {
      section = jsonPointer(source.document, parent);
    } catch {
      continue;
    }
    if (
      section &&
      typeof section === "object" &&
      typeof section.body === "string" &&
      section.body.trim()
    ) {
      const pointer = parent + "/body";
      if (
        !fields.some(
          (candidate) =>
            sameFile(candidate.path, field.path) &&
            candidate.pointer === pointer,
        )
      )
        missingBodies.set(JSON.stringify([field.path, pointer]), {
          path: field.path,
          pointer,
        });
    }
  }
  if (missingBodies.size)
    throw new Error(
      `审核填表记录缺少正文绑定：${[...missingBodies.values()].map((f) => `${f.path} ${f.pointer}`).join("；")}。本次未发布。请用 browser_fill_from_file 从相同审核版本补绑这些正文，并在 before 写入已观察的语种页签；无需修改稿件或重新送审。`,
    );
  // A verified refill can establish the tab for its same-file, same-edition
  // siblings. Use only one unambiguous, previously executed click sequence.
  // Do not infer a tab from a filename or carry it across edition branches.
  inheritReviewedNavigation(fields);
  const unscoped = fields.filter(
    (field) =>
      !field.before.length &&
      fields.some(
        (other) => other.target === field.target && other.before.length,
      ),
  );
  if (unscoped.length)
    throw new Error(
      `共享编辑框的语种页签仍不明确：${unscoped.map((f) => `${f.path} ${f.pointer} → ${f.target}`).join("；")}。本次未发布。请用相同审核稿重新绑定这些字段，在首字段 before 提供实际页签；不会重新送审。`,
    );
  return {
    fields,
    reviewedFiles: [...files.values()].map(({ document, ...file }) => file),
  };
}

export function reviewedControlValue(nodes) {
  if (nodes.length !== 1) return null;
  const node = nodes[0];
  if (
    node.closest('[data-xiaoyi-private],input[type="password"]') ||
    node.querySelector('[data-xiaoyi-private],input[type="password"]')
  )
    return null;
  return {
    text: node.isContentEditable ? node.innerText : node.value,
    richText: node.isContentEditable,
  };
}
export function assertReviewedField(field, observation) {
  const actual = observation?.text;
  const normalize = (value) => {
    const lines = value.replaceAll("\r\n", "\n");
    // contenteditable <div>/<br> boundaries can render redundant blank lines.
    // Preserve words, punctuation, spaces and actual paragraph boundaries.
    return observation?.richText ? lines.replace(/\n{3,}/g, "\n\n") : lines;
  };
  if (
    typeof actual !== "string" ||
    normalize(actual) !== normalize(field.value)
  )
    throw Object.assign(
      new Error(
        `页面字段 ${field.path} ${field.pointer} 与已审核稿件不一致或当前页签尚未展开；本次未发布。具体网页控件是 ${field.target}，不是同一来源指针对应的其它控件。仅修复这个控件：沿用 sha256=${field.sha256} 和 pointer=${field.pointer}，用 browser_fill_from_file 的 before 记录实际语种页签及必要的折叠区展开按钮（最多两个），replaceBefore 原样使用 fieldMismatch.replaceBefore 替换旧绑定。仅定位失效而正文已正确时可 verifyOnly=true，核对相同后更新绑定；实际值不同才填写。不要重读整稿、重填其他控件或重复审核。`,
      ),
      {
        reviewedFieldMismatch: {
          path: field.path,
          sha256: field.sha256,
          pointer: field.pointer,
          target: field.target,
          before: field.before || [],
          replaceBefore: field.storedBefore || field.before || [],
          reason:
            typeof actual === "string"
              ? "value_differs"
              : "control_unavailable",
        },
      },
    );
}
