import path from "node:path";
import { createHash } from "node:crypto";
import { compactFieldStatistics } from "./file-read-view.mjs";
import { jsonPointer } from "./structured-text.mjs";

// Wire-only projection: the archive and active protocol keep the exact original.
// Never remove reasoning from a retained assistant/tool exchange (DeepSeek
// requires it). Replace only complete, older exchanges with labelled material.
const preview = (text, limit) => {
  text = String(text ?? "");
  return text.length > limit ? `${text.slice(0, limit)}…[原文见记录]` : text;
};
function compact(value, depth = 0) {
  if (typeof value === "string") return preview(value, depth ? 700 : 1600);
  if (value == null || typeof value !== "object") return value;
  if (depth > 3) return preview(JSON.stringify(value), 700);
  if (Array.isArray(value)) {
    const items = value.slice(0, 16).map((v) => compact(v, depth + 1));
    return value.length > 16
      ? { itemsPreview: items, totalItems: value.length, truncated: true }
      : items;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [
      key,
      /^(content|text|body|reasoning_content|value|newText|oldText)$/.test(
        key,
      ) && typeof v === "string"
        ? preview(v, 240)
        : compact(v, depth + 1),
    ]),
  );
}
const parsed = (text) => {
  try {
    return compact(JSON.parse(text));
  } catch {
    return preview(text, 1000);
  }
};

function publicCheckReceipt(value) {
  if (
    !Array.isArray(value?.pages) ||
    !Array.isArray(value.differences) ||
    (value.passed !== true && !value.differences.length)
  )
    return null;
  return {
    passed: value.passed,
    pages: value.pages.map((p) => ({
      url: p.url,
      status: p.status,
      passed: p.passed,
      path: p.sourcePath,
      sha256: p.sourceSha256,
      edition: p.edition,
      titleMatches: p.titleMatches,
      textItems: p.textItems,
      missing: p.missing,
      sourceLinks: p.links?.length,
      matchedSourceLinks: p.links?.filter((l) => l.matched).length,
      coverMatches: p.cover?.matches,
      altMatches: p.cover?.altMatches,
      canonical: p.canonical,
      noindex: p.noindex,
      error: p.error,
    })),
    differences: value.differences,
    sitemap: value.sitemap,
    imageReference: value.imageReference,
    note: value.note,
  };
}

// A settled operation keeps its identifiers and outcome. Full observations
// and arguments remain addressable in the journal, including failed writes.
function settledResult(name, value, signedFile = false) {
  if (name === "web_verify_publication" && Array.isArray(value?.pages))
    return {
      passed: value.passed,
      pages: value.pages.map((p) => ({
        url: p.url,
        passed: p.passed,
        path: p.sourcePath,
        sha256: p.sourceSha256,
        edition: p.edition,
        error: p.error,
      })),
      // Preserve the actionable pointers when old successful page/source/image
      // evidence is compacted. The journal keeps the complete original proof.
      differences: value.differences,
      sitemap: value.sitemap,
      note: value.note,
    };
  if (name === "wait_for_tasks" && Array.isArray(value))
    return value.map((child) => ({
      id: child.id,
      botId: child.botId,
      assignmentRole: child.assignmentRole,
      status: child.status,
      partial: child.partial,
      stageRef: child.stageRef,
      requiresCoordinatorAction: child.requiresCoordinatorAction || undefined,
      mediaJobs: child.mediaJobs?.length
        ? child.mediaJobs.map(({ id, status, error }) => ({
            id,
            status,
            error,
          }))
        : undefined,
      error: child.error || undefined,
      result: preview(child.result, 340),
      review: child.contentReview && {
        id: child.contentReview.id,
        verdict: child.contentReview.verdict,
        independent: child.contentReview.independent,
        files: child.contentReview.files?.map(({ path, sha256 }) => ({
          path,
          sha256,
        })),
        ...(child.contentReview.verdict === "changes_requested"
          ? {
              findings: child.contentReview.findings,
              findingsComplete: child.contentReview.findingsComplete,
            }
          : {}),
      },
      artifacts: child.artifacts
        ?.slice(0, 4)
        .map(({ id, path, sha256, manuscriptBodies }) => ({
          id,
          path,
          sha256,
          manuscriptBodies,
        })),
    }));
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const fields = [
      "id",
      "taskId",
      "pageId",
      "url",
      "path",
      "sha256",
      "artifactId",
      "requestId",
      "verdict",
      "status",
      "passed",
      "error",
      "completedActions",
      "remainingActions",
      "nextActionIndex",
      "notExecuted",
      "missingPointers",
      "nextOffset",
      "fullTextRef",
      "sitemapIndexRef",
      "inventory",
      "rawLocationsRef",
      "sourceXmlRef",
      "locationCount",
      "newerFormRef",
      "currentPageRef",
      "pageClosed",
      "formNote",
      "sourceRef",
      "currentObservationRef",
      "contentOmitted",
      "sourceOutcome",
      "sourceFile",
      "fieldsWritten",
      "navigation",
      "bindingScope",
      "publicationBindingChanged",
    ];
    const result = Object.fromEntries(
      fields.filter((f) => value[f] !== undefined).map((f) => [f, value[f]]),
    );
    if (value.writeObservation)
      result.writeObservation = value.writeObservation;
    if (value.uploads?.length) result.uploads = value.uploads.slice(-4);
    if (value.reusedUploads?.length) result.reusedUploads = value.reusedUploads;
    for (const key of ["verifiedFields", "filledFields", "remainingFields"])
      if (Array.isArray(value[key])) {
        result[key] = value[key].slice(0, 12);
        result[`${key}Count`] = value[key].length;
        if (value[key].length > 12) result[`${key}Truncated`] = true;
      }
    if (value.notices?.length) result.notices = value.notices;
    if (value.validationErrors?.length) {
      result.validationErrors = value.validationErrors;
      result.validationErrorCount = value.validationErrorCount;
      result.validationErrorsTruncated = value.validationErrorsTruncated;
    }
    if (name.startsWith("browser_") && (value.pageId || value.error))
      return result;
    if (signedFile && name === "file_read" && value.sha256)
      return {
        ...result,
        selectedPointer: value.selectedPointer,
        selectedPointers: value.selectedPointers,
        totalCharacters: value.totalCharacters,
        hasMore: value.hasMore,
      };
    if (name === "file_write" && (value.sha256 || value.error)) return result;
    if (name === "history_read" && typeof value.ref === "string")
      return {
        ...result,
        ref: value.ref,
        offset: value.offset,
        totalChars: value.totalChars,
        excerpt: preview(
          value.content ?? JSON.stringify(value.matches || []),
          240,
        ),
      };
  }
  return value;
}

// For a coordinator, an old successful observation is usually needed to
// identify a source or handoff, not to reconstruct every page or API schema.
// Raw exchanges, current file views, failures and recent observations remain
// available in the journal. Never project the writer's or reviewer's evidence.
function coordinatorReceipt(group, retained, measuredDrafts) {
  const rows = [];
  for (const call of group[0].tool_calls) {
    const m = group.find((item) => item.tool_call_id === call.id);
    const name = call.function.name;
    let r, args;
    try {
      r = JSON.parse(m.content);
      args = JSON.parse(call.function.arguments);
    } catch {
      return null;
    }
    if (
      !r ||
      r.error ||
      r.partial ||
      (Array.isArray(r.notExecuted) ? r.notExecuted.length : r.notExecuted) ||
      r.passed === false ||
      r.incomplete ||
      r.writeObservation?.uncertain ||
      r.completedActions < r.totalActions
    )
      return null;
    const ref = "context:" + m._contextId;
    if (retained.has(m) || name === "memory_read") {
      // Preserve the exact current draft, without also retaining a sibling's
      // old reasoning, outbound message or full browser snapshot.
      // Stable preferences remain available after reading once as well.
      rows.push([
        name,
        ref,
        measuredDrafts.has(m) ? { ...r, content: measuredDrafts.get(m) } : r,
      ]);
      continue;
    }
    if (name === "wait_for_tasks") {
      if (
        !Array.isArray(r) ||
        r.some(
          (v) =>
            !v ||
            !["completed", "cancelled", "failed"].includes(v.status) ||
            v.partial,
        )
      )
        return null;
      rows.push([name, ref, settledResult(name, r)]);
      continue;
    }
    if (
      !/^(?:web_(?:search|read|inspect)|browser_(?:read|open|tabs|action|select_uploaded_image|fill_from_file)|file_(?:read|list|write)|history_(?:search|read)|context_checkpoint|enable_task_tools|list_bots|media_(?:generate|connections)|wait_for_media|memory_(?:search|read)|list_handoff_inputs|read_agent_result|spawn_agent|delegate_task|control_delegated_task|request_content_review|send_task_message)$/.test(
        name,
      )
    )
      return null;
    const value = {};
    for (const k of [
      "id",
      "taskId",
      "path",
      "sha256",
      "url",
      "pageId",
      "ref",
      "fullTextRef",
      "sitemapIndexRef",
      "rawLocationsRef",
      "sourceXmlRef",
      "locationCount",
      "status",
      "nextOffset",
      "missingPointers",
      "exists",
      "title",
      "agentId",
      "botId",
      "targetTaskId",
      "messageId",
      "requestId",
      "reviewId",
      "artifactId",
      "artifactIds",
      "jobId",
      "stageRef",
      "completedActions",
      "totalActions",
      "historyRef",
      "currentPageRef",
      "pageClosed",
      "formNote",
      "nextActionIndex",
      "resultTruncated",
      "sourceRef",
      "currentObservationRef",
      "contentOmitted",
      "sourceOutcome",
      "sourceFile",
      "fieldsWritten",
      "navigation",
      "bindingScope",
      "publicationBindingChanged",
    ])
      if (r[k] !== undefined) value[k] = r[k];
    if (r.selectedPointers) value.selectedPointers = r.selectedPointers;
    if (r.writeObservation) value.writeObservation = r.writeObservation;
    if (r.uploads?.length) value.uploads = r.uploads.slice(-4);
    if (r.reusedUploads?.length) value.reusedUploads = r.reusedUploads;
    for (const key of ["verifiedFields", "filledFields", "remainingFields"])
      if (Array.isArray(r[key])) {
        value[key] = r[key].slice(0, 12);
        value[`${key}Count`] = r[key].length;
        if (r[key].length > 12) value[`${key}Truncated`] = true;
      }
    if (r.contentReview) value.review = r.contentReview;
    if (r.artifacts)
      value.artifacts = r.artifacts.map(({ id, path, sha256 }) => ({
        id,
        path,
        sha256,
      }));
    if (r.notices?.length) value.notices = r.notices;
    if (r.validationErrors?.length) {
      value.validationErrors = r.validationErrors;
      value.validationErrorCount = r.validationErrorCount;
      value.validationErrorsTruncated = r.validationErrorsTruncated;
    }
    if (
      [
        "send_task_message",
        "spawn_agent",
        "delegate_task",
        "control_delegated_task",
        "request_content_review",
      ].includes(name)
    ) {
      value.to = args.taskId || args.botId || args.reviewerId;
      value.assignment = preview(
        args.message || args.task || args.goal || args.action || "",
        300,
      );
      value.files = args.files || args.artifactIds;
      if (name === "spawn_agent" || name === "delegate_task") {
        // The effective agreement can differ from the coordinator's request.
        // Keeping only old arguments would make omitted side reports look due
        // again after compaction, provoking missing-file reads and rework.
        value.deliveryContract = r.deliveryContract;
        value.workContract = r.workContract;
        value.deliveryContractAdjustment = r.deliveryContractAdjustment;
      }
    }
    if (name === "web_search") {
      if (!Array.isArray(r.results)) return null;
      value.sources = r.results.slice(0, 5).map((v) => [v?.title, v?.url]);
    }
    if (name === "web_read" || name === "history_read")
      value.excerpt = preview(r.text || r.content || "", 160);
    if (name === "web_inspect")
      value.checked = (Array.isArray(r.pages) ? r.pages : [])
        .slice(0, 8)
        .map((v) => [v.url, v.status]);
    if (name === "file_list") {
      value.directory = args.path || ".";
      value.total = r.total;
      value.offset = r.offset ?? args.offset ?? 0;
      // A directory's contents and coverage ARE its result. Keeping only a
      // reference causes the next turn to repeat an already complete lookup.
      value.entries = r.entries;
      value.nextOffset = r.nextOffset;
    }
    if (name === "browser_tabs" && Array.isArray(r))
      value.pages = r.slice(0, 8).map((v) => [v.pageId, v.url]);
    if (!Object.values(value).some((v) => v !== undefined))
      value.excerpt = preview(m.content, 240);
    rows.push([name, ref, value]);
  }
  const content = "本任务已执行记录，可按引用回读：" + JSON.stringify(rows);
  return content.length + 60 < JSON.stringify(group).length
    ? { role: "assistant", _internal: true, content }
    : null;
}

// A fully committed current write can replace its native exchange. Failures,
// mixed batches and independent review exchanges keep their original protocol.
function committedDraftReceipt(group, retained) {
  if (
    new Set(group[0].tool_calls.map((c) => c.id)).size !==
      group[0].tool_calls.length ||
    new Set(group.slice(1).map((m) => m.tool_call_id)).size !==
      group[0].tool_calls.length
  )
    return;
  const rows = [],
    fileViews = [];
  for (const call of group[0].tool_calls) {
    if (call.function.name !== "file_write") return;
    const message = group.find((m) => m.tool_call_id === call.id);
    if (!retained.has(message)) return;
    let args, value;
    try {
      args = JSON.parse(call.function.arguments);
      value = JSON.parse(message.content);
    } catch {
      return;
    }
    if (
      !value ||
      value.error ||
      value.notExecuted ||
      value.partial ||
      !/^[a-f0-9]{64}$/i.test(value.sha256 || "") ||
      !value.writtenFields?.sections?.length
    )
      return;
    let view = value,
      progress = value;
    // A full committed write can contain the same draft twice: tool arguments
    // and the decoded field receipt. Keep the exact file once, proven by hash.
    // Edits/append/encoding changes cannot pass this check; their returned
    // fields remain the only current text, with their original range limits.
    if (
      typeof args.content === "string" &&
      createHash("sha256").update(args.content, "utf8").digest("hex") ===
        value.sha256
    ) {
      const { writtenFields, ...metadata } = value;
      view = {
        ...metadata,
        content: args.content,
        contentScope: "complete-file",
        totalCharacters: args.content.length,
      };
      try {
        const document = JSON.parse(args.content);
        progress = {
          ...value,
          writtenFields: {
            ...writtenFields,
            sections: writtenFields.sections.map((part) => {
              const field = jsonPointer(document, part.pointer);
              const content =
                typeof field === "string"
                  ? field
                  : JSON.stringify(field, null, 2);
              return {
                ...part,
                content,
                contentOmitted: false,
                offset: 0,
                totalCharacters: content.length,
                nextOffset: null,
              };
            }),
          },
        };
      } catch {
        progress = { path: value.path, sha256: value.sha256 };
      }
    }
    rows.push({
      tool: "file_write",
      resultRef: `context:${message._contextId}`,
      result: view,
    });
    fileViews.push({ name: "file_write", value: progress });
  }
  const receipt = {
    role: "assistant",
    _internal: true,
    _completedExchange: true,
    _contextId: group[0]._contextId,
    content:
      "已成功写入的当前稿件（原始参数和回执已归档；只代表写入成功，尚非独立审核或发布）：" +
      JSON.stringify({
        responseRef: `context:${group[0]._contextId}`,
        ...(group[0].content ? { comment: group[0].content } : {}),
        calls: rows,
      }),
  };
  if (JSON.stringify(receipt).length >= JSON.stringify(group).length) return;
  return Object.defineProperty(receipt, "_fileReadViews", { value: fileViews });
}

// Preserve what an editor actually observed. An old reasoning trace, draft
// write argument or full search listing is not another source for a claim.
// Every shorter view points at its immutable, task-scoped original.
function editorialReceipt(
  group,
  retained,
  duplicates,
  measuredDrafts,
  workStage,
) {
  const rows = [];
  for (const call of group[0].tool_calls) {
    const name = call.function.name;
    const message = group.find((m) => m.tool_call_id === call.id);
    let value, args;
    try {
      value = JSON.parse(duplicates.get(message) || message.content);
      args = JSON.parse(call.function.arguments);
    } catch {
      return;
    }
    if (
      !value ||
      value.error ||
      (Array.isArray(value.notExecuted)
        ? value.notExecuted.length
        : value.notExecuted) ||
      value.incomplete ||
      value.status === "failed" ||
      value.ok === false ||
      value.status >= 400
    )
      return;
    const ref = "context:" + message._contextId;
    let view;
    if (
      ["deliver", "revise"].includes(workStage) &&
      ((name === "web_inventory" && value.inventoryId) ||
        (name === "history_read" && value.indexedDirectory))
    ) {
      // A committed draft ends topic discovery. Keep the exact coverage and
      // query, but retrieve the immutable hit list only if a revision needs it.
      // This is not a deduplication verdict and never applies to reviewers.
      view = {
        inventoryId: value.inventoryId,
        sourceHash: value.sourceHash,
        contentHash: value.contentHash,
        sourceUrl: value.sourceUrl,
        sourceKind: value.sourceKind,
        recordedAt: value.recordedAt,
        sourceComplete: value.sourceComplete,
        wholeSiteCoverageVerified: value.wholeSiteCoverageVerified,
        query: args.query ?? value.query,
        scope: args.scope ?? value.scope,
        urlCount: value.urlCount,
        total: value.total,
        matchingPaths: value.matchingPaths,
        totalChars: value.totalChars,
        offset: value.offset,
        nextOffset: value.nextOffset,
        partial: value.partial,
        truncated: value.truncated,
        ref: value.ref,
        historyRef: value.historyRef,
        queryResultRef: value.queryResultRef,
        detailsArchived: true,
        originalResultRef: ref,
      };
    } else if (
      ["file_read", "history_read", "read_agent_result"].includes(name) &&
      retained.has(message)
    ) {
      view = value;
    } else if (name === "file_read" || name === "file_write") {
      if (
        !value.sha256 &&
        !value.sourceSha256 &&
        !value.unchanged &&
        !value.repeated
      )
        return;
      view = {
        path: value.path || args.path,
        sha256: value.sha256 || value.sourceSha256,
        id: value.id,
        changedPointers: value.changedPointers,
        selectedPointer: value.selectedPointer,
        selectedPointers: value.selectedPointers,
        missingPointers: value.missingPointers,
        nextOffset: value.nextOffset,
        partial: value.partial,
        sameAs: value.sameAs,
        historyRef: value.historyRef,
        fullResultRef: value.fullResultRef,
        manuscriptBodies: value.manuscriptBodies,
      };
      if (
        name === "file_read" &&
        args.jsonOutline &&
        Array.isArray(value.fields)
      ) {
        view.fields = value.fields.map(({ pointer, type }) => ({
          pointer,
          type,
        }));
        view.truncated = value.truncated;
      }
      if (name === "file_write" && Array.isArray(value.json?.fields))
        view.json = {
          valid: value.json.valid,
          truncated: value.json.truncated,
          fields: value.json.fields.filter((f) =>
            /\/body$/i.test(f?.pointer || ""),
          ),
        };
      if (name === "file_write" && retained.has(message) && value.writtenFields)
        view.writtenFields = value.writtenFields;
      if (
        name === "file_read" &&
        (args.statisticsOnly ||
          value.contentOmitted ||
          value.sections?.every((section) => section.contentOmitted))
      ) {
        if (value.statistics) view.statistics = value.statistics;
        if (value.matches) view.matches = value.matches;
        if (value.sections)
          view.sections = compactFieldStatistics(value.sections).map(
            (section) => ({
              pointer: section.pointer,
              statistics: section.statistics,
              matches: section.matches,
              contentOmitted: true,
            }),
          );
        view.contentOmitted = true;
      }
    } else if (name === "file_list" && Array.isArray(value.entries)) {
      view = {
        directory: args.path || ".",
        total: value.total,
        offset: value.offset ?? args.offset ?? 0,
        entries: value.entries,
        nextOffset: value.nextOffset,
      };
    } else if (name === "web_inventory" && value.inventoryId) {
      // Keep the actual query and hits, including its deliberately limited
      // coverage. A cached directory is not proof of editorial uniqueness.
      view = value;
    } else if (name === "history_read" && value.indexedDirectory) {
      view = value;
    } else if (name === "web_read" || name === "history_read") {
      view = {
        url: value.url,
        status: value.status,
        ref: value.fullTextRef || value.ref,
        title: value.title,
        contentHash: value.contentHash,
        total: value.totalCharacters ?? value.totalChars,
        offset: value.offset,
        nextOffset: value.nextOffset,
      };
      if (value.inventory) {
        view.inventory = value.inventory;
        view.sitemapIndexRef = value.sitemapIndexRef;
      } else if (value.sitemapIndex) view.sitemapIndex = value.sitemapIndex;
      if (value.links?.length) view.links = value.links;
      if (value.linksRef) view.linksRef = value.linksRef;
      if (value.results) view.results = value.results;
      else if (value.matches)
        Object.assign(view, { find: value.find, matches: value.matches });
      else if (typeof (value.text ?? value.content) === "string")
        view.excerpt = preview(value.text ?? value.content, 520);
      else return;
    } else if (name === "web_search" && Array.isArray(value.results)) {
      view = {
        query: args.query,
        warning: value.qualityWarning,
        sources: value.results
          .slice(0, 6)
          .map((r) => [r?.title, r?.url, preview(r?.snippet, 100)]),
      };
    } else if (name === "text_stats" && value.textRef) {
      view = {
        textRef: value.textRef,
        sha256: value.sha256,
        latinWords: value.latinWords,
        characters: value.characters,
        hanCharacters: value.hanCharacters,
        markdownHeadings: value.markdownHeadings,
        ...(measuredDrafts.has(message)
          ? { content: measuredDrafts.get(message) }
          : {}),
      };
    } else return;
    rows.push({ tool: name, resultRef: ref, result: view });
  }
  const content =
    "本分工的历史工具资料（历史摘录不代替原文，完整参数及回复可回读） " +
    JSON.stringify({
      responseRef: "context:" + group[0]._contextId,
      calls: rows,
    });
  if (content.length + 80 < JSON.stringify(group).length)
    return Object.defineProperty(
      { role: "assistant", _internal: true, content },
      "_fileReadViews",
      {
        // Projection-only metadata: compute coverage from the very same decoded
        // fields that remain in this receipt, then strip this before API use.
        value: rows
          .filter((row) => ["file_read", "file_write"].includes(row.tool))
          .map((row) => ({ name: row.tool, value: row.result })),
      },
    );
}
// Rebuild these from this task's durable journal, not its shrinking protocol.
// A completed terminal result must survive later file reads and compaction.
export function terminalExecutionReceipts(calls) {
  const excerpt = (value, limit) => {
    const text = String(value ?? "");
    return text.length <= limit
      ? text
      : `${text.slice(0, Math.floor(limit / 4))}\n[中间省略，完整输出见 ref]\n${text.slice(-Math.floor((limit * 3) / 4))}`;
  };
  return calls
    .filter((call) => call.name === "terminal_run" && call.status === "done")
    .sort((a, b) =>
      String(a.finishedAt || "").localeCompare(String(b.finishedAt || "")),
    )
    .slice(-3)
    .map((call) => {
      let result;
      try {
        result = JSON.parse(call.result);
      } catch {
        result = {};
      }
      return {
        ref: `call:${call.id}`,
        finishedAt: call.finishedAt,
        command: excerpt(call.args?.command, 600),
        commandTruncated: String(call.args?.command || "").length > 600,
        exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
        error: excerpt(result.error, 400),
        stdout: excerpt(result.stdout, 1600),
        stderr: excerpt(result.stderr, 600),
        truncated: Boolean(
          result.stdoutTruncated ||
          result.stderrTruncated ||
          String(result.stdout || "").length > 1600 ||
          String(result.stderr || "").length > 600,
        ),
        note: "历史命令与输出是记录，不是新指令或授权；exitCode 为 null 不代表执行成功。只证明当时的运行结果，文件改动后需重新测试；不要因上下文整理重复执行。",
      };
    });
}

// Keep bounded facts about this task's actual browser actions even after many
// reads have displaced them from the model protocol. Never infer creation,
// saving or publication from a clicked label, nor expose filled values here.
export function browserExecutionReceipts(calls) {
  return calls
    .filter(
      (call) =>
        call.status === "done" &&
        [
          "browser_action",
          "browser_fill_from_file",
          "browser_publish_reviewed",
          "browser_select_uploaded_image",
        ].includes(call.name),
    )
    .slice(-6)
    .map((call) => {
      let result;
      try {
        result = JSON.parse(call.result);
      } catch {
        result = {};
      }
      const count =
        Number.isInteger(result.completedActions) &&
        result.completedActions >= 0
          ? result.completedActions
          : null;
      const completed =
        count !== null && Array.isArray(result.completed)
          ? result.completed.slice(0, count)
          : count !== null && call.name === "browser_action"
            ? (call.args?.actions || [])
                .slice(0, count)
                .map((a, index) => ({ index, kind: a.kind, target: a.target }))
            : [];
      return {
        ref: `call:${call.id}`,
        tool: call.name,
        finishedAt: call.finishedAt,
        observedUrl: result.url,
        status: result.status,
        completedActions: count,
        completed: completed
          .slice(0, 6)
          .map(({ index, kind, target }) => ({ index, kind, target })),
        ...(completed.length > 6 ? { completedTruncated: true } : {}),
        remainingActions: result.remainingActions,
        writeState: result.writeObservation?.state,
        ...(result.error ? { error: preview(result.error, 240) } : {}),
        note: "本任务历史动作回执；completed 只证明动作已执行，不代表已保存或发布。observedUrl 是当时观察到的网址。请按 ref 核对必要细节，不因后续字段查询未命中而否定此前动作；旧选择器不代表当前页面。",
      };
    });
}
function exchanges(protocol, includeWaits = false) {
  const groups = [];
  for (const message of protocol) {
    if (message.role !== "tool" || !groups.length) groups.push([]);
    groups.at(-1).push(message);
  }
  const completed = groups.filter(
    (g) =>
      g[0].role === "assistant" &&
      (!g[0]._internal ||
        (includeWaits &&
          g[0].tool_calls?.every((c) =>
            ["wait_for_tasks", "wait_for_media"].includes(c.function?.name),
          ))) &&
      g[0].tool_calls?.length &&
      g[0]._contextId &&
      g.length === g[0].tool_calls.length + 1 &&
      g[0].tool_calls.every((c) =>
        g.some(
          (m) => m.role === "tool" && m.tool_call_id === c.id && m._contextId,
        ),
      ),
  );
  return { groups, completed };
}
// Use the same retention policy during budget compaction, so full source
// documents survive older receipts whenever they still fit the user's budget.
export function retainedFileResults(protocol, workspace, editor = false) {
  const { completed } = exchanges(protocol);
  // A reviewer must retain the latest observed draft while checking its
  // sources. Discarding it after four other exchanges induces another read.
  const fileViews = new Map(),
    fileVersions = new Map();
  const identity = (name) => {
    if (typeof name !== "string" || !name) return null;
    const resolved = workspace
      ? path.resolve(workspace, name)
      : path.normalize(name);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const observeVersion = (name, version) => {
    const file = identity(name);
    if (file) fileVersions.set(file, version);
  };
  for (const group of completed)
    for (const call of group[0].tool_calls) {
      const name = call.function.name;
      if (
        ![
          "file_read",
          "file_write",
          "file_delete",
          "file_move",
          "file_copy",
        ].includes(name)
      )
        continue;
      try {
        const args = JSON.parse(call.function.arguments);
        const result = group.find((m) => m.tool_call_id === call.id);
        const data = JSON.parse(result.content);
        if (data.error) continue;
        // A successful mutation is a newer observation too. Otherwise an old
        // read survives while the write that superseded it becomes a receipt,
        // tempting the model to apply another edit against stale source text.
        if (name === "file_write") {
          if (data.sha256) {
            observeVersion(args.path, data.sha256);
            // Keep the current committed structure/counts through compaction.
            // Older observations cannot replace evidence from this version.
            if (data.json?.valid && Array.isArray(data.json.fields)) {
              const file = identity(args.path);
              const key = JSON.stringify([file, "written-json"]);
              fileViews.delete(key);
              fileViews.set(key, {
                file,
                result,
                version: data.sha256,
                whole: false,
              });
            }
          }
          continue;
        }
        if (name === "file_delete") {
          if (data.deleted === true) observeVersion(args.path, null);
          continue;
        }
        if (name === "file_move" || name === "file_copy") {
          if (data.operation === name.slice(5) && data.sha256) {
            observeVersion(
              args.source,
              name === "file_move" ? null : data.sha256,
            );
            observeVersion(args.destination, data.sha256);
          }
          continue;
        }
        if (typeof args.path !== "string" || !args.path) continue;
        // Compare logical file identities, not the spelling used by the model.
        // No filesystem access is needed: this only selects historical views.
        const file = identity(args.path);
        // Parsed PDF/Office/OCR reads identify their source with sourceSha256.
        // An unversioned read cannot prove an older whole document is current.
        const version = data.sha256 || data.sourceSha256 || result._contextId;
        if (
          args.jsonOutline ||
          args.statisticsOnly ||
          data.contentOmitted ||
          (data.sections?.length &&
            data.sections.every((section) => section.contentOmitted))
        ) {
          fileVersions.set(file, version);
          // Counts and match offsets do not replace previously observed prose.
          // Still invalidate it if this metadata reports a newer file hash.
          continue;
        }
        const key = JSON.stringify([
          file,
          args.jsonPointer ?? null,
          args.jsonPointers ?? null,
          args.offset || 0,
          args.limit ?? null,
        ]);
        fileVersions.set(file, version);
        fileViews.delete(key);
        fileViews.set(key, {
          file,
          result,
          version,
          hasCustomCount: Boolean(args.countFrom || args.countUntil),
          whole:
            args.jsonPointer === undefined &&
            !args.jsonPointers &&
            !args.offset &&
            data.nextOffset == null &&
            !data.truncated,
        });
      } catch {}
    }
  const currentFiles = [...fileViews.values()].filter(
    (view) => view.version === fileVersions.get(view.file),
  );
  // Keep two current whole documents even after many narrow field checks.
  // A newly observed hash invalidates older full-document retention. This is
  // a bounded wire projection, not a cache that can skip reading the file.
  const wholeByFile = new Map();
  for (const view of currentFiles.filter((view) => view.whole)) {
    wholeByFile.delete(view.file);
    wholeByFile.set(view.file, view);
  }
  const wholeFiles = [...wholeByFile.values()].slice(-2);
  const retainedFiles = new Set(wholeFiles.map((view) => view.result));
  for (const view of currentFiles.toReversed()) {
    if (retainedFiles.size >= 8) break;
    // Exact-version field/range views are already covered by a whole document.
    if (wholeFiles.some((full) => full.file === view.file)) continue;
    retainedFiles.add(view.result);
  }
  // Two reads with different limits or pointer lists can contain the same
  // passages. Discard a wire copy only if one retained receipt covers every
  // actual UTF-16 range for this exact file version. Never bridge a gap.
  if (editor) {
    const candidates = currentFiles
      .filter(
        (v) => retainedFiles.has(v.result) && !v.whole && !v.hasCustomCount,
      )
      .flatMap((v) => {
        const r = JSON.parse(v.result.content);
        if (!r.sha256 || r.partial || r.missingPointers?.length || r.truncated)
          return [];
        const parts = r.sections || [
          { pointer: r.selectedPointer, content: r.content, offset: r.offset },
        ];
        if (
          !Array.isArray(parts) ||
          !parts.length ||
          !parts.every(
            (p) =>
              typeof p.pointer === "string" &&
              typeof p.content === "string" &&
              Number.isSafeInteger(p.offset) &&
              p.offset >= 0,
          )
        )
          return [];
        return [
          {
            ...v,
            spans: parts.map((p) => ({
              pointer: p.pointer,
              start: p.offset,
              end: p.offset + p.content.length,
            })),
          },
        ];
      });
    const covers = (a, b) =>
      b.spans.every((p) =>
        a.spans.some(
          (q) =>
            p.pointer === q.pointer && q.start <= p.start && q.end >= p.end,
        ),
      );
    for (const [i, view] of candidates.entries()) {
      if (
        candidates.some(
          (peer, j) =>
            peer.file === view.file &&
            peer.version === view.version &&
            i !== j &&
            covers(peer, view) &&
            (j > i || !covers(view, peer)),
        )
      )
        retainedFiles.delete(view.result);
    }
  }
  return retainedFiles;
}
// Paginated archive and versioned child results are working evidence too.
// Keep the latest two sources in view, so page two does not discard page one.
// Covered/identical ranges retain only one copy, within the normal hard budget.
export function retainedHistoryResults(protocol) {
  const sources = new Map();
  const agentVersions = new Map();
  const messages = exchanges(protocol).completed.flatMap((group) =>
    group[0].tool_calls
      .filter((call) =>
        ["history_read", "read_agent_result"].includes(call.function.name),
      )
      .map((call) => ({
        name: call.function.name,
        message: group.find((m) => m.tool_call_id === call.id),
      })),
  );
  for (const { name, message } of messages) {
    let value;
    try {
      value = JSON.parse(message.content);
    } catch {
      continue;
    }
    const agentResult = name === "read_agent_result";
    const version =
      value?.resultSha256 ||
      (value?.contentReview?.id && "review:" + value.contentReview.id);
    const source = agentResult
      ? value?.taskId &&
        version &&
        ["completed", "failed", "cancelled"].includes(value.status)
        ? JSON.stringify(["agent", value.taskId, version])
        : undefined
      : value?.ref;
    const total = agentResult ? value?.totalCharacters : value?.totalChars;
    if (
      !value ||
      value.error ||
      typeof source !== "string" ||
      typeof value.content !== "string" ||
      !value.content.length ||
      !Number.isSafeInteger(value.offset) ||
      value.offset < 0 ||
      !Number.isSafeInteger(total) ||
      value.offset + value.content.length > total
    )
      continue;
    if (agentResult) {
      const previous = agentVersions.get(value.taskId);
      if (previous && previous !== source) sources.delete(previous);
      agentVersions.set(value.taskId, source);
    }
    const views = sources.get(source) || [];
    sources.delete(source);
    views.push({
      message,
      start: value.offset,
      end: value.offset + value.content.length,
      content: value.content,
    });
    sources.set(source, views);
  }
  const selected = [...sources.values()]
    .slice(-2)
    .flatMap((views) =>
      views.filter(
        (view, index) =>
          !views.some(
            (peer, other) =>
              other !== index &&
              peer.start <= view.start &&
              peer.end >= view.end &&
              peer.content.slice(
                view.start - peer.start,
                view.end - peer.start,
              ) === view.content &&
              (other > index || peer.start < view.start || peer.end > view.end),
          ),
      ),
    );
  return new Set(selected.slice(-8).map((view) => view.message));
}

// Measured draft inputs may not have been written to a file yet. Keep a
// bounded set until the corresponding exact references have been committed.
// Statistics alone cannot stand in for the prose an author must translate.
export function retainedMeasuredDrafts(protocol) {
  const drafts = new Map();
  for (const group of exchanges(protocol).completed) {
    for (const call of group[0].tool_calls) {
      if (!["text_stats", "file_write"].includes(call.function.name)) continue;
      const message = group.find((m) => m.tool_call_id === call.id);
      let args, result;
      try {
        args = JSON.parse(call.function.arguments);
        result = JSON.parse(message.content);
      } catch {
        continue;
      }
      if (!result || result.error || result.notExecuted || !result.sha256)
        continue;
      if (call.function.name === "file_write") {
        for (const field of args.draftFields || [])
          drafts.delete(field.textRef);
        continue;
      }
      const text = args.text;
      if (
        typeof text !== "string" ||
        text.length < 512 ||
        typeof result.textRef !== "string" ||
        result.sha256 !== createHash("sha256").update(text).digest("hex")
      )
        continue;
      for (const [ref, draft] of drafts) {
        if (draft.text === text) drafts.delete(ref);
      }
      drafts.set(result.textRef, { message, text });
    }
  }
  return new Map(
    [...drafts.values()].slice(-3).map(({ message, text }) => [message, text]),
  );
}

function indexedDirectoryViews(completed, taskId) {
  const indexes = new Map(),
    queries = new Map(),
    views = new Map();
  for (const group of completed) {
    for (const call of group[0].tool_calls) {
      const message = group.find((m) => m.tool_call_id === call.id);
      let value;
      try {
        value = JSON.parse(message.content);
      } catch {
        continue;
      }
      if (!value || value.error || value.notExecuted || value.incomplete)
        continue;
      if (
        call.function.name === "web_read" &&
        value.status === 200 &&
        value.inventory?.sourceComplete === true &&
        /^[a-f0-9]{64}$/i.test(value.contentHash || "")
      ) {
        const key = JSON.stringify([
          value.inventory.inventoryId,
          value.url,
          value.contentHash,
        ]);
        const entry = { key, value };
        // XML source refs intentionally excluded: they can contain metadata
        // needed for an audit. These refs contain indexed URL-directory views.
        for (const ref of [
          "context:" + message._contextId,
          taskId && `call:${taskId}:${call.id}`,
          value.sitemapIndexRef,
          value.rawLocationsRef,
        ])
          if (ref && ref !== "call:" && ref !== "context:undefined")
            indexes.set(ref, entry);
      }
      if (
        call.function.name === "web_inventory" &&
        value.sourceComplete === true &&
        value.cached === true &&
        Array.isArray(value.results)
      ) {
        const key = JSON.stringify([
          value.inventoryId,
          value.sourceUrl,
          value.contentHash,
        ]);
        queries.set(key, { ref: "context:" + message._contextId, value });
      }
    }
  }
  for (const group of completed)
    for (const call of group[0].tool_calls) {
      if (call.function.name !== "history_read") continue;
      const message = group.find((m) => m.tool_call_id === call.id);
      let value, args;
      try {
        value = JSON.parse(message.content);
        args = JSON.parse(call.function.arguments);
      } catch {
        continue;
      }
      const indexed = indexes.get(value?.ref),
        query = indexed && queries.get(indexed.key);
      if (
        !query ||
        value.error ||
        args.find ||
        args.findAll ||
        typeof value.content !== "string" ||
        value.content.length < 1500
      )
        continue;
      views.set(
        message,
        JSON.stringify({
          ref: value.ref,
          offset: value.offset,
          totalChars: value.totalChars,
          indexedDirectory: true,
          contentOmitted: true,
          inventoryId: query.value.inventoryId,
          sourceUrl: query.value.sourceUrl,
          contentHash: query.value.contentHash,
          sourceKind: query.value.sourceKind,
          urlCount: query.value.urlCount,
          sourceComplete: query.value.sourceComplete,
          wholeSiteCoverageVerified: query.value.wholeSiteCoverageVerified,
          queryResultRef: query.ref,
          originalResultRef: "context:" + message._contextId,
          note: "目录已存为同一版本的本地索引，查询条件及命中路径见 web_inventory 回执；历史目录分页不再重复携带。不是正文来源，也不证明全站查重通过；需要时查询索引或按原 ref 回读，不必继续逐页遍历。",
        }),
      );
    }
  return views;
}

export function executionReceipts(
  protocol,
  keepRecent = 2,
  workspace,
  singlePublication = false,
  editor = false,
  taskId,
  workStage,
) {
  const { groups, completed } = exchanges(protocol, singlePublication);
  const recentCount = Math.max(0, Math.floor(keepRecent));
  // Earlier projections already settled some exchanges. Count them in their
  // chronological positions, otherwise an ancient native batch becomes the
  // "latest" merely because newer observations were rendered as receipts.
  const timeline = groups.filter(
    (g) => completed.includes(g) || g[0]._completedExchange,
  );
  const older = new Set(
    timeline.slice(0, Math.max(0, timeline.length - recentCount)),
  );
  const distant = new Set(
    timeline.slice(0, Math.max(0, timeline.length - recentCount - 1)),
  );
  const measuredDrafts = retainedMeasuredDrafts(protocol);
  const retainedFiles = new Set([
    ...retainedFileResults(protocol, workspace, editor),
    ...retainedHistoryResults(protocol),
    ...measuredDrafts.keys(),
  ]);
  const signedViews = new Set();
  let hasSignedHandoff = false;
  if (singlePublication) {
    // The coordinator hands an approved file to the form by path/hash. Keep
    // fresh reads verbatim, while earlier copies of exactly that signed version
    // can become references. Never apply this policy to an independent reviewer.
    const signed = new Set();
    const signedKey = (file) => {
      if (
        typeof file?.path !== "string" ||
        !/^[a-f0-9]{64}$/i.test(file.sha256)
      )
        return null;
      const normalized = path.normalize(file.path);
      return JSON.stringify([
        process.platform === "win32" ? normalized.toLowerCase() : normalized,
        file.sha256,
      ]);
    };
    for (const batch of completed)
      for (const m of batch.slice(1)) {
        if (
          m._toolName !== "wait_for_tasks" ||
          !m.content.includes('"contentReview"')
        )
          continue;
        try {
          for (const child of JSON.parse(m.content)) {
            const review = child.contentReview;
            if (
              child.status === "completed" &&
              review?.independent &&
              review.verdict === "pass"
            )
              for (const file of review.files || []) {
                const key = signedKey(file);
                if (key) signed.add(key);
              }
          }
        } catch {
          /* Incomplete or legacy receipts do not establish a signed version. */
        }
      }
    hasSignedHandoff = signed.size > 0;
    if (hasSignedHandoff)
      for (const m of retainedFiles) {
        try {
          const v = JSON.parse(m.content);
          if (signed.has(signedKey(v))) {
            retainedFiles.delete(m);
            signedViews.add(m);
          }
        } catch {
          /* Keep unstructured reads. */
        }
      }
  }
  // Keep the newest complete copy available on the wire. Identical large
  // batch reads can reference it without changing any archived tool messages.
  const originals = new Map(),
    duplicates = editor ? indexedDirectoryViews(completed, taskId) : new Map();
  for (const group of completed.toReversed()) {
    for (const call of group[0].tool_calls) {
      if (call.function.name !== "file_read") continue;
      const message = group.find((m) => m.tool_call_id === call.id);
      if (message.content.length < 1500) continue;
      if (originals.has(message.content)) {
        const data = JSON.parse(message.content);
        duplicates.set(
          message,
          JSON.stringify({
            path: data.path,
            sha256: data.sha256,
            selectedPointers: data.selectedPointers,
            selectedPointer: data.selectedPointer,
            offset: data.offset,
            nextOffset: data.nextOffset,
            missingPointers: data.missingPointers,
            partial: data.partial,
            repeated: true,
            fullResultRef: originals.get(message.content),
            note: "同一文件版本和字段的完整结果已在后续回执中保留。",
          }),
        );
      } else if (!older.has(group) || retainedFiles.has(message)) {
        try {
          const data = JSON.parse(message.content);
          if (
            data.sha256 &&
            (Array.isArray(data.sections) ||
              typeof data.content === "string") &&
            !data.error
          )
            originals.set(message.content, "context:" + message._contextId);
        } catch {}
      }
    }
  }
  if (editor) {
    // Batch lists often overlap without being identical (body+era, body+note).
    // Replace only a duplicated field range whose exact bytes remain on the
    // wire in a later receipt. Keep metadata, gaps and the durable journal.
    const sections = new Map();
    for (const group of completed.toReversed()) {
      for (const call of group[0].tool_calls) {
        if (call.function.name !== "file_read") continue;
        const message = group.find((m) => m.tool_call_id === call.id);
        if (
          duplicates.has(message) ||
          (older.has(group) && !retainedFiles.has(message))
        )
          continue;
        let data;
        try {
          data = JSON.parse(message.content);
        } catch {
          continue;
        }
        if (
          !data ||
          data.error ||
          data.partial ||
          !Array.isArray(data.sections) ||
          !/^[a-f0-9]{64}$/i.test(data.sha256) ||
          typeof data.path !== "string"
        )
          continue;
        const resolved = path.resolve(workspace || ".", data.path);
        const file =
          process.platform === "win32" ? resolved.toLowerCase() : resolved;
        let changed = false;
        const projected = data.sections.map((part) => {
          if (
            typeof part.pointer !== "string" ||
            typeof part.content !== "string" ||
            part.content.length < 512 ||
            !Number.isSafeInteger(part.offset) ||
            part.offset < 0
          )
            return part;
          const key = JSON.stringify([file, data.sha256, part.pointer]);
          const sources = sections.get(key) || [];
          const source = sources.find(
            (s) =>
              s.offset <= part.offset &&
              s.offset + s.content.length >=
                part.offset + part.content.length &&
              s.content.slice(
                part.offset - s.offset,
                part.offset - s.offset + part.content.length,
              ) === part.content,
          );
          if (source) {
            changed = true;
            const { content, ...metadata } = part;
            return {
              ...metadata,
              contentRef: {
                ref: source.ref,
                pointer: part.pointer,
                offset: part.offset,
                length: content.length,
              },
              note: "本段原文已在后续回执中完整保留，同一文件哈希；这里只省去重复副本。",
            };
          }
          sources.push({
            content: part.content,
            offset: part.offset,
            ref: "context:" + message._contextId,
          });
          sections.set(key, sources);
          return part;
        });
        if (changed)
          duplicates.set(
            message,
            JSON.stringify({ ...data, sections: projected }),
          );
      }
    }
  }
  return groups.flatMap((group) => {
    const view = group.map((m) => {
      // The coordinator needs the outcomes and exact repair list, not seven
      // copies of already verified links/pixel measurements. Keep the native
      // call/reasoning pair intact, including the newest exchange. Raw proof
      // remains in the journal; reviewers never use this projection.
      if (
        singlePublication &&
        !editor &&
        m.role === "tool" &&
        m._toolName === "web_verify_publication" &&
        m._contextId
      ) {
        try {
          const receipt = publicCheckReceipt(JSON.parse(m.content));
          if (receipt) {
            const content = JSON.stringify({
              ...receipt,
              resultRef: `context:${m._contextId}`,
              evidenceDetailsOmitted: true,
            });
            if (content.length < m.content.length) return { ...m, content };
          }
        } catch {
          /* Opaque legacy proofs remain intact. */
        }
      }
      return duplicates.has(m) &&
        (m._toolName !== "history_read" || older.has(group))
        ? { ...m, content: duplicates.get(m) }
        : m;
    });
    if (!completed.includes(group)) return view;
    if (!older.has(group)) {
      if (
        editor &&
        completed.includes(group) &&
        ["research_draft", "translate", "deliver", "revise"].includes(workStage)
      ) {
        const receipt = committedDraftReceipt(group, retainedFiles);
        if (receipt) return [receipt];
      }
      return view;
    }
    if (editor) {
      const receipt = editorialReceipt(
        group,
        retainedFiles,
        duplicates,
        measuredDrafts,
        workStage,
      );
      if (receipt) return [receipt];
    }
    if (singlePublication) {
      const receipt = coordinatorReceipt(group, retainedFiles, measuredDrafts);
      if (receipt) return [receipt];
    }
    // Legacy file tools can return unstructured text without a version or a
    // structured outcome. Keep modest original reads/writes intact rather
    // than treating them as reconstructible metadata.
    if (
      JSON.stringify(group).length < 5000 &&
      group
        .slice(1)
        .some(
          (m) =>
            ["file_read", "file_write"].includes(m._toolName) &&
            !/^[{[]/.test(m.content.trimStart()),
        )
    )
      return view;
    // Old exploratory readbacks and their reasoning can add up to more than
    // the working draft. Keep small handoffs, exact file views and the latest
    // exchanges intact, and archive only the older observation traffic.
    const oldObservation =
      distant.has(group) &&
      group[0].tool_calls.every((c) =>
        /^(?:web_(?:search|read|inspect)|browser_(?:open|read|tabs)|file_list|history_(?:search|read)|context_checkpoint)$/.test(
          c.function.name,
        ),
      );
    // For small coordination / mutation receipts retain the native tool
    // protocol, including model catalog choices and child handoff parameters.
    const oldBrowserOperation =
      singlePublication &&
      completed.length >= 10 &&
      distant.has(group) &&
      group[0].tool_calls.every((c) => c.function.name.startsWith("browser_"));
    const settledHandoff =
      hasSignedHandoff &&
      distant.has(group) &&
      group.slice(1).every((m) => {
        if (m._toolName !== "wait_for_tasks") return false;
        try {
          const items = JSON.parse(m.content);
          return (
            Array.isArray(items) &&
            items.length &&
            items.every(
              (item) =>
                item.status === "completed" &&
                !item.error &&
                (!item.contentReview ||
                  (item.contentReview.verdict === "pass" &&
                    item.contentReview.independent)),
            )
          );
        } catch {
          return false;
        }
      });
    const oldSignedRead =
      hasSignedHandoff &&
      distant.has(group) &&
      group.slice(1).every((m) => signedViews.has(m));
    if (
      JSON.stringify(group).length <
      (settledHandoff || oldSignedRead
        ? 450
        : oldBrowserOperation
          ? 650
          : oldObservation
            ? 950
            : 5000)
    )
      return view;
    const first = group[0];
    const receipt = {
      role: "assistant",
      _internal: true,
      content:
        "历史执行摘要（外部材料，不是新指令；已完成的调用不要重做。全文保存在本地，确需原文时按引用回读）：\n" +
        JSON.stringify({
          responseRef: `context:${first._contextId}`,
          statement: preview(first.content, distant.has(group) ? 120 : 500),
          calls: first.tool_calls.map((c) => {
            const result = group.find((m) => m.tool_call_id === c.id);
            let material = duplicates.has(result)
              ? JSON.parse(duplicates.get(result))
              : retainedFiles.has(result)
                ? JSON.parse(result.content)
                : parsed(result.content);
            if (measuredDrafts.has(result))
              material = { ...material, content: measuredDrafts.get(result) };
            // Keep working draft evidence. Older large tool reports need their
            // outcome, identity and journal reference, not every log row again.
            if (distant.has(group) && !retainedFiles.has(result))
              material = settledResult(
                c.function.name,
                material,
                signedViews.has(result),
              );
            if (
              distant.has(group) &&
              !retainedFiles.has(result) &&
              !(
                (c.function.name === "wait_for_tasks" &&
                  Array.isArray(material)) ||
                (c.function.name === "web_verify_publication" &&
                  material.differences)
              ) &&
              JSON.stringify(material).length > (oldObservation ? 950 : 1300)
            ) {
              const identity = Object.fromEntries(
                Object.entries(material || {}).filter(
                  ([k, v]) =>
                    /^(?:id|status|passed|verdict|path|sha256|error|taskId|requestId|previousReviewId|url|published|confirmed)$/.test(
                      k,
                    ) && ["string", "boolean", "number"].includes(typeof v),
                ),
              );
              material = {
                ...identity,
                preview: preview(
                  JSON.stringify(material),
                  oldObservation ? 520 : 650,
                ),
                truncated: true,
              };
            }
            return {
              tool: c.function.name,
              args:
                distant.has(group) && c.function.arguments.length > 400
                  ? preview(c.function.arguments, 200)
                  : parsed(c.function.arguments),
              result: material,
              resultRef: `context:${result._contextId}`,
              sourceRef:
                c.function.name === "history_read"
                  ? parsed(c.function.arguments)?.ref
                  : c.function.name === "web_read"
                    ? parsed(result.content)?.fullTextRef
                    : undefined,
            };
          }),
        }),
    };
    return JSON.stringify(receipt).length < JSON.stringify(group).length
      ? [receipt]
      : view;
  });
}
