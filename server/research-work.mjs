import { createHash } from "node:crypto";
import { sameDirectory } from "./workspace.mjs";
import { workFileKey } from "./work-contract.mjs";
import { sourceQuoteSpan, sourceRepairExcerpt } from "./research-evidence.mjs";

const hash = (value) =>
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
const text = (max = 2400) => ({ type: "string", minLength: 1, maxLength: max });
const object = (properties, required = Object.keys(properties)) => ({
  type: "object",
  additionalProperties: false,
  properties,
  required,
});
const list = (items, maxItems = 48) => ({ type: "array", items, maxItems });
const evidence = object({
  ref: { type: "string", pattern: "^context:[0-9]+$" },
  quote: text(),
});
export const researchCheckpointSchema = object(
  {
    expectedRevision: {
      type: "string",
      description:
        "首次为空；后续使用上次回执的 revision，增量更新按 id 合并。",
    },
    topic: text(400),
    outline: list(text(500), 20),
    facts: list(
      object(
        {
          id: text(80),
          text: text(1200),
          evidence: list(evidence, 8),
          excluded: { type: "boolean" },
        },
        ["id", "text", "evidence"],
      ),
    ),
    requirements: list(
      object(
        {
          id: text(80),
          text: text(1200),
          sourceRef: text(512),
          quote: text(1200),
          status: { enum: ["open", "met"] },
          factIds: list(text(80), 48),
        },
        ["id", "text", "status"],
      ),
    ),
    coverage: object(
      {
        inventoryIds: list(text(100), 24),
        listingRefs: list(text(100), 24),
        checkedUrls: list(text(2000), 80),
        conclusion: text(1800),
      },
      ["checkedUrls", "conclusion"],
    ),
    gaps: list(
      object(
        {
          id: text(80),
          description: text(1200),
          blocking: { type: "boolean" },
          status: { enum: ["open", "resolved", "excluded"] },
          factId: text(80),
        },
        ["id", "description", "blocking", "status"],
      ),
    ),
    finishTask: {
      type: "boolean",
      description:
        "必需事实已核实且阻塞缺口关闭时设 true；工具保存材料文件并交付，仍需独立终稿审核。",
    },
  },
  ["expectedRevision"],
);

function mergeById(previous = [], updates = []) {
  const seen = new Set();
  for (const item of updates) {
    if (seen.has(item.id)) throw Error("同一批次不能重复 id");
    seen.add(item.id);
  }
  return [...new Map([...previous, ...updates].map((v) => [v.id, v])).values()];
}

function validate(errors, field, run) {
  try {
    return run();
  } catch (error) {
    if (error.validationErrors) errors.push(...error.validationErrors);
    else
      errors.push({
        field,
        message: error.message,
        ...(error.repair ? { repair: error.repair } : {}),
      });
    return undefined;
  }
}

export class ResearchWork {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
  }
  receipt(callId) {
    return (
      this.store.get("researchCheckpoints", hash(callId))?.receipt ||
      this.runtime.deliveries.receipt(callId)
    );
  }
  enabled(task) {
    return (
      task.workContract?.research?.version === 1 &&
      task.workContract.kind === "research"
    );
  }
  async submit(args, ctx) {
    const saved = this.receipt(ctx.callId);
    if (saved) return saved;
    const task = this.store.get("tasks", ctx.task.id),
      record = this.current(task);
    // One finishing protocol, including clients still calling submit_work.
    // Free text never creates facts or claims that a missing checkpoint passed.
    if (!record)
      return {
        completionAllowed: false,
        error:
          "尚无研究检查点；先用 research_checkpoint 保存事实、原文引用和查重范围。",
        nextTool: "research_checkpoint",
        expectedRevision: "",
        availableReferences: this.availableReferences(task),
      };
    return this.checkpoint(
      {
        expectedRevision:
          task.researchState?.operation?.callId === ctx.callId
            ? (task.researchState.operation.expectedRevision ?? record.revision)
            : record.revision,
        finishTask: Boolean(args.finishTask),
      },
      ctx,
    );
  }
  sameChain(a, b) {
    return !!(
      a &&
      b &&
      this.enabled(a) &&
      this.enabled(b) &&
      a.id !== b.id &&
      a.rootId === b.rootId &&
      a.parentId === b.parentId &&
      a.botWorkspaceId === b.botWorkspaceId &&
      a.knowledgeContext?.siteOrigin === b.knowledgeContext?.siteOrigin &&
      sameDirectory(
        a.workspace || this.runtime.workspace,
        b.workspace || this.runtime.workspace,
      )
    );
  }
  lineage(task) {
    const tasks = [task],
      seen = new Set([task.id]);
    while (tasks.at(-1).followsTaskId) {
      const prior = this.store.taskSummary(tasks.at(-1).followsTaskId);
      if (!this.sameChain(task, prior) || seen.has(prior.id)) break;
      seen.add(prior.id);
      tasks.push(prior);
    }
    return tasks;
  }
  continuationRecord(task) {
    if (!this.enabled(task) || !task.followsTaskId) return;
    const priorTask = this.store.taskSummary(task.followsTaskId);
    if (!this.sameChain(task, priorTask) || priorTask.status !== "completed")
      throw Error(
        "研究接力必须来自同一上级、根任务、工作区和网站内的已完成研究。",
      );
    const prior = this.current(priorTask);
    if (!prior) return;
    // Carry observations, not an old completion verdict or file operation.
    // The next checkpoint revalidates all retained sources and requirements.
    const { id, revision, state, coveredThrough, ...payload } = prior;
    const inherited = {
      ...payload,
      taskId: task.id,
      inheritedFrom: { taskId: priorTask.id, revision },
      state: "researching",
      coveredThrough: 0,
    };
    const nextRevision = hash(inherited);
    return { ...inherited, id: nextRevision, revision: nextRevision };
  }
  dependencies(task) {
    const children = this.runtime.publicationPlans
      .children(task)
      .filter((c) => this.enabled(c));
    // Only an actual successor in the same scoped chain replaces a predecessor.
    // A failed successor is still a blocker, not permission to use an old pass.
    const leaves = children.filter(
      (c) =>
        !children.some((n) => n.followsTaskId === c.id && this.sameChain(c, n)),
    );
    const tasks = (leaves.length ? leaves : children).map((child) => {
      const artifact =
        child.researchState?.artifact?.id &&
        this.store.get("artifacts", child.researchState.artifact.id);
      const blockers = this.gaps(child, artifact ? [artifact] : []);
      if (
        artifact &&
        (artifact.taskId !== child.id ||
          artifact.researchBundle?.revision !== child.researchState.revision)
      )
        blockers.push("研究材料不属于当前检查点版本。");
      if (!leaves.length) blockers.push("研究接力链异常，需要核对任务关系。");
      const blocked =
        [
          "paused",
          "failed",
          "cancelled",
          "waiting_user",
          "waiting_approval",
          "needs_attention",
        ].includes(child.status) ||
        (child.status === "completed" && blockers.length > 0);
      return {
        id: child.id,
        status: child.status,
        agentResultCollected: !!child.agentResultCollected,
        state: blocked
          ? "blocked"
          : child.status === "completed"
            ? "ready"
            : "working",
        revision: child.researchState?.revision || "",
        ...(blocked && child.error
          ? { reason: String(child.error).slice(0, 600) }
          : {}),
        ...(artifact
          ? {
              artifact: {
                id: artifact.id,
                path: artifact.path,
                sha256: artifact.sha256,
              },
            }
          : {}),
        blockers,
      };
    });
    return {
      state: tasks.some((c) => c.state === "blocked")
        ? "blocked"
        : tasks.some((c) => c.state === "working")
          ? "working"
          : tasks.length
            ? "ready"
            : "none",
      tasks,
    };
  }
  assertInputs(work, inputs, parent) {
    if (!["writing", "translation"].includes(work?.kind)) return;
    if (work.kind === "writing" && parent) {
      const dependency = this.dependencies(parent);
      if (
        dependency.state !== "none" &&
        (dependency.state !== "ready" ||
          dependency.tasks.some(
            (c) =>
              !inputs.some(
                (a) =>
                  a.id === c.artifact?.id && a.sha256 === c.artifact.sha256,
              ),
          ))
      )
        throw Error(
          "写作尚未派活：已委派的研究尚未交接当前就绪材料（研究要求或证据版本须核对），不能用空材料另派作者重做研究。" +
            JSON.stringify(dependency),
        );
    }
    for (const input of inputs) {
      const artifact = this.store.get("artifacts", input.id);
      if (!artifact?.researchBundle) continue;
      const source = this.store.taskSummary(artifact.taskId);
      if (
        !source ||
        input.sha256 !== artifact.sha256 ||
        source.researchState?.revision !== artifact.researchBundle.revision ||
        this.gaps(source, [artifact]).length
      )
        throw Error(
          "研究要求或证据版本已变化；请交接当前已核对的材料，不能把旧就绪状态传给作者。",
        );
    }
  }
  root(task) {
    const root = this.store.taskSummary(task.rootId);
    if (
      !root ||
      root.botWorkspaceId !== task.botWorkspaceId ||
      root.knowledgeContext?.siteOrigin !== task.knowledgeContext?.siteOrigin
    )
      throw Error("研究约定不属于同一根任务、工作区与网站");
    return root;
  }
  requirementVersion(task) {
    const root = this.root(task);
    return hash([
      root.goal,
      this.userMessages(task),
      root.publicationPlan?.contractRevision ||
        root.publicationPlan?.revision ||
        null,
    ]);
  }
  userMessages(task) {
    const root = this.root(task),
      chain = [root, ...this.lineage(task).reverse()],
      conversations = [...new Set(chain.map((t) => t.conversationId))],
      ids = [...new Set(chain.map((t) => t.id))];
    // Durable user messages are authority. Protocol user-shaped Bot notices and
    // the transient steering queue must not alter the requirement version.
    const statement = this.store.db.prepare(
      `SELECT body FROM messages WHERE conversation=? AND json_extract(body,'$.role')='user' AND json_extract(body,'$.taskId') IN (${ids.map(() => "?").join(",")}) ORDER BY seq`,
    );
    return conversations
      .flatMap((c) => statement.all(c, ...ids).map((r) => JSON.parse(r.body)))
      .map((m) => ({
        ref: `message:${m.id}`,
        text: m.content,
        attachments: m.attachments || [],
      }));
  }
  current(task) {
    const revision = task.researchState?.revision;
    const record = revision && this.store.get("researchSnapshots", revision);
    return record?.taskId === task.id && record.rootId === task.rootId
      ? record
      : null;
  }
  readableOwner(task, taskId) {
    const owner = this.store.taskSummary(taskId);
    return !!(
      owner &&
      owner.rootId === task.rootId &&
      owner.botWorkspaceId === task.botWorkspaceId &&
      owner.knowledgeContext?.siteOrigin ===
        task.knowledgeContext?.siteOrigin &&
      this.runtime.contexts.canRead(owner, task)
    );
  }
  sourceEntry(task, ref) {
    let entry = /^context:\d+$/.test(ref || "")
      ? this.store.contextEntry(Number(ref.slice(8)))
      : null;
    if (entry && !this.readableOwner(task, entry.task_id)) entry = null;
    // A history reference may address the tool envelope rather than its body.
    // Follow only a completed executor receipt, never a page-provided pointer.
    if (
      entry?.message.role === "tool" &&
      entry.message._toolName === "web_read" &&
      entry.message.tool_call_id
    ) {
      const call = this.store.call(
        `${entry.task_id}:${entry.message.tool_call_id}`,
      );
      let result;
      try {
        result = JSON.parse(call?.result || "null");
      } catch {}
      if (
        call?.taskId === entry.task_id &&
        call.name === "web_read" &&
        call.status === "done" &&
        !result?.error &&
        /^context:\d+$/.test(result?.fullTextRef || "")
      ) {
        const body = this.store.contextEntry(
          Number(result.fullTextRef.slice(8)),
        );
        if (
          body?.task_id === entry.task_id &&
          body.message.source?.url === result.url
        ) {
          entry = body;
          ref = result.fullTextRef;
        }
      }
    }
    const m = entry?.message;
    if (
      !entry ||
      m?.source?.tool !== "web_read" ||
      !(
        m.source.status === 200 ||
        (m.source.provider === "deepseek" && m.source.fetchSucceeded === true)
      ) ||
      m.source.evidence?.usable === false ||
      typeof m.content !== "string"
    )
      throw Error(
        `证据 ${ref} 不是本任务可读取的成功网页正文；使用 web_read 的 fullTextRef。`,
      );
    return { ref, message: m };
  }
  source(task, ref, quote) {
    const resolved = this.sourceEntry(task, ref),
      m = resolved.message;
    const span = sourceQuoteSpan(m.content, quote);
    if (!span)
      throw Object.assign(
        new Error(
          `证据 ${ref} 未找到逐字原文；使用已返回的正文片段，不重新抓取同一网页。`,
        ),
        {
          repair: {
            ref: resolved.ref,
            url: m.source.url,
            ...sourceRepairExcerpt(m.content, quote),
            note: "仅为待修正原文片段，不代表该事实已核实。",
          },
        },
      );
    return {
      ref: resolved.ref,
      url: m.source.url,
      contentHash: hash(m.content),
      extractionVersion: m.source.extractionVersion || 1,
      ...span,
    };
  }
  sourceCalls(task) {
    return this.store.db
      .prepare(
        "SELECT c.body FROM calls c JOIN task_summaries t ON t.id=c.task_id WHERE (t.root_id=? OR t.id=?) AND json_extract(c.body,'$.name') IN ('web_read','web_inventory')",
      )
      .all(task.rootId, task.rootId)
      .map((r) => JSON.parse(r.body))
      .filter((c) => c.status === "done" && this.readableOwner(task, c.taskId))
      .flatMap((call) => {
        try {
          const result = JSON.parse(call.result);
          return result && !result.error ? [{ call, result }] : [];
        } catch {
          return [];
        }
      });
  }
  inventory(task, id) {
    const r = this.store.get("siteInventories", id);
    if (
      !r ||
      r.rootId !== task.rootId ||
      r.siteOrigin !== task.knowledgeContext?.siteOrigin ||
      r.origin !== task.knowledgeContext?.siteOrigin ||
      !sameDirectory(r.workspace, task.workspace || this.runtime.workspace)
    )
      throw Error("查重覆盖须引用本任务、本站的实际索引。");
    return r;
  }
  availableReferences(task, record = this.current(task)) {
    const calls = this.sourceCalls(task),
      pages = new Map(),
      inventories = new Map();
    const uses = new Map();
    for (const [kind, facts] of [
      ["adopted", (record?.facts || []).filter((f) => !f.excluded)],
      ["excluded", (record?.facts || []).filter((f) => f.excluded)],
      ["pending", record?.pending?.facts || []],
    ])
      for (const fact of facts)
        for (const evidence of fact.evidence || []) {
          const item = uses.get(evidence.ref) || {};
          item[kind] = [...new Set([...(item[kind] || []), fact.id])];
          uses.set(evidence.ref, item);
        }
    for (const { call, result } of calls) {
      const id = result.inventory?.inventoryId || result.inventoryId;
      if (id) {
        try {
          const r = this.inventory(task, id);
          const item = inventories.get(id) || {
            inventoryId: id,
            url: r.url,
            kind: r.kind,
            queryCount: 0,
          };
          if (call.name === "web_inventory" && call.args?.inventoryId === id)
            item.queryCount++;
          inventories.set(id, item);
        } catch {}
      }
      if (call.name !== "web_read") continue;
      try {
        const { ref, message } = this.sourceEntry(task, result.fullTextRef);
        if (/sitemap/.test(message.source.extraction || "")) continue;
        pages.set(ref, {
          ref,
          url: message.source.url,
          contentHash: hash(message.content),
          state: uses.get(ref)?.pending
            ? "pending"
            : uses.get(ref)?.adopted
              ? "adopted"
              : uses.get(ref)?.excluded
                ? "excluded"
                : "unadopted",
          ...(uses.has(ref) ? { factIds: uses.get(ref) } : {}),
          listingEligible:
            new URL(message.source.url).origin ===
            task.knowledgeContext?.siteOrigin,
        });
      } catch {}
    }
    // The SQL join can interleave tasks in an arbitrary order. Archive sequence
    // is the observed order, and a later reversion to identical bytes is current
    // too; never point at an intermediate different version in that case.
    const ledger = [...pages.values()].sort(
      (a, b) => Number(a.ref.slice(8)) - Number(b.ref.slice(8)),
    );
    const newest = new Map();
    for (const page of ledger.toReversed()) {
      const newer = newest.get(page.url);
      if (!newer) newest.set(page.url, page);
      else if (newer.contentHash !== page.contentHash)
        page.newerVersionRef = newer.ref;
    }
    return {
      inventories: [...inventories.values()],
      pages: ledger.filter(
        (page, index) => index >= ledger.length - 24 || page.factIds,
      ),
      pageCount: pages.size,
      note: "本任务树的来源账本；adopted 仅表示检查点已采用，pending 待修，excluded 已排除，unadopted 尚未保存为事实，均不是独立事实审核或全站查重结论。newerVersionRef 不改变旧引文版本；较早原文仍可回读。",
    };
  }
  requirement(task, item) {
    const root = this.root(task);
    if (!item.sourceRef)
      return { ...item, origin: "agent-suggestion", blocking: false };
    const delegated = this.lineage(task).find(
      (owner) =>
        item.quote &&
        owner.goal?.includes(item.quote) &&
        (item.sourceRef === `task:${owner.id}` ||
          (item.sourceRef === `task:${root.id}` &&
            !root.goal.includes(item.quote))),
    );
    if (delegated)
      return {
        ...item,
        sourceRef: `task:${delegated.id}`,
        origin: "agent-delegation",
        sourceHash: hash(delegated.goal),
        blocking: false,
      };
    let original, origin;
    if (item.sourceRef === `task:${root.id}`) {
      original = root.goal;
      origin = "user-task";
    } else if (
      item.sourceRef ===
        `site-plan:${root.id}:${root.publicationPlan?.contractRevision || root.publicationPlan?.revision}` &&
      root.publicationPlan
    ) {
      original = JSON.stringify({
        languages: root.publicationPlan.languages,
        fields: root.publicationPlan.fields.map(
          ({ key, scope, required, deliveryStage }) => ({
            key,
            scope,
            required,
            deliveryStage,
          }),
        ),
      });
      origin = "observed-site-schema";
    } else if (item.sourceRef.startsWith("message:")) {
      const m = this.store.messageById(item.sourceRef.slice(8));
      if (
        m?.role === "user" &&
        [root.id, ...this.lineage(task).map((t) => t.id)].includes(m.taskId)
      ) {
        original = m.content;
        origin = "user-message";
      }
    } else if (/^(memory|skill):/.test(item.sourceRef)) {
      const [type, id] = item.sourceRef.split(":"),
        kind = type === "memory" ? "memories" : "skills",
        itemSource = this.store.get(kind, id);
      if (
        itemSource &&
        itemSource.status === "confirmed" &&
        (kind === "skills"
          ? this.runtime.knowledge.skills.visible(itemSource, task)
          : this.runtime.knowledge.visible(itemSource, task))
      ) {
        original = [itemSource.content, itemSource.requirements]
          .filter(Boolean)
          .join("\n");
        origin = "confirmed-knowledge";
      }
    }
    if (!original || !item.quote || !original.includes(item.quote))
      throw Error(
        `要求 ${item.id} 缺少真实用户/已确认配置的逐字来源；网页和 Bot 建议不能作为用户硬性要求。`,
      );
    return { ...item, origin, sourceHash: hash(original), blocking: true };
  }
  coverage(task, value) {
    if (!value) return null;
    // Normalize sitemap aliases only from a successful, scoped executor receipt.
    // A page's text cannot invent an inventory or certify a page read.
    const calls = this.sourceCalls(task);
    const idsFromRefs = [],
      listingRefs = [];
    for (const ref of new Set(value.listingRefs || [])) {
      const observed = calls.find(
        ({ call, result }) =>
          call.name === "web_read" &&
          result.inventory?.inventoryId &&
          [
            result.fullTextRef,
            result.sourceXmlRef,
            result.sitemapIndexRef,
            result.rawLocationsRef,
          ].includes(ref),
      );
      if (observed) idsFromRefs.push(observed.result.inventory.inventoryId);
      else listingRefs.push(ref);
    }
    value = {
      ...value,
      inventoryIds: [
        ...new Set([...(value.inventoryIds || []), ...idsFromRefs]),
      ],
      listingRefs,
    };
    const errors = [],
      ids = [...new Set(value.inventoryIds || [])],
      records = ids
        .map((id, i) =>
          validate(errors, `coverage.inventoryIds[${i}]`, () =>
            this.inventory(task, id),
          ),
        )
        .filter(Boolean);
    const queried = calls
      .filter(
        ({ call, result }) =>
          call.name === "web_inventory" &&
          ids.includes(call.args?.inventoryId) &&
          call.args.inventoryId === result.inventoryId,
      )
      .map(({ call, result }) => ({
        ref: `call:${call.id}`,
        inventoryId: result.inventoryId,
        query: result.query,
        matchingPaths: result.matchingPaths,
        offset: result.offset,
        nextOffset: result.nextOffset,
        contentHash: result.contentHash,
      }));
    const listings = [...new Set(value.listingRefs || [])]
      .map((ref, i) =>
        validate(errors, `coverage.listingRefs[${i}]`, () => {
          const { ref: bodyRef, message: m } = this.sourceEntry(task, ref);
          const source = this.source(
            task,
            bodyRef,
            m.content.slice(0, 300) || " ",
          );
          if (
            new URL(source.url).origin !== task.knowledgeContext?.siteOrigin ||
            /sitemap/.test(m.source.extraction || "")
          )
            throw Error(
              "目录来源须是本站实际读到的页面；网站地图用 inventoryIds 查询。",
            );
          return {
            ref: bodyRef,
            url: source.url,
            contentHash: source.contentHash,
            extractionVersion: source.extractionVersion,
          };
        }),
      )
      .filter(Boolean);
    if (
      !listings.length &&
      !records.some(
        (r) =>
          r.kind === "urlset" && queried.some((q) => q.inventoryId === r.id),
      )
    )
      errors.push({
        field: "coverage",
        message:
          "尚未实际查询文章索引或读取本站目录；仅有子地图地址不能作为查重范围。",
      });
    const checks = [];
    for (const [i, url] of value.checkedUrls.entries()) {
      let onsite = false;
      try {
        onsite = new URL(url).origin === task.knowledgeContext?.siteOrigin;
      } catch {}
      if (!onsite) {
        errors.push({
          field: `coverage.checkedUrls[${i}]`,
          message: `相近文章 ${url} 不属于本站查重范围。`,
        });
        continue;
      }
      const index = records.find(
        (r) => r.url === url && queried.some((q) => q.inventoryId === r.id),
      );
      if (index) {
        checks.push({
          url,
          kind: "inventory",
          inventoryId: index.id,
          contentHash: index.contentHash,
        });
        continue;
      }
      const page = calls.find(
        ({ call, result }) =>
          call.name === "web_read" &&
          result.url === url &&
          (() => {
            try {
              const { message } = this.sourceEntry(task, result.fullTextRef);
              return !/sitemap/.test(message.source.extraction || "");
            } catch {
              return false;
            }
          })(),
      );
      if (!page)
        errors.push({
          field: `coverage.checkedUrls[${i}]`,
          message: `相近文章 ${url} 未有成功读取回执。`,
        });
      else
        checks.push({
          url,
          kind: "page",
          ref: this.sourceEntry(task, page.result.fullTextRef).ref,
        });
    }
    if (errors.length)
      throw Object.assign(new Error(errors.map((e) => e.message).join("\n")), {
        validationErrors: errors,
      });
    return {
      ...value,
      listingRefs: [...new Set(listings.map((l) => l.ref))],
      listings,
      checks,
      inventories: records.map((r) => ({
        id: r.id,
        kind: r.kind,
        url: r.url,
        contentHash: r.contentHash,
        urlCount: r.urls.length,
      })),
      queries: queried,
      wholeSiteCoverageVerified: false,
    };
  }
  async checkpoint(args, ctx) {
    const saved = this.receipt(ctx.callId);
    if (saved) return saved;
    const task = this.store.get("tasks", ctx.task.id);
    if (!this.enabled(task)) throw Error("当前任务没有启用研究成果约定。");
    const prior = this.current(task);
    const operation = task.researchState?.operation;
    const replay =
      operation?.callId === ctx.callId && operation.argsHash === hash(args);
    if (!replay && (prior?.revision || "") !== args.expectedRevision)
      throw Error(
        `研究版本已变化，当前 revision=${prior?.revision || ""}；不要覆盖新交接。`,
      );
    const root = this.root(task),
      requirementVersion = this.requirementVersion(task);
    if (replay && prior?.requirementVersion !== requirementVersion)
      throw Error(
        "研究交接恢复期间要求已变化；旧文件不能冒充新版本，请核对新要求后创建新的研究检查点。",
      );
    const validationErrors = [],
      pending = { facts: [], requirements: [] };
    const facts = mergeById(
      mergeById(prior?.facts, prior?.pending?.facts),
      args.facts,
    ).flatMap((f, i) => {
      if (f.excluded) return [{ ...f, evidence: [] }];
      const before = validationErrors.length;
      const evidence = f.evidence.map((e, j) =>
        validate(validationErrors, `facts[${i}].evidence[${j}]`, () =>
          this.source(task, e.ref, e.quote),
        ),
      );
      if (validationErrors.length !== before) {
        pending.facts.push(f);
        return [];
      }
      return [{ ...f, evidence }];
    });
    // Revalidate retained references on every checkpoint. A corrected user
    // requirement or an inaccessible source cannot silently keep its old pass.
    const requirements = mergeById(
      mergeById(prior?.requirements, prior?.pending?.requirements),
      args.requirements,
    ).flatMap((r, i) => {
      const checked = validate(validationErrors, `requirements[${i}]`, () => {
        const item = this.requirement(task, r);
        if (
          (
            prior?.protectedRequirements ||
            prior?.requirements?.filter((old) => old.blocking) ||
            []
          ).some((old) => old.id === r.id) &&
          !item.blocking
        )
          throw Error(
            `要求 ${r.id} 已有用户来源，不能降为 Bot 建议；请按当前用户要求修正来源。`,
          );
        return item;
      });
      if (!checked) {
        pending.requirements.push(r);
        return [];
      }
      return [checked];
    });
    const gaps = mergeById(prior?.gaps, args.gaps);
    const requestedCoverage =
      args.coverage || prior?.pending?.coverage || prior?.coverage;
    const coverage = validate(validationErrors, "coverage", () =>
      this.coverage(task, requestedCoverage),
    );
    if (requestedCoverage && !coverage) pending.coverage = requestedCoverage;
    const topic = args.topic ?? prior?.topic ?? "",
      outline = args.outline ?? prior?.outline ?? [];
    const adopted = facts.filter((f) => !f.excluded),
      blockers = validationErrors.map((e) => `${e.field}: ${e.message}`);
    if (!topic) blockers.push("尚未确定选题");
    if (!adopted.length) blockers.push("尚无采用的事实与原文证据");
    for (const fact of adopted)
      if (!fact.evidence.length) blockers.push(`事实 ${fact.id} 缺少证据`);
    for (const r of requirements)
      if (
        r.blocking &&
        (r.status !== "met" ||
          r.factIds?.some((id) => !adopted.some((f) => f.id === id)))
      )
        blockers.push(`要求 ${r.id} 未满足`);
    for (const gap of gaps)
      if (
        gap.blocking &&
        (gap.status === "open" ||
          (gap.status === "excluded" &&
            gap.factId &&
            adopted.some((f) => f.id === gap.factId)))
      )
        blockers.push(`缺口 ${gap.id} 尚未关闭`);
    if (task.workContract.research.dedupRequired && !coverage)
      blockers.push("缺少真实查重覆盖与结论");
    const payload = {
      version: 1,
      taskId: task.id,
      rootId: root.id,
      siteOrigin: task.knowledgeContext?.siteOrigin,
      requirementVersion,
      requirements,
      protectedRequirements: mergeById(
        prior?.protectedRequirements ||
          prior?.requirements?.filter((r) => r.blocking),
        requirements.filter((r) => r.blocking),
      ),
      rootRequirement: { ref: `task:${root.id}`, text: root.goal },
      userUpdates: this.userMessages(task).filter((m) => m.text !== root.goal),
      topic,
      outline,
      facts,
      pending,
      validationErrors,
      gaps,
      coverage,
      ...(prior?.inheritedFrom ? { inheritedFrom: prior.inheritedFrom } : {}),
    };
    const revision = hash(payload),
      record = {
        ...payload,
        id: revision,
        revision,
        blockers,
        state:
          args.finishTask && !blockers.length
            ? "evidence_ready"
            : "researching",
        coveredThrough: this.store.db
          .prepare(
            "SELECT COALESCE(MAX(seq),0) n FROM context_entries WHERE task_id=?",
          )
          .get(task.id).n,
      };
    const partial = {
      saved: true,
      revision,
      currentRevision: revision,
      state: record.state,
      completionAllowed: false,
      blockers,
      adoptedFacts: adopted.length,
      ...(validationErrors.length
        ? {
            error:
              "研究草稿已保存，尚不能交付；仅修正下列条目，使用本回执 revision 继续，无需重新读取已核实材料。\n" +
              validationErrors
                .map((e) => `${e.field}: ${e.message}`)
                .join("\n"),
            validationErrors,
            pending,
            availableReferences: this.availableReferences(task),
          }
        : {}),
      note: "事实为研究者的判断，程序只验证原文引用；不代表独立审核通过。",
    };
    const operationState = replay
      ? operation
      : {
          callId: ctx.callId,
          argsHash: hash(args),
          expectedRevision: args.expectedRevision,
          writeExpectedHash:
            // Ordinary file_write is also a committed output. Prefer its
            // latest task-owned receipt; the file tool still compares bytes
            // at commit and refuses external edits. Replay keeps its original
            // expected hash and deterministic call id.
            this.runtime
              .workArtifacts(task)
              .find(
                (a) =>
                  workFileKey(task, a) ===
                  workFileKey(task, task.workContract.outputs[0] || {}),
              )?.sha256 ||
            task.researchState?.artifact?.sha256 ||
            task.inputArtifacts?.find(
              (a) =>
                workFileKey(task, a) ===
                workFileKey(task, task.workContract.outputs[0] || {}),
            )?.sha256 ||
            "",
        };
    ctx.checkpoint?.();
    this.store.transaction(() => {
      const fresh = this.store.get("tasks", task.id);
      if (
        (fresh.researchState?.revision || "") !==
        (task.researchState?.revision || "")
      )
        throw Error("研究版本在保存前已变化");
      this.store.put("researchSnapshots", record);
      this.store.patch("tasks", task.id, {
        researchState: {
          ...fresh.researchState,
          revision,
          state: record.state,
          blockers,
          operation: operationState,
        },
      });
      if (!args.finishTask || blockers.length)
        this.store.put("researchCheckpoints", {
          id: hash(ctx.callId),
          taskId: task.id,
          receipt: partial,
        });
    });
    if (!args.finishTask || blockers.length) return partial;
    const output = task.workContract.outputs[0];
    if (!output?.path) throw Error("研究任务必须约定一个材料 JSON 文件路径");
    const fileCall = {
      id: "research_file_" + hash(ctx.callId).slice(0, 32),
      type: "function",
      function: {
        name: "file_write",
        arguments: JSON.stringify({
          path: output.path,
          expectedHash: operationState.writeExpectedHash,
          content: JSON.stringify(
            {
              ...payload,
              sources: adopted.flatMap((f) =>
                f.evidence.map(({ url, ref, contentHash }) => ({
                  claimId: f.id,
                  url,
                  ref,
                  contentHash,
                })),
              ),
            },
            null,
            2,
          ),
        }),
      },
    };
    const written = JSON.parse(
      await this.runtime.executeCall(
        this.store.get("tasks", task.id),
        ctx.bot,
        fileCall,
        ctx.signal,
      ),
    );
    if (written.error || !written.sha256)
      throw Error("研究材料未写入：" + (written.error || "缺少文件回执"));
    ctx.checkpoint?.();
    const artifact = this.store.get(
      "artifacts",
      written.id || written.artifactId,
    );
    if (!artifact || artifact.taskId !== task.id)
      throw Error("研究文件回执不属于当前任务");
    this.store.patch("artifacts", artifact.id, {
      researchBundle: { revision, requirementVersion },
    });
    this.store.patch("tasks", task.id, {
      researchState: {
        revision,
        state: "ready_for_writing",
        blockers: [],
        operation: operationState,
        artifact: {
          id: artifact.id,
          path: artifact.path,
          sha256: artifact.sha256,
        },
      },
    });
    const fresh = this.store.get("tasks", task.id);
    const prepared = await this.runtime.deliveries.prepare(fresh, {
      content: `研究材料已交付：${topic}。采用 ${adopted.length} 条有原文引用的事实，阻塞缺口已关闭；查重范围见材料文件。交给作者写稿，后续仍需独立终稿审核。`,
    });
    return {
      ...this.runtime.deliveries.save(fresh, prepared.content, {
        ...prepared,
        finishTask: true,
        callId: ctx.callId,
      }),
      revision,
      state: "ready_for_writing",
      research: { artifactId: artifact.id, sha256: artifact.sha256 },
    };
  }
  gaps(task, manifest) {
    if (!this.enabled(task)) return [];
    const state = task.researchState,
      record = this.current(task);
    if (!record || !this.requirementsCurrent(task, record))
      return [
        "研究要求已变化或尚未记录；使用 research_checkpoint 核对事实与缺口。",
      ];
    if (
      state.state !== "ready_for_writing" ||
      !manifest.some(
        (a) =>
          a.id === state.artifact?.id && a.sha256 === state.artifact.sha256,
      )
    )
      return [
        "研究材料尚未交付当前版本；使用 research_checkpoint(finishTask=true) 保存并交回。",
      ];
    return record.blockers;
  }
  requirementsCurrent(task, record) {
    if (record.requirementVersion !== this.requirementVersion(task))
      return false;
    try {
      return record.requirements.every(
        (r) => this.requirement(task, r).sourceHash === r.sourceHash,
      );
    } catch {
      return false;
    }
  }
  view(task) {
    const record = this.current(task);
    const availableReferences = this.availableReferences(task, record);
    const progress = {
      savedFacts: record?.facts.filter((f) => !f.excluded).length || 0,
      pendingFacts: record?.pending?.facts?.length || 0,
      unadoptedSources: availableReferences.pages.filter(
        (p) => p.state === "unadopted",
      ).length,
      nextTool: "research_checkpoint",
      expectedRevision: record?.revision || "",
      nextAction:
        record?.pending?.facts?.length || record?.validationErrors?.length
          ? "repair_pending_items"
          : record?.state === "evidence_ready"
            ? "finish_delivery"
            : "save_adopted_facts_and_open_gaps",
    };
    const root = this.root(task),
      plan = root.publicationPlan;
    const requirementSources = {
      user: `task:${root.id}`,
      delegation: this.lineage(task).map((owner) => ({
        ref: `task:${owner.id}`,
        authority: "agent-delegation",
        blocking: false,
      })),
      sitePlan: plan
        ? {
            ref: `site-plan:${root.id}:${plan.contractRevision || plan.revision}`,
            languages: plan.languages,
            fields: plan.fields.map(
              ({ key, scope, required, deliveryStage }) => ({
                key,
                scope,
                required,
                deliveryStage,
              }),
            ),
          }
        : null,
    };
    if (!record)
      return {
        revision: "",
        state: "researching",
        requirementsRef: `task:${task.rootId}`,
        requirementSources,
        availableReferences,
        progress,
      };
    const evidence = new Map();
    const facts = record.facts
      .filter((f) => !f.excluded)
      .map((f) => ({
        id: f.id,
        text: f.text,
        evidence: f.evidence.map((e) => {
          const id = hash([e.ref, e.contentHash, e.start, e.end]).slice(0, 16);
          evidence.set(id, { id, ...e });
          return id;
        }),
      }));
    return {
      revision: record.revision,
      availableReferences,
      progress,
      state: this.requirementsCurrent(task, record)
        ? task.researchState.state
        : "requirements_changed",
      requirementSources,
      topic: record.topic,
      outline: record.outline,
      requirements: record.requirements,
      pending: record.pending,
      validationErrors: record.validationErrors,
      userUpdates: record.userUpdates,
      blockers: record.blockers,
      gaps: record.gaps,
      facts,
      evidence: [...evidence.values()],
      excludedFacts: record.facts.filter((f) => f.excluded).map((f) => f.id),
      coverage: record.coverage,
      coveredThrough: record.coveredThrough,
      ...(record.inheritedFrom ? { inheritedFrom: record.inheritedFrom } : {}),
    };
  }
}
