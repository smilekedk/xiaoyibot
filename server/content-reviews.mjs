import { hash } from "./runtime.mjs";
import { now } from "./store.mjs";
import path from "node:path";
import { sameDirectory } from "./workspace.mjs";
import { assertWorkCompatibility } from "./work-contract.mjs";

const reviewPath = (value) => {
  const normalized = path.posix.normalize(value.replaceAll("\\", "/"));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
};

const sourceUrl = (value) => {
  try {
    const url = new URL(value);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return;
    url.hash = "";
    return url.href;
  } catch {}
};

// Pass observed sources alongside the exact manuscript, not an author's claim
// that a fact was checked. Only this review's contributing tasks and cited URLs
// qualify. Source text remains untrusted material for an independent verdict.
export function reviewSourceEvidence(runtime, task, files, artifacts, urls) {
  const cited = new Set(urls.map(sourceUrl).filter(Boolean));
  if (!cited.size) return [];
  const taskIds = new Set([task.id]);
  for (const artifact of artifacts) {
    const source = runtime.store.taskSummary(artifact.taskId);
    if (
      artifact.external ||
      !source ||
      source.rootId !== task.rootId ||
      source.botWorkspaceId !== task.botWorkspaceId ||
      source.knowledgeContext?.siteOrigin !==
        task.knowledgeContext?.siteOrigin ||
      !sameDirectory(artifact.workspace || runtime.workspace, runtime.workspace)
    )
      continue;
    if (
      files.some(
        (file) =>
          file.sha256 === artifact.sha256 &&
          sameDirectory(
            path.resolve(runtime.workspace, file.path),
            path.resolve(runtime.workspace, artifact.path),
          ),
      )
    )
      taskIds.add(source.id);
  }
  const calls = runtime.store.db
    .prepare(
      `SELECT body FROM calls WHERE task_id IN (${[...taskIds].map(() => "?").join(",")})
     AND json_extract(body,'$.name')='web_read' AND json_extract(body,'$.status')='done'
     ORDER BY rowid DESC LIMIT 80`,
    )
    .all(...taskIds);
  const evidence = [],
    seen = new Set();
  let characters = 0;
  for (const row of calls) {
    let call, result;
    try {
      call = JSON.parse(row.body);
      result = JSON.parse(call.result);
    } catch {
      continue;
    }
    const url = sourceUrl(result?.url);
    if (
      !url ||
      !cited.has(url) ||
      seen.has(url) ||
      result.error ||
      !(
        (result.status >= 200 && result.status < 300) ||
        (result.provider === "deepseek" && result.status == null)
      ) ||
      !/^context:\d+$/.test(result.fullTextRef || "")
    )
      continue;
    const entry = runtime.store.contextEntry(
      Number(result.fullTextRef.slice(8)),
    );
    if (
      entry?.task_id !== call.taskId ||
      entry.message.source?.tool !== "web_read" ||
      sourceUrl(entry.message.source.url) !== url ||
      typeof entry.message.content !== "string"
    )
      continue;
    const source = entry.message.content;
    const quotes = [
      ...new Set(
        (Array.isArray(result.results) ? result.results : []).flatMap((item) =>
          (Array.isArray(item?.matches) ? item.matches : []).map(
            (match) => match?.excerpt,
          ),
        ),
      ),
    ].filter((quote) => typeof quote === "string" && source.includes(quote));
    const selected = quotes.length ? quotes.join("\n[…]\n") : source;
    const excerpt = selected.slice(0, 1400);
    const item = {
      url,
      readAt: call.finishedAt,
      sourceTaskId: call.taskId,
      ref: result.fullTextRef,
      sourceSha256: hash(source),
      totalCharacters: source.length,
      excerpt,
      excerptTruncated: selected.length > excerpt.length,
    };
    const size = JSON.stringify(item).length;
    if (characters + size > 7000) break;
    evidence.push(item);
    seen.add(url);
    characters += size;
    if (evidence.length >= 6) break;
  }
  return evidence;
}

// Compare observed draft values, not the fields an author claims to have
// edited. An array (including the source list) is one value. Bound the index;
// legacy or unusually shaped articles fall back to a normal full review.
export function reviewFieldIndex(article) {
  const fields = [];
  const escape = (key) => key.replaceAll("~", "~0").replaceAll("/", "~1");
  for (const [key, value] of Object.entries(article)) {
    const prefix = "/" + escape(key);
    const section =
      /^[a-z]{2}(?:-[a-z]{2,4})?$/i.test(key) &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length;
    const entries = section
      ? Object.entries(value).map(([k, v]) => [prefix + "/" + escape(k), v])
      : [[prefix, value]];
    for (const [pointer, entry] of entries) {
      if (fields.length >= 96 || pointer.length > 160) return;
      fields.push([pointer, hash(JSON.stringify(entry))]);
    }
  }
  return fields;
}

export function revisionFields(files, indexes, previous) {
  if (!previous) return [];
  return files.flatMap((file) => {
    const before = previous.files?.find(
      (f) => reviewPath(f.path) === reviewPath(file.path),
    );
    if (!before) return [{ path: file.path, scope: "new-file" }];
    if (before.sha256 === file.sha256)
      return [{ path: file.path, scope: "identical-bytes" }];
    const old = previous.fieldIndexes?.find(
      (v) =>
        v.sha256 === before.sha256 &&
        reviewPath(v.path) === reviewPath(file.path),
    );
    const next = indexes.find(
      (v) =>
        v.sha256 === file.sha256 &&
        reviewPath(v.path) === reviewPath(file.path),
    );
    if (!old || !next) return [{ path: file.path, scope: "read-changed-file" }];
    const a = new Map(old.fields),
      b = new Map(next.fields);
    const pointers = [...new Set([...a.keys(), ...b.keys()])].filter(
      (p) => a.get(p) !== b.get(p),
    );
    return [
      {
        path: file.path,
        scope: pointers.length ? "changed-fields" : "bytes-changed-check-file",
        pointers,
      },
    ];
  });
}

export async function assertReviewedManuscript(
  store,
  rootId,
  pathname,
  digest,
  file,
  resolveFile,
  slug,
  origin,
) {
  const all = store.db
    .prepare(
      "SELECT body FROM records WHERE kind='contentReviewRequests' AND json_extract(body,'$.rootId')=? ORDER BY rowid DESC",
    )
    .all(rootId)
    .map((r) => JSON.parse(r.body));
  const aliases = new Set([reviewPath(pathname)]);
  for (const name of new Set(all.flatMap((r) => r.files.map((f) => f.path)))) {
    if (aliases.has(reviewPath(name))) continue;
    try {
      if (sameDirectory(await resolveFile(name), file))
        aliases.add(reviewPath(name));
    } catch {
      // A missing/out-of-workspace file cannot identify this source.
    }
  }
  const sameFile = (request, f) =>
    aliases.has(reviewPath(f.path)) ||
    (slug &&
      request.articleSlugs?.some(
        (s) =>
          s.slug === slug &&
          s.origin === origin &&
          reviewPath(s.path) === reviewPath(f.path),
      ));
  const requests = all.filter((r) => r.files.some((f) => sameFile(r, f)));
  if (!requests.length) return;
  const sameVersion = (request, f) =>
    sameFile(request, f) && f.sha256 === digest;
  // A changed version needs its own independent decision. A current pending or
  // blocking decision must not resurrect an earlier pass for those same bytes.
  const request = requests.find((r) => r.files.some((f) => sameVersion(r, f)));
  const review =
    request?.reviewId && store.get("contentReviews", request.reviewId);
  if (
    request?.status === "pass" &&
    review?.verdict === "pass" &&
    review.independent &&
    review.rootId === rootId &&
    review.taskId === request.childId &&
    review.botId === request.reviewerId &&
    review.requestId === request.id &&
    review.files.some((f) => sameVersion(request, f))
  )
    return review.id;
  const prior = requests.find((r) => r.reviewId);
  throw Object.assign(
    new Error(
      `稿件 ${pathname} 的当前 SHA256 ${digest} 尚无对应版本的独立审核通过记录。网页未填写。请将变更字段交原审核员定向复核${prior ? "，引用 " + prior.reviewId : ""}，通过后继续。`,
    ),
    { noEffect: true },
  );
}

// Group selection is an execution scope, not permission to read another
// group's memories. A private coordinator can select only a group it manages.
export function reviewScope(runtime, ctx, groupId, requestedReviewerId) {
  let group = runtime.group(ctx.task);
  if (groupId && group?.id !== groupId)
    group = runtime.groups.target(ctx, groupId);
  if (
    !group &&
    !groupId &&
    !requestedReviewerId &&
    runtime.groups.isManager(ctx.bot, ctx.task)
  ) {
    const created = runtime.groups
      .managed(ctx.bot)
      .filter((g) => g.creationRootId === ctx.task.rootId && g.reviewerId);
    if (created.length === 1) group = created[0];
    else if (created.length > 1)
      throw new Error(
        "本任务有多个审核群，请用 groupId 明确选择，不会猜测审核人。",
      );
  }
  if (group && (group.archived || !group.members.includes(ctx.bot.id)))
    throw new Error("当前 Bot 不在可用审核群中。");
  if (
    group?.siteOrigin &&
    group.siteOrigin !== runtime.knowledge.context(ctx.task).siteOrigin
  )
    throw new Error("目标群的网站范围与当前任务不同，不能跨网站送审。");
  const configuredReviewerId =
    group?.reviewerId || runtime.reviewerFor(ctx.task, ctx.bot);
  if (requestedReviewerId && requestedReviewerId !== configuredReviewerId) {
    if (configuredReviewerId || group || ctx.task.originGroupId)
      throw new Error(
        "已有指定审核人或群审核范围，不能用 reviewerId 替换；请使用原审核人。",
      );
    runtime.groups.manager(ctx);
    if (!runtime.store.get("bots", requestedReviewerId))
      throw new Error("请选择有效的固定 Bot 作为本任务独立审核人。");
    if (ctx.task.workProtocol === 1)
      assertWorkCompatibility(runtime.getBot(requestedReviewerId), {
        kind: "review",
      });
  }
  const reviewerId = requestedReviewerId || configuredReviewerId;
  if (reviewerId)
    runtime.botWorkspaces.assertTaskReceiver(ctx.task, reviewerId);
  let ancestor = ctx.task;
  while (ancestor) {
    if (
      ancestor.botId === reviewerId ||
      ancestor.agent?.ownerBotId === reviewerId
    )
      throw new Error(
        "审核人不能是本任务的作者或上级执行者，请配置独立审核 Bot。",
      );
    ancestor =
      ancestor.parentId && runtime.store.get("tasks", ancestor.parentId);
  }
  if (!reviewerId || (group && !group.members.includes(reviewerId)))
    throw new Error(
      "请配置独立审核 Bot；无群的私聊主 Bot 也可用 reviewerId 直接选择审核人，无需建群。",
    );
  return { group, reviewerId };
}

export function saveContentReview(runtime, ctx, args, files) {
  const request =
    ctx.task.contentReviewRequestId &&
    runtime.store.get("contentReviewRequests", ctx.task.contentReviewRequestId);
  const parent =
    ctx.task.parentId && runtime.store.get("tasks", ctx.task.parentId);
  const group = runtime.group(ctx.task);
  const configuredGroup = request?.groupId
    ? runtime.store.get("groups", request.groupId)
    : group;
  if (
    request &&
    (request.rootId !== ctx.task.rootId ||
      request.taskId !== parent?.id ||
      (request.groupId &&
        (!configuredGroup ||
          configuredGroup.archived ||
          configuredGroup.reviewerId !== request.reviewerId ||
          !configuredGroup.members.includes(ctx.bot.id))))
  )
    throw new Error("审核归属或群审核人已变化，请重新送审。");
  const reviewer =
    request?.reviewerId ||
    (parent &&
    group &&
    !group.archived &&
    group.members.includes(parent.botId) &&
    group.members.includes(ctx.bot.id)
      ? group.reviewerId
      : runtime.reviewerFor(
          parent || ctx.task,
          runtime.getBot((parent || ctx.task).botId),
        ));
  let selfAncestor = parent;
  while (selfAncestor && selfAncestor.botId !== ctx.bot.id)
    selfAncestor =
      selfAncestor.parentId &&
      runtime.store.get("tasks", selfAncestor.parentId);
  const independent = Boolean(
    parent && !selfAncestor && reviewer === ctx.bot.id,
  );
  if (!independent && reviewer && reviewer !== ctx.bot.id)
    throw new Error(
      "这是提交审核结论，不是送审。请用 request_content_review 交给配置的独立审核 Bot；主 Bot 不能自行填写空 findings 取得独立通过。",
    );
  if (
    request &&
    (request.childId !== ctx.task.id || request.reviewerId !== ctx.bot.id)
  )
    throw new Error(
      "提交版本与指派的审核请求不一致，请重新送审实际修改后的文件。",
    );
  if (request && fileSet(request.files) !== fileSet(files))
    throw new Error(
      `提交文件清单与本次请求不一致。本次 files 应绑定 ${JSON.stringify(request.files)}。误加辅助图片时，只更正提交参数，图片核对结论写入 summary 或 findings。稿件文件确实修改后，再请主 Bot 重新送审。`,
    );
  if (
    request &&
    args.previousReviewId &&
    args.previousReviewId !== request.previousReviewId
  )
    throw new Error("复审必须引用本次请求绑定的前次审核，不能替换旧问题清单。");
  const prior =
    (args.previousReviewId || request?.previousReviewId) &&
    runtime.store.get(
      "contentReviews",
      args.previousReviewId || request.previousReviewId,
    );
  if (request?.reviewId) {
    const saved = runtime.store.get("contentReviews", request.reviewId);
    if (saved)
      return {
        ...saved,
        reused: true,
        note: "本次审核请求已交付正式结论，重复提交不会覆盖旧结论。修订或新证据应由主 Bot 引用原 reviewId 发起针对性复审。",
      };
  }
  if (
    (args.previousReviewId || request?.previousReviewId) &&
    (!prior || prior.rootId !== ctx.task.rootId)
  )
    throw new Error("前次审核不存在或不属于当前任务链。");
  const levelAdjustments = [];
  const findings = args.findings.map((f, i) => {
    const adopted = request?.requiredFindingIds?.includes(f.id);
    const mustBlock =
      ["fact", "translation", "function"].includes(f.category) || adopted;
    if (mustBlock && f.level !== "blocking")
      levelAdjustments.push({
        id: f.id || `finding-${i + 1}`,
        submittedLevel: f.level,
        effectiveLevel: "blocking",
        reason: adopted
          ? "主 Bot 已把该建议列为本次必须解决项。"
          : "此问题被审核员归类为事实、含义或功能错误，按审核规则属于阻断项；不是纯措辞建议。",
      });
    return {
      ...f,
      id: f.id || `finding-${i + 1}`,
      // A requirement category also contains reminders about limits already
      // satisfied. Preserve their optional level; don't turn them into defects.
      // Actual fact/meaning/function errors and explicitly adopted items block.
      ...(mustBlock ? { level: "blocking" } : {}),
    };
  });
  if (new Set(findings.map((f) => f.id)).size !== findings.length)
    throw new Error("审核问题 ID 不能重复。");
  if (prior) {
    for (const finding of prior.findings.filter(
      (f) =>
        f.level === "blocking" || request?.requiredFindingIds?.includes(f.id),
    ))
      if (
        !findings.some((f) => f.id === finding.id && f.level === "blocking") &&
        !args.resolutions?.some((r) => r.id === finding.id && r.evidence.trim())
      )
        throw new Error(
          `复审必须说明之前的问题 ${finding.id} 如何解决，或保留该问题。`,
        );
  }
  const verdict = findings.some((f) => f.level === "blocking")
    ? "changes_requested"
    : "pass";
  const entry = runtime.store.put("contentReviews", {
    id: `content_review_${hash(ctx.callId)}`,
    taskId: ctx.task.id,
    rootId: ctx.task.rootId,
    botId: ctx.bot.id,
    reviewType: independent ? "independent" : "self_check",
    independent,
    requestId: request?.id || null,
    groupId: configuredGroup?.id || null,
    criteria: request?.criteria || null,
    files,
    findings,
    ...(levelAdjustments.length ? { levelAdjustments } : {}),
    resolutions: args.resolutions || [],
    previousReviewId: prior?.id || null,
    requiredFindingIds: request?.requiredFindingIds || [],
    summary: args.summary,
    verdict,
    createdAt: now(),
  });
  runtime.store.patch("tasks", ctx.task.id, {
    contentReviewId: entry.id,
    deliveryReview: null,
    deliveryFlow: { ...ctx.task.deliveryFlow, queries: 0 },
  });
  if (request)
    runtime.store.patch("contentReviewRequests", request.id, {
      status: verdict,
      reviewId: entry.id,
    });
  runtime.record("content_review", ctx.task.id, {
    name: verdict === "pass" ? "内容审核通过" : "内容需修改",
    reviewId: entry.id,
    files,
    findings,
  });
  return {
    ...entry,
    note: `${independent ? "独立审核" : "自检（不能替代独立审核）"}只适用于列出的文件版本；纯措辞和已达标提醒不阻止通过。${levelAdjustments.length ? "本次有类别与 optional 标记冲突的项目，按既定规则调整为 blocking，原因见 levelAdjustments；不要通过重复送审绕过。" : ""}此结论不授予操作权限，发布前仍需核对网站实际状态。`,
  };
}

export const fileSet = (files) =>
  JSON.stringify(
    files
      .map((f) => [reviewPath(f.path), f.sha256])
      .sort(([a], [b]) => a.localeCompare(b)),
  );
