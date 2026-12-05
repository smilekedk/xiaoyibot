// Project stale UI state only. Execution receipts and exact archived content
// remain available; old controls are never advertised as the current page.
export function currentBrowserViews(
  protocol,
  compactRecoveredUi = false,
  livePageIds,
  resolveHistoryObservation,
) {
  const livePages = Array.isArray(livePageIds) ? new Set(livePageIds) : null;
  const pages = new Map(),
    latestPages = new Map(),
    latestForms = new Map(),
    views = new Map();
  const names = new Set([
    "browser_open",
    "browser_read",
    "browser_action",
    "browser_fill_from_file",
    "browser_publish_reviewed",
    "browser_select_uploaded_image",
  ]);
  for (const message of protocol)
    for (const call of message.tool_calls || []) {
      if (!names.has(call.function?.name)) continue;
      try {
        pages.set(call.id, JSON.parse(call.function.arguments).pageId);
      } catch {}
    }
  for (const message of protocol.toReversed()) {
    if (message.role !== "tool" || !names.has(message._toolName)) continue;
    let data;
    try {
      data = JSON.parse(message.content);
    } catch {
      continue;
    }
    const pageId = data.pageId || pages.get(message.tool_call_id);
    if (!pageId || !data.url) continue;
    const fields = data.inputs || data.fields;
    // An action without an observation (for example, an uncertain timeout)
    // cannot supersede a previously observed form.
    if (!Array.isArray(fields) || data.observationUnavailable) continue;
    const closed = livePages !== null && !livePages.has(pageId);
    const newerPage = latestPages.get(pageId);
    if (!newerPage) latestPages.set(pageId, { message, url: data.url });
    const navigated = newerPage && newerPage.url !== data.url;
    const key = JSON.stringify([pageId, data.url]);
    const fullForm =
      data.inputCount > 0 &&
      !data.requestedFields &&
      !data.controlsOnly &&
      data.nextInputOffset == null &&
      (data.completeFieldObservation === true ||
        (fields.length === data.inputCount && !data.omittedFields));
    // Body-text pagination is independent of input pagination. A complete
    // field observation can replace old fields even on a very long document.
    const newerForm = latestForms.get(key);
    if (!navigated && fullForm && !newerForm) latestForms.set(key, message);
    if (!closed && !navigated && !(fullForm && newerForm)) continue;
    const receipt = { ...data };
    for (const field of [
      "inputs",
      "fields",
      "elements",
      "controls",
      "images",
      "widgets",
      "activeOverlay",
      "widgetIndex",
      "fieldQueryCandidates",
      "readinessNote",
      "renderPending",
    ])
      delete receipt[field];
    // Field snapshots may be complete while text is paginated. Those text
    // segments contain distinct evidence, not repeated form state.
    if (
      closed ||
      (data.inputCount > 0 &&
        Array.isArray(data.notices) &&
        (data.nextOffset == null || message._toolName !== "browser_read") &&
        !(data.offset > 0))
    ) {
      delete receipt.text;
      delete receipt.textPreview;
    }
    const replacement = navigated ? newerPage.message : newerForm;
    views.set(message, {
      ...message,
      content: JSON.stringify({
        ...receipt,
        historyRef: `context:${message._contextId}`,
        ...(closed
          ? { pageClosed: true }
          : navigated
            ? {
                currentPageRef: `context:${replacement._contextId}`,
                currentPageUrl: newerPage.url,
              }
            : { newerFormRef: `context:${replacement._contextId}` }),
        formNote: closed
          ? "此页面已关闭或执行器已重启，旧 pageId 和控件均已失效。网址与已执行动作仅是历史证据，不代表当前页面；需要继续时重新打开本任务网址并使用新的观察。原始页面记录仍在 historyRef。"
          : navigated
            ? "此标签页已经导航，旧控件不能用于当前页面。当前控件见 currentPageRef；旧页面原文见 historyRef。已执行动作、错误和网站提示仍是有效的历史记录，不得重复执行。"
            : "此表单快照已有更新，当前摘要见 newerFormRef；摘要可能省略字段，需要时对当前页面定向读取。已执行动作、错误和网站提示仍按本条记录核对；旧字段原值可回读 historyRef，不代表当前状态。",
      }),
    });
  }
  if (compactRecoveredUi) {
    const originals = new Map(
      protocol.map((m, index) => [String(m._contextId), { m, index }]),
    );
    for (const [index, message] of protocol.entries()) {
      if (message.role !== "tool" || message._toolName !== "history_read")
        continue;
      let recovered;
      try {
        recovered = JSON.parse(message.content);
      } catch {
        continue;
      }
      if (recovered.error || typeof recovered.content !== "string")
        continue;
      const sourceId = /^context:(\d+)$/.exec(recovered.ref || "")?.[1];
      let source = originals.get(sourceId)?.m, observation;
      try {
        source ||= resolveHistoryObservation?.(recovered.ref);
        if (source?.role !== "tool" || !names.has(source._toolName)) continue;
        observation = JSON.parse(source.content);
      } catch {
        continue;
      }
      const pageId = observation.pageId || pages.get(source.tool_call_id);
      if (!pageId || !observation.url || !Array.isArray(observation.inputs || observation.fields)) continue;
      const closed = livePages !== null && !livePages.has(pageId);
      const newerPage = latestPages.get(pageId);
      const navigated = newerPage && newerPage.url !== observation.url;
      let replacement = navigated ? newerPage.message : latestForms.get(JSON.stringify([pageId, observation.url]));
      if (closed) {
        // A restart changes page IDs. A later complete live view of this exact
        // URL can replace an earlier recovery without trusting partial JSON.
        replacement = [...latestForms.values()].find(candidate => {
          const value = JSON.parse(candidate.content);
          return value.url === observation.url && livePages.has(value.pageId || pages.get(candidate.tool_call_id));
        });
      }
      const replacementId = replacement?._contextId;
      // A deliberate recovery stays visible until a subsequent complete live
      // observation replaces it. Partial views or another tab cannot do so.
      if (
        replacementId == null ||
        (originals.get(String(replacementId))?.index ?? -1) <= index
      ) {
        if (closed) views.set(message, {
          ...message,
          content: JSON.stringify({
            ...recovered,
            pageClosed: true,
            formNote: "原页面已关闭或执行器已重启；旧 pageId 与控件已失效，本次回读仅是历史证据，不能用于执行。",
          }),
        });
        continue;
      }
      const replacementRef = `context:${replacementId}`;
      const { content, ...metadata } = recovered;
      views.set(message, {
        ...message,
        content: JSON.stringify({
          ...metadata,
          contentOmitted: true,
          historyRef: `context:${message._contextId}`,
          sourceRef: recovered.ref,
          currentObservationRef: replacementRef,
          sourceOutcome: Object.fromEntries(
            [
              "error",
              "notices",
              "validationErrors",
              "validationErrorCount",
              "validationErrorsTruncated",
              "status",
              "completedActions",
              "remainingActions",
              "nextActionIndex",
              "notExecuted",
              "writeObservation",
            ]
              .filter((k) => observation[k] !== undefined)
              .map((k) => [k, observation[k]]),
          ),
          note: "回读的是已经被后续完整页面观察替代的旧控件；原始片段仍在 historyRef，当前控件见 currentObservationRef。已执行动作与错误不得忽略或重放。",
        }),
      });
    }
  }
  return views;
}
