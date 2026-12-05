import { promises as fs } from "node:fs";
import { parseHTML, DOMParser } from "linkedom";
import { fileResource } from "./file-access.mjs";
import { knownUpload, knownUploadedRecord } from "./upload-receipts.mjs";
import { uploadedImageAction } from "./browser-image-selection.mjs";
import { imageMime } from "./uploads.mjs";
import { comparePublicationImage } from "./publication-image.mjs";
import { publicationDifferences } from "./publication-findings.mjs";
import { sameDirectory } from "./workspace.mjs";
import { assertReviewedManuscript } from "./content-reviews.mjs";
import { privateArticleTask } from "./work-instructions.mjs";
import { publicContentSelection } from "./publication-selectors.mjs";
import { jsonPointer as structuredPointer } from "./structured-text.mjs";
import {
  mergeReviewedFields,
  loadReviewedFields,
  assertUnambiguousReviewedFields,
  assertReviewedEditor,
  reviewedNavigationMismatch,
} from "./reviewed-publication.mjs";
import {
  publicationCandidates,
  publicAddress,
  slugCandidates,
} from "./publication-address.mjs";

const string = (description) => ({ type: "string", description, minLength: 1 });
const object = (properties, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
export function jsonPointer(value, pointer) {
  try {
    return structuredPointer(value, pointer);
  } catch (error) {
    if (error.alternatives?.length)
      error.message += `；实际可用字段：${error.alternatives.join("、")}。整批尚未填写，请只映射实际存在且网站必需的字段。`;
    throw error;
  }
}
const strings = (value) =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(strings)
      : value && typeof value === "object"
        ? Object.values(value).flatMap(strings)
        : [];
const normalize = (text) =>
  String(text)
    .normalize("NFKC")
    .replace(/^\s*(?:#{1,6}\s+|>\s?)/gm, "")
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, "")
    .trim();

// textContent concatenates adjacent HTML paragraphs. Preserve their line breaks
// so a literal Markdown quote at the start of a paragraph normalizes in the
// same way as the signed source. Inline elements remain contiguous.
export function publicationBodyText(element) {
  const copy = element.cloneNode(true);
  for (const node of copy.querySelectorAll(
    "p,div,section,article,header,footer,nav,blockquote,li,h1,h2,h3,h4,h5,h6,br",
  )) {
    node.before("\n");
    node.after("\n");
  }
  return normalize(copy.textContent);
}

function verifyLinks(document, draft, pointers, base) {
  const anchors = [...document.querySelectorAll("a[href]")].map((a) => {
    let url;
    try {
      url = new URL(a.getAttribute("href"), base).href;
    } catch {}
    return { url, label: normalize(a.textContent) };
  });
  const results = [];
  for (const pointer of pointers || []) {
    const entries = jsonPointer(draft, pointer);
    if (!Array.isArray(entries) || !entries.length)
      throw new Error(
        `链接字段 ${pointer} 必须是非空的“标题 | URL”字符串数组。`,
      );
    for (const entry of entries) {
      const match =
        typeof entry === "string" &&
        entry.match(/^(.+?)\s*\|\s*(https?:\/\/\S+)\s*$/u);
      const objectTitle =
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? entry.title || entry.citation || entry.label
          : null;
      const source = match
        ? { title: match[1], url: match[2] }
        : typeof objectTitle === "string" &&
            typeof entry.url === "string" &&
            /^https?:\/\/\S+$/u.test(entry.url)
          ? { title: objectTitle, url: entry.url }
          : null;
      if (!source)
        throw new Error(`链接字段 ${pointer} 包含无效的“标题 | URL”。`);
      const url = new URL(source.url).href,
        label = normalize(source.title);
      if (!label) throw new Error(`链接字段 ${pointer} 缺少标题。`);
      results.push({
        pointer,
        url,
        title: source.title.trim(),
        matched: anchors.some((a) => a.url === url && a.label.includes(label)),
      });
    }
  }
  return results;
}

export function installPublicationTools({
  runtime,
  add,
  tools,
  workspacePath,
  hash,
  fileAuth,
  getPage,
  checkUrl,
  webFetch,
  authorizeEffect,
  flushUploads,
}) {
  const readFile = async (args, ctx, json = true) => {
    fileAuth({}, ctx);
    const file = await workspacePath(runtime.workspace, args.path);
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > (json ? 1_000_000 : 24_000_000))
      throw new Error("核验文件过大或不是普通文件。");
    const bytes = await fs.readFile(file);
    runtime.validateDeliveryBytes(ctx.task, args.path, file, bytes);
    if (hash(bytes) !== args.sha256)
      throw new Error(`文件版本已变化：${args.path}`);
    let artifact;
    for (const candidate of runtime.taskDeliveries(ctx.task.id).artifacts) {
      if (
        candidate.external ||
        candidate.sha256 !== args.sha256 ||
        !sameDirectory(
          candidate.workspace || runtime.workspace,
          runtime.workspace,
        ) ||
        (runtime.store.get("tasks", candidate.taskId)?.rootId !==
          ctx.task.rootId &&
          !runtime
            .handoffInputs(ctx.task)
            .some(
              (input) =>
                input.id === candidate.id && input.sha256 === candidate.sha256,
            ))
      )
        continue;
      // Compare actual contained files, not slash spelling: Windows artifact
      // paths use backslashes while models commonly pass forward slashes.
      try {
        if (
          sameDirectory(
            await workspacePath(runtime.workspace, candidate.path),
            file,
          )
        ) {
          artifact = candidate;
          break;
        }
      } catch {
        /* Unavailable artifacts cannot authorize this file. */
      }
    }
    if (!artifact) throw new Error("只能使用本任务链已交接的实际成果文件。");
    ctx.checkpoint?.(true);
    return {
      file,
      bytes,
      ...(json
        ? {
            document: JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")),
          }
        : {}),
    };
  };
  const fillArgs = async (args, ctx) => {
    const { document, file } = await readFile(args, ctx);
    const reviewId = await assertReviewedManuscript(
      runtime.store,
      ctx.task.rootId || ctx.task.id,
      args.path,
      args.sha256,
      file,
      (name) => workspacePath(runtime.workspace, name),
      document?.slug,
      new URL(getPage(args.pageId, ctx).url()).origin,
    );
    const verification = args.verifyOnly
      ? {
          checks: new Map(),
          checked: new Map(),
          panelChecks: new Set(),
          panelStates: new Map(),
        }
      : undefined;
    if (args.verifyOnly && !reviewId)
      throw Object.assign(
        new Error("只核对绑定也必须使用本任务已通过独立审核的精确文件。"),
        { noEffect: true },
      );
    let activeBefore = [];
    const prepared = {
      verification,
      reviewedSlug:
        reviewId &&
        typeof document?.slug === "string" &&
        /^[\p{L}\p{N}][\p{L}\p{N}._~-]{0,199}$/u.test(document.slug)
          ? document.slug
          : null,
      action: {
        pageId: args.pageId,
        actions: args.fields.flatMap((f) => {
          // An unambiguous SELECT selector cannot become a fillable text field
          // after a language tab changes. Reject a bad batch before its first edit.
          if (
            /^select(?:[#.][\w-]+|\[[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'|[\w-]+)\])*$/i.test(
              f.target.trim(),
            )
          )
            throw Object.assign(
              new Error(
                `字段 ${f.pointer} 对应下拉菜单 ${f.target}，整批尚未填写。移除此映射；封面单独用 browser_select_uploaded_image 及本篇配图哈希，其他选项用 select。`,
              ),
              { noEffect: true },
            );
          const selected = jsonPointer(document, f.pointer);
          const value =
            Array.isArray(selected) &&
            selected.every((v) => typeof v === "string")
              ? selected.join("\n")
              : selected;
          if (typeof value !== "string" || value.length > 100000)
            throw new Error(`字段 ${f.pointer} 必须是 10 万字符以内的文本。`);
          if (
            f.format === "markdown_sections" &&
            !/^##[\t ]+\S/.test(value.trimStart())
          )
            throw new Error(
              `字段 ${f.pointer} 未以 ## 分节标题开头，不能按声明的分节格式填写。开头的正文可能被网站当成标题。请交原作者修正文件结构并交接新版本；本次未填写或改动网页，也未截断正文。`,
            );
          if (f.before) activeBefore = f.before;
          const input = {
            kind: args.verifyOnly ? "verify_reviewed" : "fill",
            target: f.target,
            value: args.verifyOnly ? "" : value,
          };
          if (verification)
            verification.checks.set(input, {
              ...f,
              path: args.path,
              sha256: args.sha256,
              value,
              before: activeBefore,
              storedBefore: f.replaceBefore || activeBefore,
            });
          return [
            ...(f.before || []).map((target) => ({
              kind: "click",
              target,
              value: "",
            })),
            input,
          ];
        }),
      },
    };
    if (reviewId && document?.slug) {
      const editorUrl = getPage(args.pageId, ctx).url();
      const origin = new URL(editorUrl).origin;
      const binding = runtime.store.taskSummary(ctx.task.rootId || ctx.task.id)
        ?.reviewedPublicationDrafts?.[JSON.stringify([origin, document.slug])];
      assertReviewedEditor(binding, args, editorUrl);
      if (args.bindingScope !== "auxiliary")
        assertUnambiguousReviewedFields(binding, args);
    }
    return prepared;
  };
  add(
    "browser_fill_from_file",
    "将本任务已审核 JSON 直接填入表单，避免重输正文。共享编辑框的每种语言（包括默认已打开的语言）首字段都需 before 记录实际页签。verifyOnly=true 只核对现有字段并修复绑定，不重填正文；旧页签失效时按 fieldMismatch.relatedFields 分文件批量核对，replaceBefore 保留原值，before 使用当前实际定位。独立媒体等辅助编辑页须用 bindingScope=auxiliary，不改变文章绑定。最多40字段；before 最多2个已观察的点击，可切换页签/展开控件，仍受正常权限约束，不能放保存或发布按钮。JSON Pointer 支持文本或字符串数组；文件 sha256 必须匹配。partial 只继续未完成字段；导航会停止余下动作。",
    object(
      {
        pageId: string("当前标签页"),
        path: string("本任务 JSON 文件相对路径"),
        sha256: string("已审核文件 SHA256"),
        verifyOnly: {
          type: "boolean",
          description:
            "仅核对网页与审核稿相同后更新定位绑定；不改写字段。before 点击仍按正常权限执行。",
        },
        bindingScope: {
          type: "string",
          enum: ["article", "auxiliary"],
          description:
            "默认 article；独立媒体、作者资料等辅助表单选 auxiliary，不改变文章编辑地址或发布绑定。",
        },
        fields: {
          type: "array",
          minItems: 1,
          maxItems: 40,
          items: object(
            {
              target: string("实际可见输入控件 CSS 或 role=角色:名称"),
              pointer: string("JSON Pointer，如 /sections/0/body"),
              format: {
                type: "string",
                enum: ["markdown_sections"],
                description:
                  "仅当实际编辑器说明要求 ## 分节时设置；填写前检查正文以 ## 标题开始，防止首段被网站误作标题。普通文本或通用 Markdown 编辑器不要设置。",
              },
              before: {
                type: "array",
                maxItems: 2,
                items: string(
                  "填此字段前点击的实际选择器，如语言标签、SEO 展开控件；不要重复切换或用保存/发布按钮",
                ),
              },
              replaceBefore: {
                type: "array",
                maxItems: 2,
                items: string("该控件旧绑定的原 before 选择器"),
                description:
                  "仅修复 fieldMismatch 指出的错误页签/折叠区绑定时，原样填其 replaceBefore；成功填写后精确替换同文件、同目标和指针的这一旧绑定。其他位置的绑定保留。",
              },
            },
            ["target", "pointer"],
          ),
        },
      },
      ["pageId", "path", "sha256", "fields"],
    ),
    async (args, ctx) => {
      const { action, reviewedSlug, verification } = await fillArgs(args, ctx);
      const editorUrl = getPage(args.pageId, ctx).url();
      const origin = new URL(editorUrl).origin;
      const outcome = await tools
        .get("browser_action")
        .run(
          action,
          verification ? { ...ctx, reviewedVerification: verification } : ctx,
        );
      let consumed = 0,
        before = [];
      const filledFields = [];
      let publicationBindingChanged = false;
      for (const field of args.fields) {
        consumed += (field.before?.length || 0) + 1;
        if (consumed > (outcome.completedActions || 0)) break;
        if (field.before) before = field.before;
        filledFields.push({ ...field, before });
      }
      if (
        reviewedSlug &&
        filledFields.length &&
        args.bindingScope !== "auxiliary"
      ) {
        const owner = ctx.task.rootId || ctx.task.id;
        const bindings =
          runtime.store.taskSummary(owner)?.reviewedPublicationDrafts || {};
        const key = JSON.stringify([origin, reviewedSlug]);
        // Do not relocate a draft on a partially verified batch.
        const canMerge =
          !bindings[key]?.editorUrl ||
          bindings[key].editorUrl === editorUrl ||
          filledFields.length === args.fields.length;
        if (canMerge) {
          runtime.store.patch("tasks", owner, {
            reviewedPublicationDrafts: {
              ...bindings,
              [key]: mergeReviewedFields(bindings[key], {
                ...args,
                fields: filledFields,
                editorUrl,
              }),
            },
          });
          publicationBindingChanged = true;
        }
      }
      return {
        sourceFile: { path: args.path, sha256: args.sha256 },
        ...(args.verifyOnly
          ? {
              verifiedFields: filledFields.map(({ target, pointer }) => ({
                target,
                pointer,
              })),
              fieldsWritten: 0,
            }
          : {
              filledFields: filledFields.map(({ target, pointer }) => ({
                target,
                pointer,
              })),
            }),
        bindingScope: args.bindingScope || "article",
        publicationBindingChanged,
        remainingFields: args.fields
          .slice(filledFields.length)
          .map(({ target, pointer }) => ({ target, pointer })),
        ...outcome,
        ...(args.verifyOnly
          ? {
              note: "verifiedFields 已与审核稿逐字核对，文字写入次数为 0；before 点击仍是实际页面操作。publicationBindingChanged 表示是否已更新定位记录，不代表保存或发布。remainingFields 尚未核对；换地址的批次未全部通过时保留原编辑地址，修正定位后整批重新核对即可，无需重写或重复送审。",
            }
          : {}),
      };
    },
    {
      effect: true,
      authorizationHandled: true,
      authorize: async (args, ctx) => {
        await checkUrl(getPage(args.pageId, ctx).url(), ctx);
        const prepared = await fillArgs(args, ctx);
        const actions = prepared.action.actions.filter(
          (a) => a.kind !== "verify_reviewed",
        );
        if (!actions.length) {
          // Pure comparison has the same authorization policy as browser_read.
          // A before click still goes through normal action authorization below.
          // In particular, ask_all remains in force for this read operation.
          const prior = runtime.store.get(
            "approvals",
            `approval:${ctx.callId}`,
          );
          if (prior?.status === "rejected")
            throw Object.assign(new Error("用户拒绝了此次操作。"), {
              noEffect: true,
            });
          await tools
            .get("browser_read")
            .authorize({ pageId: args.pageId }, ctx);
          if (
            prior?.status === "pending" &&
            prior.name === "browser_action" &&
            prior.taskId === ctx.task.id &&
            prior.args?.pageId === args.pageId &&
            Array.isArray(prior.args.actions) &&
            !prior.args.actions.length
          ) {
            runtime.store.patch("approvals", prior.id, {
              status: "superseded",
              resolvedAt: new Date().toISOString(),
              resolution:
                "仅核对现有稿件，未包含点击或写入；按只读权限重新检查，没有批准任何操作。",
            });
          }
          return;
        }
        await authorizeEffect(
          "browser_action",
          {
            ...prepared.action,
            actions,
          },
          ctx,
        );
      },
      recover: async (args, ctx) =>
        tools
          .get("browser_action")
          .recover((await fillArgs(args, ctx)).action, ctx),
      resource: async (args, ctx) => [
        `site:${new URL(getPage(args.pageId, ctx).url()).origin}`,
        fileResource(await workspacePath(runtime.workspace, args.path)),
      ],
    },
  );
  const priorSubmission = (args, ctx) => {
    const origin = new URL(getPage(args.pageId, ctx).url()).origin;
    return Object.values(
      runtime.store.taskSummary(ctx.task.rootId || ctx.task.id)
        ?.publicationSubmissions || {},
    ).find(
      (r) =>
        r.origin === origin && r.slug === args.slug && r.state !== "rejected",
    );
  };
  const publishArgs = async (args, ctx) => {
    fileAuth({}, ctx);
    const origin = new URL(getPage(args.pageId, ctx).url()).origin;
    const binding = runtime.store.taskSummary(ctx.task.rootId || ctx.task.id)
      ?.reviewedPublicationDrafts?.[JSON.stringify([origin, args.slug])];
    if (!binding?.fields?.length)
      throw new Error(
        "没有该文章的审核填表记录，请先用 browser_fill_from_file 填入已审核稿。不要重新送审同版本。",
      );
    const loaded = await loadReviewedFields({
      runtime,
      task: ctx.task,
      binding,
      origin,
      slug: args.slug,
      workspacePath,
      hash,
    });
    const actions = [],
      checks = new Map(),
      navigationChecks = new Map(),
      panelChecks = new Map();
    let active = null;
    for (const field of loaded.fields) {
      const sequence = JSON.stringify(field.before);
      if (active !== sequence) {
        for (const target of field.before) {
          const navigation = { kind: "click", target, value: "" };
          actions.push(navigation);
          navigationChecks.set(navigation, field);
        }
        active = sequence;
      }
      const action = {
        kind: "verify_reviewed",
        target: field.target,
        value: "",
      };
      actions.push(action);
      checks.set(action, field);
      panelChecks.set(sequence, action);
    }
    const publish = { kind: "click", target: args.target, value: "" };
    actions.push(publish);
    return {
      action: { pageId: args.pageId, actions },
      verification: {
        checks,
        navigationChecks,
        checked: new Map(),
        panelChecks: new Set(panelChecks.values()),
        panelStates: new Map(),
        publish,
        slug: args.slug,
        origin,
      },
    };
  };
  add(
    "browser_publish_reviewed",
    "按已审核填表记录逐页签核对所有文件的真实字段，随后只点击一次发布。适合多语言页签切换后旧字段被卸载的编辑器；无需重新读稿或重输正文。每个语言的首个字段在 browser_fill_from_file.before 中记录实际页签选择器。target 必须是当前已观察的发布按钮，slug 必须是同一稿件。核验不符立即返回差异且不发布；已发布或提交结果不明时不得重复提交，改用 web_verify_publication。",
    object({
      pageId: string("当前标签页"),
      slug: string("已审核文章 slug"),
      target: string("当前页面真实发布按钮选择器"),
    }),
    async (args, ctx) => {
      const prior = priorSubmission(args, ctx);
      if (prior)
        return {
          pageId: args.pageId,
          status: "not_executed",
          completedActions: 0,
          writeObservation: {
            state: "already_submitted",
            previousState: prior.state,
          },
          note: "同一文章已有提交记录，本次未点击、未再次提交。请使用 web_verify_publication 核对公开页面；已有提交不等于已成功发布。",
        };
      const prepared = await publishArgs(args, ctx);
      const result = await tools.get("browser_action").run(prepared.action, {
        ...ctx,
        reviewedVerification: prepared.verification,
      });
      const failedAction =
        prepared.action.actions[result.completedActions || 0];
      const field =
        result.error &&
        prepared.verification.navigationChecks.get(failedAction);
      if (!field) return result;
      return {
        ...result,
        fieldMismatch: reviewedNavigationMismatch(
          field,
          failedAction.target,
          [...prepared.verification.checks.values()].filter(
            (f) => JSON.stringify(f.before) === JSON.stringify(field.before),
          ),
        ),
        note: "未执行失效的页签点击，也未发布。按当前观察的定位，将 relatedFields 按 path 和 sha256 分组，用 browser_fill_from_file(verifyOnly=true) 批量核对并修复 before/replaceBefore。已填正文无需回读、重填或重新送审；只有核对确实不同的字段才需要填写。",
      };
    },
    {
      effect: true,
      authorizationHandled: true,
      recover: (_args, ctx) => {
        const progress = runtime.store.call(ctx.callId)?.browserProgress;
        if (!progress || !["preflight", "settled"].includes(progress.phase))
          return;
        const submission = Object.values(
          runtime.store.taskSummary(ctx.task.rootId || ctx.task.id)
            ?.publicationSubmissions || {},
        ).find((r) => r.callId === ctx.callId && r.state !== "rejected");
        return {
          status: submission ? "not_executed" : "partial",
          recovered: true,
          completedActions: progress.completedActions || 0,
          observationUnavailable: true,
          ...(progress.writeObservation
            ? { writeObservation: progress.writeObservation }
            : {}),
          note: submission
            ? "已保留原发布回执，没有重放点击。先核对原文章的公开页面，不要重新提交。"
            : "服务中断前已完成的页签核验已保留；尚无发布回执。本次没有重放动作，需重新打开编辑器核验当前字段后继续。",
        };
      },
      authorize: async (args, ctx) => {
        await checkUrl(getPage(args.pageId, ctx).url(), ctx);
        if (priorSubmission(args, ctx)) return;
        const prepared = await publishArgs(args, ctx);
        // Verification reads have no external effect and contain no manuscript
        // text. Approval still covers every actual click, including publication.
        await authorizeEffect(
          "browser_action",
          {
            ...prepared.action,
            actions: prepared.action.actions.filter(
              (a) => a.kind !== "verify_reviewed",
            ),
          },
          ctx,
        );
      },
      resource: async (args, ctx) => {
        if (priorSubmission(args, ctx))
          return [`site:${new URL(getPage(args.pageId, ctx).url()).origin}`];
        const prepared = await publishArgs(args, ctx);
        return [
          `site:${new URL(getPage(args.pageId, ctx).url()).origin}`,
          ...(await Promise.all(
            [
              ...new Set(
                [...prepared.verification.checks.values()].map((f) => f.path),
              ),
            ].map(async (p) =>
              fileResource(await workspacePath(runtime.workspace, p)),
            ),
          )),
        ];
      },
    },
  );
  const selectUpload = async (args, ctx) => {
    try {
      const page = getPage(args.pageId, ctx);
      await checkUrl(page.url(), ctx);
      await flushUploads(page);
      const receipt = knownUpload(
        runtime.store,
        ctx.task,
        new URL(page.url()).origin,
        args.sha256,
      );
      if (!receipt?.url)
        throw new Error(
          receipt
            ? "图片已上传成功，但编辑页尚未提供对应选项，请刷新编辑页；不要重复上传或选择旧图片。"
            : "本任务链没有这张图片的上传成功回执。若图片已在网站中，应核对用户指定的准确 URL 与实际页面选项再选择，不要因此重复上传；只有确需新增的本任务图片才先上传。",
        );
      return {
        pageId: args.pageId,
        actions: [
          await uploadedImageAction(
            page,
            args.target,
            receipt.url,
            knownUploadedRecord(runtime.store, ctx.task, receipt),
          ),
        ],
      };
    } catch (error) {
      // Resolving a media option performs no click. A changed/closed picker
      // between authorization and execution must not become an uncertain write.
      error.noEffect = true;
      throw error;
    }
  };
  add(
    "browser_select_uploaded_image",
    "按本任务上传回执 SHA256 选择准确图片。支持 select、唯一图片卡片和勾选行；无缩略图时，使用上传或同任务成功只读 HTTP 回执中准确图片 URL 对应的记录 ID 与显示文字共同核对，支持文字表格和 ID 下拉选项。target 使用当前观察的选择控件 selector。按正常权限执行，不按名称猜图，不新建媒体记录、不重复上传；无法核对时明确返回缺失证据，不能循环重试。选择完成不等于网站已保存。",
    object({
      pageId: string("当前页面"),
      target: string("实际 select，或媒体库里单张图片/卡片/勾选项的 CSS"),
      sha256: string("本次配图 SHA256"),
    }),
    async (args, ctx) => ({
      imageSha256: args.sha256,
      ...(await tools
        .get("browser_action")
        .run(await selectUpload(args, ctx), ctx)),
    }),
    {
      effect: true,
      authorizationHandled: true,
      authorize: async (args, ctx) =>
        authorizeEffect("browser_action", await selectUpload(args, ctx), ctx),
      recover: async (args, ctx) =>
        tools.get("browser_action").recover(await selectUpload(args, ctx), ctx),
      resource: (args, ctx) =>
        `site:${new URL(getPage(args.pageId, ctx).url()).origin}`,
    },
  );
  add(
    "web_verify_publication",
    "一次只读核验多个公开页面与审核 JSON 稿件、封面和 sitemap，只返回差异及哈希。contentSelector、imageSelector 及各类 Pointer 均写在 pages 的每个对象内；顶层只放 pages、image、sitemapUrl、finishTask。使用实际正文和封面 CSS（如 main 与 .article-figure img）。来源数组“标题 | URL”用 pages[].linkPointers（如 /sources）核对实际链接标题和 href，不放入 contentPointers 当作可见正文。数据直接来自当前 HTTP 页面，外部搜索/抓取缓存不能推翻本次核验。本次生成图传 image.path+sha256；保留网站已有封面传用户/任务明确的 image.url，可附已有 sha256。无需本地副本或终端下载。URL 模式校验准确地址和当前字节，未提供旧哈希不声称历史字节未变；不写文件、不重发上传或发布。",
    object(
      {
        pages: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          items: object(
            {
              url: string(
                "已知的实际公开网址。发布回执无网址时省略，提供 sitemapUrl 即可按审定稿 slug 和标题查找。",
              ),
              language: string(
                "本页语言，如 en、zh-cn 或 ja（可由 /en/title 等路径识别）",
              ),
              slugPointer: string(
                "公开文章标识在审定稿中的 JSON Pointer，默认 /slug",
              ),
              path: string("JSON 稿件路径"),
              sha256: string("稿件哈希"),
              contentSelector: string("正文容器 CSS"),
              titlePointer: string("标题 JSON Pointer"),
              contentPointers: {
                type: "array",
                minItems: 1,
                maxItems: 30,
                items: string(
                  "按顺序核验的正文，如 /intro、/sections。标题由 titlePointer 在页面 h1 中单独核对，不重复要求位于正文容器内。来源说明 note/sourceNote 独立定位。",
                ),
              },
              metadataPointers: {
                type: "array",
                maxItems: 20,
                uniqueItems: true,
                items: string(
                  "可独立排版的摘要、来源说明等字段；每项内容须完整出现在正文容器内。",
                ),
              },
              linkPointers: {
                type: "array",
                minItems: 1,
                maxItems: 10,
                items: string(
                  "可选：来源链接数组的 JSON Pointer，如 /sources；每项为“标题 | URL”，校验正文容器内实际 a 链接标题和准确 href，不按可见 URL 文本匹配。",
                ),
              },
              imageSelector: string(
                "本篇封面 img 的准确 CSS，不能选中推荐卡片",
              ),
              altPointer: string(
                "可选：封面替代文字的 JSON Pointer，如 /alt/en；提供后核对公开图片 alt",
              ),
            },
            [
              "path",
              "sha256",
              "contentSelector",
              "titlePointer",
              "contentPointers",
              "imageSelector",
            ],
          ),
        },
        image: object(
          {
            path: string("本任务配图路径；与 url 二选一"),
            url: string(
              "保留已有封面时，填写任务明确的准确图片 URL；与 path 二选一",
            ),
            sha256: string(
              "已有配图哈希；path 模式必填，url 模式可选，不能编造",
            ),
          },
          [],
        ),
        sitemapUrl: string("站点地图 URL，可选"),
        finishTask: {
          type: "boolean",
          description:
            "核验公开页并交付链接就是本任务最后要求时填 true；全部通过且匹配本次正式发布后，自动把公开链接交付用户。仍有明确的其他交付事项时填 false。",
        },
      },
      ["pages", "image"],
    ),
    async (args, ctx) => {
      if (Boolean(args.image.path) === Boolean(args.image.url))
        throw new Error(
          "封面须选择本任务 path+sha256 或保留已有图片 url，不能同时提供或都省略。",
        );
      if (args.image.path && !args.image.sha256)
        throw new Error("本地配图核验必须提供已交接的 sha256。");
      const fetched = new Map();
      const fetchOnce = (url, binary = false, sitemap = false) => {
        const key = `${binary}:${sitemap}:${url}`;
        if (!fetched.has(key))
          fetched.set(
            key,
            webFetch(url, ctx, {}, null, {
              binary,
              maxBytes: binary ? 24_000_000 : sitemap ? 8_000_000 : 2_000_000,
            }),
          );
        return fetched.get(key);
      };
      const referenceUrl = args.image.url ? new URL(args.image.url).href : null;
      const image = referenceUrl
        ? await fetchOnce(referenceUrl, true)
        : await readFile(args.image, ctx, false);
      if ((referenceUrl && image.status !== 200) || !imageMime(image.bytes))
        throw new Error("待核验封面不可访问或不是真实图片，不能视为核验通过。");
      const expectedImageHash = hash(image.bytes);
      if (args.image.sha256 && args.image.sha256 !== expectedImageHash)
        throw new Error(
          "指定封面与已有 sha256 不一致，不能用当前内容代替已批准的旧版本。",
        );
      const submissions = Object.values(
        runtime.store.get("tasks", ctx.task.rootId || ctx.task.id)
          ?.publicationSubmissions || {},
      );
      const receiptUrls = submissions.flatMap((s) => s.publicUrls || []);
      const verifiedUrls = submissions.flatMap(
        (s) => s.verifiedPublicUrls || [],
      );
      const readSitemap = async (url, followIndex = true) => {
        try {
          const response = await fetchOnce(url, false, true);
          let locations = [];
          if (
            response.status === 200 &&
            new URL(response.url).origin === new URL(url).origin
          ) {
            const xml = new DOMParser().parseFromString(
              response.text,
              "text/xml",
            );
            const links = (selector) => [
              ...new Set(
                [...xml.querySelectorAll(selector)]
                  .map((n) => publicAddress(n.textContent.trim(), response.url))
                  .filter(Boolean),
              ),
            ];
            locations = links("urlset > url > loc");
            if (followIndex && !locations.length) {
              const children = links("sitemapindex > sitemap > loc");
              // Bound the fan-out. A partial index cannot establish absence.
              for (const child of children.slice(0, 6)) {
                if (child !== response.url)
                  locations.push(
                    ...(await readSitemap(child, false)).locations,
                  );
              }
              locations = [...new Set(locations)];
            }
          }
          return { status: response.status, locations };
        } catch (error) {
          ctx.checkpoint?.(true);
          return { status: null, locations: [], error: error.message };
        }
      };
      const suppliedMap = args.sitemapUrl
        ? await readSitemap(args.sitemapUrl)
        : null;
      const locations = suppliedMap?.locations || [];
      const sitemap = suppliedMap && {
        status: suppliedMap.status,
        total: locations.length,
        ...(suppliedMap.error ? { error: suppliedMap.error } : {}),
      };
      const discovered = new Map();
      const results = [];
      const imageChecks = new Map();
      const drafts = new Map();
      const verifiedSlugs = new Map();
      // Final manuscript checks do not depend on automatic task completion.
      // A user correction must not let the model omit approved body/source/alt
      // fields simply because it has disabled the automatic delivery shortcut.
      const finalArticle = privateArticleTask(ctx.task);
      for (const requested of args.pages) {
        let item = requested;
        let verifiedUrl = item.url,
          addressSource = "requested",
          httpStatus;
        try {
          const key = JSON.stringify([item.path, item.sha256]);
          if (!drafts.has(key)) drafts.set(key, readFile(item, ctx));
          const { document: draft } = await drafts.get(key);
          // For an expressly final check of a localized manuscript, verify the
          // whole body and the signed source/alt fields even if the model only
          // supplied an excerpt. Additions only strengthen the requested check.
          const localized = finalArticle
            ? Object.keys(draft).flatMap((key) => {
                if (
                  key === "title" &&
                  draft.title &&
                  typeof draft.title === "object"
                ) {
                  return Object.keys(draft.title)
                    .filter(
                      (language) =>
                        /^[a-z]{2}(?:-[a-z0-9]{2,8})?$/i.test(language) &&
                        typeof draft.title[language] === "string" &&
                        draft.body?.[language] !== undefined,
                    )
                    .map((language) => ({
                      language,
                      fieldFirst: true,
                      fields: {
                        title: draft.title[language],
                        body: draft.body[language],
                      },
                      prefix: "/title/" + language,
                    }));
                }
                const flat = key.endsWith(":title");
                const language = flat ? key.slice(0, -6) : key;
                if (!/^[a-z]{2}(?:-[a-z0-9]{2,8})?$/i.test(language)) return [];
                const fields = flat
                  ? {
                      title: draft[key],
                      body: draft[language + ":body"],
                      alt: draft[language + ":alt"],
                      sources: draft[language + ":sources"],
                    }
                  : draft[key];
                if (
                  typeof fields?.title !== "string" ||
                  fields.body === undefined
                )
                  return [];
                return [
                  {
                    language,
                    fields,
                    prefix: "/" + language + (flat ? ":" : "/"),
                  },
                ];
              })
            : [];
          // A language may be delivered as its own signed file, not only as
          // a language-keyed object. Its entire body is still verified.
          if (
            finalArticle &&
            !localized.length &&
            item.titlePointer === "/title" &&
            /^[a-z]{2}(?:-[a-z0-9]{2,8})?$/i.test(item.language || "") &&
            typeof draft.title === "string" &&
            draft.body !== undefined
          )
            localized.push({
              language: item.language,
              fields: draft,
              prefix: "/",
            });
          const editions = [
            ...new Set(localized.map((entry) => entry.language)),
          ];
          const local = localized.find(
            (entry) =>
              item.titlePointer ===
              (entry.fieldFirst ? entry.prefix : entry.prefix + "title"),
          );
          const edition = local?.language;
          if (edition) {
            const { prefix, fields } = local;
            const body = local.fieldFirst
              ? "/body/" + edition
              : prefix + "body";
            const contentPointers = item.contentPointers.map((pointer) => {
              if (!pointer.startsWith(body + "/")) return pointer;
              // Verify that the requested excerpt exists. Checking the whole
              // field at this position also covers it, including its order.
              jsonPointer(draft, pointer);
              return body;
            });
            const signedAlt =
              typeof fields.alt === "string"
                ? prefix + "alt"
                : typeof draft.alt?.[edition] === "string"
                  ? "/alt/" + edition
                  : typeof draft["alt:" + edition] === "string"
                    ? "/alt:" + edition
                    : typeof draft.image?.alt?.[edition] === "string"
                      ? "/image/alt/" + edition
                      : undefined;
            if (signedAlt && item.altPointer && item.altPointer !== signedAlt) {
              const selected = jsonPointer(draft, item.altPointer);
              if (
                typeof selected !== "string" ||
                normalize(selected) !== normalize(jsonPointer(draft, signedAlt))
              )
                throw Error(
                  "指定的封面说明与本语种审核稿不一致，请按 " +
                    signedAlt +
                    " 核验。",
                );
            }
            const source = Array.isArray(fields.sources)
              ? prefix + "sources"
              : Array.isArray(draft.sources?.[edition])
                ? "/sources/" + edition
                : Array.isArray(draft.sources)
                  ? "/sources"
                  : null;
            item = {
              ...item,
              contentPointers: [...new Set([...contentPointers, body])],
              linkPointers: [
                ...new Set([
                  ...(item.linkPointers || []),
                  ...(source ? [source] : []),
                ]),
              ],
              altPointer: signedAlt || item.altPointer,
            };
          }
          const base = item.url || args.sitemapUrl;
          if (!base)
            throw Error(
              "未知公开网址时请提供本站 sitemapUrl，仅按站点证据查找。",
            );
          const slug = item.slugPointer
            ? jsonPointer(draft, item.slugPointer)
            : draft.slug;
          const inferred = item.titlePointer.split("/")[1] || "";
          const language =
            item.language ||
            edition ||
            (/^[a-z]{2}(?:-[a-z0-9]{2,8})?$/i.test(inferred) ? inferred : "");
          let response = item.url ? await fetchOnce(item.url) : null;
          httpStatus = response?.status;
          if (!response || [404, 410].includes(response.status)) {
            let possible = locations;
            if (!suppliedMap) {
              const mapUrl = new URL("/sitemap.xml", base).href;
              if (!discovered.has(mapUrl))
                discovered.set(mapUrl, await readSitemap(mapUrl));
              possible = discovered.get(mapUrl).locations;
            }
            const addresses = [...receiptUrls, ...verifiedUrls, ...possible];
            const candidates = item.url
              ? publicationCandidates(item.url, addresses)
              : slugCandidates(base, slug, language, addresses);
            let matches = candidates;
            if (candidates.length > 1 && candidates.length <= 6) {
              const title = normalize(jsonPointer(draft, item.titlePointer));
              matches = [];
              for (const candidate of candidates) {
                const page = await fetchOnce(candidate);
                if (
                  page.status !== 200 ||
                  new URL(page.url).origin !== new URL(base).origin
                )
                  continue;
                const h1 = parseHTML(page.text).document.querySelectorAll("h1");
                if (
                  title &&
                  h1.length === 1 &&
                  normalize(h1[0].textContent) === title
                )
                  matches.push(candidate);
              }
            }
            if (matches.length !== 1) {
              results.push({
                url: item.url,
                status: httpStatus ?? null,
                passed: false,
                addressState: "unconfirmed",
                candidates: candidates.slice(0, 6),
                error:
                  "尚未唯一确认公开地址。请按后台文章 ID 或公开链接只读核对，勿再次发布。",
              });
              continue;
            }
            verifiedUrl = matches[0];
            addressSource = receiptUrls.includes(verifiedUrl)
              ? "publish_receipt"
              : verifiedUrls.includes(verifiedUrl)
                ? "previous_verification"
                : "sitemap";
            response = await fetchOnce(verifiedUrl);
            httpStatus = response.status;
          }
          if (response.status !== 200)
            throw new Error(
              `公开页面返回 HTTP ${response.status}，发布状态待核实。`,
            );
          if (new URL(response.url).origin !== new URL(base).origin)
            throw new Error("公开地址跳转到其他站点，请核实实际文章链接。");
          if (response.url !== verifiedUrl) {
            verifiedUrl = response.url;
            addressSource = "redirect";
          }
          const { document } = parseHTML(response.text);
          document
            .querySelectorAll("script,style,template,noscript")
            .forEach((n) => n.remove());
          // Many templates place h1 beside, not inside, the article body.
          // Its exact value is still checked below. Deduplicate only that exact
          // pointer; do not remove matching words from any manuscript body.
          const bodyPointers = [
            ...new Set([
              ...item.contentPointers,
              ...(item.metadataPointers || []),
            ]),
          ].filter((pointer) => pointer !== item.titlePointer);
          const selection = publicContentSelection(
            document,
            item.contentSelector,
            bodyPointers.map((pointer) => ({
              texts: strings(jsonPointer(draft, pointer)).map(normalize),
              independent:
                (item.metadataPointers || []).includes(pointer) ||
                /\/(?:note|sourceNote)$/i.test(pointer),
            })),
            publicationBodyText,
          );
          const content = selection.elements,
            images = document.querySelectorAll(item.imageSelector);
          if (
            content.length !== 1 ||
            images.length !== 1 ||
            images[0].localName !== "img"
          )
            throw Object.assign(
              new Error(
                "正文或封面选择器不唯一/未匹配；请用本次实际 DOM 候选修正参数，不必重新抓取全文。",
              ),
              {
                observation: {
                  contentMatches: content.length,
                  imageMatches: images.length,
                  contentCandidates: selection.candidates || [],
                  ...(selection.candidatesTruncated
                    ? { contentCandidatesTruncated: true }
                    : {}),
                  imageCandidates: [...document.querySelectorAll("img")]
                    .slice(0, 12)
                    .map((img) => {
                      let node = img,
                        selector = "";
                      while (node?.nodeType === 1) {
                        const tag = node.localName;
                        const peers = node.parentElement
                          ? [...node.parentElement.children].filter(
                              (e) => e.localName === tag,
                            )
                          : [node];
                        selector =
                          tag +
                          (peers.length > 1
                            ? `:nth-of-type(${peers.indexOf(node) + 1})`
                            : "") +
                          (selector ? " > " + selector : "");
                        if (document.querySelectorAll(selector).length === 1)
                          break;
                        node = node.parentElement;
                      }
                      return {
                        selector,
                        src: (img.getAttribute("src") || "").slice(0, 2048),
                        srcTruncated:
                          (img.getAttribute("src") || "").length > 2048,
                        alt: (img.getAttribute("alt") || "").slice(0, 400),
                      };
                    }),
                },
              },
            );
          const text = publicationBodyText(content[0]),
            missing = [];
          let cursor = 0,
            count = 0;
          const metadata = new Set(item.metadataPointers || []);
          for (const pointer of bodyPointers) {
            // A template can put its source note ahead of the article body.
            // Keep paragraph order (and repeated occurrences) inside each field.
            const independent =
              metadata.has(pointer) || /\/(?:note|sourceNote)$/i.test(pointer);
            let position = independent ? 0 : cursor;
            for (const value of strings(jsonPointer(draft, pointer))) {
              const expected = normalize(value);
              if (!expected) continue;
              count++;
              const index = text.indexOf(expected, position);
              if (index < 0)
                missing.push({
                  pointer,
                  preview: value.slice(0, 100),
                  foundElsewhereAt: text.indexOf(expected),
                  expectedAfter: position,
                });
              else position = index + expected.length;
            }
            if (!independent) cursor = position;
          }
          const title = document.querySelector("h1")?.textContent || "";
          const links = verifyLinks(
            content[0],
            draft,
            item.linkPointers,
            response.url,
          );
          const titleMatches =
            normalize(title) ===
            normalize(jsonPointer(draft, item.titlePointer));
          const src = images[0].getAttribute("src");
          if (!src) throw new Error("封面没有 src 地址。");
          const imageUrl = new URL(src, response.url).href,
            remote = await fetchOnce(imageUrl, true);
          const digest = hash(remote.bytes);
          const imageKey = JSON.stringify([
            new URL(response.url).origin,
            imageUrl,
          ]);
          if (!imageChecks.has(imageKey))
            imageChecks.set(
              imageKey,
              comparePublicationImage({
                imageUrl,
                pageUrl: response.url,
                remote,
                image,
                expectedHash: expectedImageHash,
                referenceUrl,
                fetchImage: (url) => fetchOnce(url, true),
                hash,
              }),
            );
          const imageCheck = await imageChecks.get(imageKey);
          const imageMatches = imageCheck.matches;
          const alt = images[0].getAttribute("alt") || "";
          const altMatches = item.altPointer
            ? typeof jsonPointer(draft, item.altPointer) === "string" &&
              normalize(alt) === normalize(jsonPointer(draft, item.altPointer))
            : null;
          const canonical = document
            .querySelector('link[rel="canonical"]')
            ?.getAttribute("href");
          const noindex = /(?:^|[,\s])noindex(?:$|[,\s])/i.test(
            document
              .querySelector('meta[name="robots"]')
              ?.getAttribute("content") || "",
          );
          const passed =
            response.status === 200 &&
            titleMatches &&
            count > 0 &&
            !missing.length &&
            links.every((link) => link.matched) &&
            imageMatches &&
            altMatches !== false &&
            canonical &&
            new URL(canonical, response.url).href === verifiedUrl &&
            !noindex;
          results.push({
            url: verifiedUrl,
            ...(verifiedUrl !== item.url
              ? { requestedUrl: item.url, addressSource }
              : {}),
            status: response.status,
            passed: Boolean(passed),
            titleMatches,
            ...(item.contentPointers.includes(item.titlePointer) ||
            metadata.has(item.titlePointer)
              ? { titleCheckedSeparately: true }
              : {}),
            textItems: count,
            ...(selection.recovery
              ? { selectorRecovery: selection.recovery }
              : {}),
            missing,
            ...(item.linkPointers ? { links } : {}),
            canonical,
            noindex,
            sourcePath: item.path,
            sourceSha256: item.sha256,
            titlePointer: item.titlePointer,
            ...(edition &&
            strings(local.fields.body).some((s) => normalize(s).length)
              ? {
                  edition,
                  manuscriptEditions: editions,
                  publicLanguage: document.documentElement
                    ?.getAttribute("lang")
                    ?.toLowerCase(),
                }
              : {}),
            cover: {
              url: imageUrl,
              status: remote.status,
              sha256: digest,
              size: remote.bytes.length,
              matches: imageMatches,
              verification: imageCheck,
              alt,
              altMatches,
              ...(altMatches === false
                ? {
                    altPointer: item.altPointer,
                    expectedAlt: jsonPointer(draft, item.altPointer),
                  }
                : {}),
            },
          });
          if (
            passed &&
            // The exact requested page has already passed title, content,
            // canonical and image checks. Record this observed address even
            // when its locale path differs from the model's language label
            // (for example /zh/ versus zh-Hans). Discovery remains strict.
            slugCandidates(base, slug, "", [verifiedUrl]).length
          )
            verifiedSlugs.set(verifiedUrl, slug);
        } catch (error) {
          ctx.checkpoint?.(true);
          results.push({
            url: verifiedUrl,
            ...(verifiedUrl !== item.url
              ? { requestedUrl: item.url, addressSource }
              : {}),
            ...(httpStatus !== undefined ? { status: httpStatus } : {}),
            passed: false,
            sourcePath: item.path,
            sourceSha256: item.sha256,
            error: error.message,
            ...(error.observation ? { observation: error.observation } : {}),
          });
        }
      }
      if (sitemap)
        sitemap.missing = results
          .map((p) => p.url)
          .filter((u) => !locations.includes(u));
      const result = {
        passed:
          results.every((p) => p.passed) &&
          (!sitemap || (sitemap.status === 200 && !sitemap.missing.length)),
        pages: results,
        sitemap,
        differences: publicationDifferences(results, sitemap),
        imageReference: {
          mode: referenceUrl ? "retained_url" : "task_artifact",
          url: referenceUrl,
          sha256: expectedImageHash,
          historicalHashProvided: Boolean(args.image.sha256),
        },
        note: "只有 passed=true 才表示所列正文、封面、canonical 等核验项通过。只处理 differences 中列出的公开页差异；沿用同一审核版本修正录入，不重读已通过正文、不重复送审或重新发布。只有修改稿件内容才送审新版本。封面说明不一致时检查实际媒体的语言字段与文章绑定；网站无对应字段时记录缺口，不猜字段或把说明换成标题。地址未确认时以发布回执或后台文章 ID 继续只读核对；一次 404 不能作为再次发布的依据。",
      };
      if (result.passed && verifiedSlugs.size) {
        const owner = ctx.task.rootId || ctx.task.id;
        const records = {
          ...runtime.store.get("tasks", owner)?.publicationSubmissions,
        };
        let changed = false;
        for (const [url, slug] of verifiedSlugs) {
          const entries = Object.entries(records).filter(
            ([, r]) =>
              r.origin === new URL(url).origin &&
              r.slug === slug &&
              r.state !== "rejected",
          );
          if (entries.length !== 1) continue;
          const [key, receipt] = entries[0];
          if (
            receipt.verifiedPublicUrls?.includes(url) &&
            receipt.verificationCallId === ctx.callId
          )
            continue;
          records[key] = {
            ...receipt,
            verifiedPublicUrls: [
              ...new Set([...(receipt.verifiedPublicUrls || []), url]),
            ],
            verificationCallId: ctx.callId,
          };
          changed = true;
        }
        if (changed)
          runtime.store.patch("tasks", owner, {
            publicationSubmissions: records,
          });
      }
      runtime.store.patch("tasks", ctx.task.id, {
        publicationVerification: {
          at: new Date().toISOString(),
          callId: ctx.callId,
          ...result,
        },
      });
      return result;
    },
    {
      authorize: async (args, ctx) => {
        fileAuth({}, ctx);
        for (const p of args.pages) {
          if (p.url) await checkUrl(p.url, ctx);
          else if (!args.sitemapUrl)
            throw Error("省略公开网址时需要指定本站 sitemapUrl。");
        }
        if (args.image.url) await checkUrl(args.image.url, ctx);
        if (args.sitemapUrl) await checkUrl(args.sitemapUrl, ctx);
      },
    },
  );
}
