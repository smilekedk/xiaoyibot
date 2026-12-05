import path from "node:path";
import { hash } from "./runtime.mjs";
import { sameDirectory } from "./workspace.mjs";
import { workCompatibility } from "../shared/work-contract.mjs";
import { generatedImageOrigin } from "./editorial-images.mjs";
import {
  requiredLanguages,
  manuscriptGaps,
  languageKey,
} from "./manuscripts.mjs";
import {
  editorialRole,
  imageOnlyRole,
  privateArticleTask,
  nativeEditorialWork,
  editorialCapabilityRoot,
  manuscriptAssignment,
} from "./work-instructions.mjs";

// Only an explicit, private, independently reviewed single article uses this
// handoff. It is orchestration, not a new permission or a fabricated verdict.
export function automaticEditorialTask(task) {
  return (
    privateArticleTask(task) &&
    !task.originGroupId &&
    !task.knowledgeContext?.groupId &&
    /独立.{0,10}(?:审核|审校)|independent.{0,12}review/i.test(task.goal) &&
    !/先(?:让我|给我|由我)|等(?:待)?(?:我|用户|人工)(?:确认|审核)|不要自动|手动送审|manual review|wait for (?:me|user)/i.test(
      task.goal,
    ) &&
    !/(?:不要|无需|不必|不用|不做|跳过)(?:独立)?(?:审核|审校)|(?:skip|without|no) independent review|(?:每天|每周|每月).{0,8}一篇|再发一篇|[两二三四五六七八九十2-9]篇/i.test(
      task.goal,
    ) &&
    !/先[^。；\n]{0,40}(?:录入|上传|预填)[^。；\n]{0,35}(?:再|然后)[^。；\n]{0,12}(?:审核|送审)/.test(
      task.goal,
    ) &&
    !task.steering?.length &&
    !task.teamInbox?.length &&
    !task.protocol?.some(
      (m) =>
        m.role === "user" &&
        /^(?:用户补充\/纠正：|用户对上级任务 )/.test(m.content),
    )
  );
}

export class EditorialHandoff {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
  }
  authorOwnsImage(task) {
    if (task?.executionVersion === 2 && task.artifactWorkflow?.imageOwnerTaskId)
      return task.artifactWorkflow.imageOwnerTaskId !== task.id;
    return (
      automaticEditorialTask(task) &&
      /配图|插画|封面|illustration|cover image/i.test(task.goal) &&
      !/(?:单独|独立|专门)(?:安排|设置|创建|委派|负责)?(?:的)?(?:配图|生图|图片)|(?:生图|配图)\s*(?:Bot|Agent|助手)|(?:配图|图片)[^。！？!?；;，,\n]{0,10}(?:交给|由|让)|作者[^。！？!?；;，,\n]{0,8}(?:只写|只负责写)|备用图|备用封面/i.test(
        task.goal,
      )
    );
  }
  imageDelivery(task) {
    if (
      !task ||
      !automaticEditorialTask(task) ||
      task.executionVersion !== 2 ||
      !task.artifactWorkflow?.primaryTaskId ||
      !/配图|插画|封面|illustration|cover image/i.test(task.goal)
    )
      return;
    const ownerTaskId =
      task.artifactWorkflow.imageOwnerTaskId ||
      task.artifactWorkflow.primaryTaskId;
    const artifact = this.runtime
      .handoffInputs(task, { includeOwn: true })
      .find((a) => generatedImageOrigin(this.runtime, task, a));
    const agent = this.store
      .all("agents")
      .find(
        (a) =>
          a.rootId === task.id &&
          a.taskType === "image_generation" &&
          this.store.taskSummary(a.taskId)?.botWorkspaceId ===
            task.botWorkspaceId,
      );
    const child = agent && this.store.taskSummary(agent.taskId);
    const directJob =
      !child &&
      this.store
        .all("mediaJobs")
        .find(
          (job) =>
            job.kind === "image" &&
            job.taskId === task.id &&
            sameDirectory(
              job.workspace || this.runtime.workspace,
              this.runtime.workspace,
            ),
        );
    return {
      required: true,
      ownerTaskId,
      status: artifact
        ? "ready"
        : child
          ? child.status
          : directJob
            ? directJob.status
            : "not_started",
      ...(child ? { taskId: child.id } : {}),
      ...(directJob ? { jobId: directJob.id } : {}),
      ...(artifact
        ? {
            artifact: {
              id: artifact.id,
              path: artifact.path,
              sha256: artifact.sha256,
              image: artifact.image,
            },
          }
        : {}),
    };
  }
  assignmentKind(task, role, goal, contract) {
    if (contract?.work)
      return ["writing", "translation"].includes(contract.work.kind)
        ? "manuscript"
        : "support";
    if (
      !task ||
      !automaticEditorialTask(task) ||
      editorialRole(
        { parentId: task.id, source: "temporary-agent", agent: { role } },
        {},
      ) !== "writer"
    )
      return;
    return manuscriptAssignment(goal, contract) ? "manuscript" : "support";
  }
  authorTask(task, child) {
    return (
      child.parentId === task.id &&
      child.rootId === task.rootId &&
      child.botWorkspaceId === task.botWorkspaceId &&
      child.knowledgeContext?.siteOrigin ===
        task.knowledgeContext?.siteOrigin &&
      !["failed", "cancelled"].includes(child.status) &&
      editorialRole(child, this.runtime.getBot(child.botId) || {}) ===
        "writer" &&
      (child.editorialAssignment === "manuscript" ||
        manuscriptAssignment(child.goal, child.deliveryContract))
    );
  }
  needsInitialAuthor(task) {
    if (
      !automaticEditorialTask(task) ||
      !/(?:自行|自主|先|直接)派活|(?:delegate|assign)\s+(?:the |a |this )?(?:task|writing|research)/i.test(
        task.goal,
      ) ||
      /(?:先|first).{0,100}(?:再|然后|然後|then).{0,25}(?:派活|分派|委派|delegat|assign)|(?:不|别|勿|无需|不要|不用)(?:自行|自主|先|直接)?派活/i.test(
        task.goal,
      ) ||
      /(?:选题|研究|查重|资料)\s*(?:Bot|Agent|助手|成员|员|报告|清单)|候选|(?:research|topic)\s+(?:report|agent)|researcher|(?:同时|并行)[^。！？!?；;\n]{0,30}(?:查重|研究)/i.test(
        task.goal,
      )
    )
      return false;
    // A Bot name/role or an old cancelled assignment is not an active author.
    // Paused and waiting authors remain assigned: do not duplicate their work.
    return !this.store.db
      .prepare("SELECT body FROM task_summaries WHERE root_id=?")
      .all(task.rootId)
      .map((r) => JSON.parse(r.body))
      .some((child) => this.authorTask(task, child));
  }
  phase(task) {
    if (automaticEditorialTask(task) && task.executionVersion === 2) {
      if (!task.publicationPlan) return "plan_site";
      if (this.runtime.research.dependencies(task).state === "blocked")
        return "research_blocked";
      if (this.researchPending(task).length) return "plan_research";
      if (this.runtime.publicationPlans.translation(task))
        return "plan_dispatch";
      const image = this.imageDelivery(task);
      if (image?.ownerTaskId === task.id && image.status !== "ready")
        return "plan_image";
    }
    return (
      this.state(task)?.phase ||
      (this.needsInitialAuthor(task) ? "assign" : undefined)
    );
  }
  assignmentContract(task, goal, contract) {
    // Keep the structured contract consistent with the existing first-author
    // instruction. A coordinator's optional side reports must not turn into
    // blockers when the user asked only for an article and its cover.
    if (
      !task ||
      !this.authorOwnsImage(task) ||
      !/执行器本篇分工约定（不新增权限）/.test(goal) ||
      /notes\.md|image[-_ ](?:prompt|brief)|说明文件|证据包|\.(?:md|txt|csv|pdf|docx)\b|(?:单独|另附|另外|额外).{0,15}(?:报告|文档|记录|档案)|(?:provide|deliver|save|write).{0,35}(?:report|document)/i.test(
        task.goal,
      )
    )
      return contract;
    const outputs = contract?.outputs || [];
    const manuscripts = outputs.filter((o) => /\.json$/i.test(o.path));
    if (
      manuscripts.length !== 1 ||
      outputs.some((o) => !/\.(?:json|md|txt)$/i.test(o.path))
    )
      return contract;
    return { ...contract, outputs: manuscripts };
  }
  assignmentAdjustment(task, goal, contract) {
    const effective = this.assignmentContract(task, goal, contract);
    if (effective === contract) return;
    const kept = new Set((effective?.outputs || []).map((o) => o.path));
    const omittedOutputs = (contract?.outputs || [])
      .filter((o) => !kept.has(o.path))
      .map((o) => o.path);
    if (!omittedOutputs.length) return;
    return {
      omittedOutputs,
      note: "本分工已省去这些额外说明文件，不会生成，也无需等待或读取。选题与事实依据随稿件 evidence、dedup_basis 等字段交接；实际交付要求以 deliveryContract 为准，完成情况以文件成果回执为准。",
    };
  }
  assignment(task, role, goal, contract) {
    // New workflows compile one effective contract at enqueue. Keep the
    // coordinator's description intact; never append contradictory mandates.
    if (task?.executionVersion === 2 || contract?.work) return goal;
    if (
      !this.authorOwnsImage(task) ||
      this.assignmentKind(task, role, goal, contract) !== "manuscript"
    )
      return goal;
    const existingAuthor = this.store.db
      .prepare("SELECT body FROM task_summaries WHERE root_id=? ORDER BY seq")
      .all(task.rootId)
      .map((row) => JSON.parse(row.body))
      .find((child) => !child.followsTaskId && this.authorTask(task, child));
    if (existingAuthor)
      return (
        goal +
        `\n本篇配图已归首位作者任务 ${existingAuthor.id} 与主 Bot 协调。本分工只完成上述写作或翻译，不再生成图片，不创建额外配图助手；需要图片时由主 Bot 交接本篇同一份实际成果。`
      );
    if (
      !/notes\.md|image[-_ ](?:prompt|brief)|说明文件|证据包|\.(?:md|txt|csv|pdf|docx)\b|(?:单独|另附|另外|额外).{0,15}(?:报告|文档|记录|档案)|(?:provide|deliver|save|write).{0,35}(?:report|document)/i.test(
        task.goal,
      )
    ) {
      const outputs = goal
        .split(/[\n；;]/)
        .filter(
          (line) =>
            !/参考(?:结构|格式|模板|旧稿)|只借结构|仅供参考|reference (?:draft|template)|read.only template/i.test(
              line,
            ),
        )
        .join("\n");
      const names = [
        ...new Set(
          Array.from(
            outputs.matchAll(
              /(?:^|[\s`"'：:（(])((?:[a-z]:[\\/])?[\p{L}\p{N}_-]+(?:[\\/][\p{L}\p{N}_.-]+)*\.json)(?=$|[\s`"'）)。，,、；;—])/gimu,
            ),
            (m) => m[1],
          ),
        ),
      ];
      // Plans commonly name the full output once and its basename thereafter.
      // These refer to one deliverable, not two different draft candidates.
      const candidates = [
        ...new Set(
          names.flatMap((name) => {
            if (/[\\/]/.test(name)) return [name];
            const full = names.filter(
              (other) =>
                /[\\/]/.test(other) &&
                path.posix.basename(other.replaceAll("\\", "/")) === name,
            );
            return full.length ? full : [name];
          }),
        ),
      ];
      if (candidates.length === 1) {
        const file = path.relative(
          this.runtime.workspace,
          path.resolve(this.runtime.workspace, candidates[0]),
        );
        if (file && !file.startsWith("..") && !path.isAbsolute(file))
          goal += `\n执行器交付约定：最终用户只要求本篇文章和配图，主 Bot 自行增加的 notes.md、image-prompt.txt 等说明文件不再作为交付要求。事实依据放稿件 evidence，图像提示词放 imagePrompt 或使用生图回执；不另写说明文件、词数报告或备份全文。\n只交付文件 ${file.replaceAll("\\", "/")}。同时交接本篇实际生成图片的成果 ID、原始路径和哈希。`;
      }
    }
    // The coordinator's generated plan is not a user restriction. Keep the
    // only writer responsible for the cover when no separate image role was
    // requested, instead of waiting for an uncreated/imaginary image helper.
    return (
      goal +
      "\n执行器本篇分工约定（不新增权限）：用户未要求单独配图 Bot，本篇稿件与新配图由当前作者一起交付。定题后用 media_connections 和 spawn_image_agent(waitForResult=false) 并行生成，写作继续；交稿前收取真实文件版本。原分工若设想另有配图助手或让你只写 image-brief，请以这项实际分工为准：不要等待不存在的助手/说明文件，不生成通用备用图，不复制改名。最终交回正文 JSON 及本篇图的 artifactId、原始 path、sha256、尺寸和生成描述。"
    );
  }
  unassignedLanguages(task) {
    if (
      !automaticEditorialTask(task) ||
      /看图写|根据(?:图片|画面)|先[^。\n]{0,20}(?:配图|图片)[^。\n]{0,20}(?:再|然后)[^。\n]{0,10}(?:写|翻译)|write.{0,20}(?:based on|after).{0,20}image/i.test(
        task.goal,
      )
    )
      return;
    const required = requiredLanguages(task);
    if (required.count < 2) return;
    const writers = this.store.db
      .prepare("SELECT body FROM task_summaries WHERE root_id=? ORDER BY seq")
      .all(task.rootId)
      .map((r) => JSON.parse(r.body))
      .filter((w) => this.authorTask(task, w));
    // Collect a completed result before assessing missing assignments. Its
    // actual language files may not yet be in the coordinator's input set;
    // wait_for_tasks returns them immediately, without another model call.
    if (
      writers.some(
        (w) =>
          w.status === "completed" &&
          !w.agentResultCollected &&
          !this.runtime.deliveries.descendantBlockers(w).length,
      )
    )
      return;
    const ready = new Set(
      writers
        .filter((w) => {
          if (w.status === "completed" && w.agentResultCollected) return true;
          const stage = this.store.get("tasks", w.id)?.stageDelivery;
          return (
            ["running", "queued", "waiting_children", "waiting_media"].includes(
              w.status,
            ) &&
            stage?.waitingImage &&
            task.receivedStageRefs?.[w.id] === stage.ref
          );
        })
        .map((w) => w.id),
    );
    if (!ready.size) return;
    // Only delivered, versioned prose unlocks dependent translations. A file
    // merely written by a busy child or another root is not a handoff.
    const manuscripts = this.runtime
      .handoffInputs(task)
      .filter(
        (a) =>
          ready.has(a.taskId) &&
          !a.external &&
          /\.json$/i.test(a.path || "") &&
          /^[a-f0-9]{64}$/.test(a.sha256 || "") &&
          sameDirectory(
            a.workspace || this.runtime.workspace,
            this.runtime.workspace,
          ) &&
          a.manuscriptBodies?.some((b) => b.nonempty),
      );
    if (!manuscripts.length) return;
    const assigned = new Set(
      [
        ...writers.flatMap((w) => [
          ...(w.deliveryContract?.languages || []),
          ...(w.deliveryContract?.outputs || []).map((o) => o.language),
        ]),
        ...manuscripts.flatMap((a) =>
          a.manuscriptBodies.filter((b) => b.nonempty).map((b) => b.language),
        ),
      ]
        .map(languageKey)
        .filter(Boolean),
    );
    const missing = required.languages
      .map(languageKey)
      .filter((l) => !assigned.has(l));
    const count = required.languages.length
      ? missing.length
      : Math.max(0, required.count - assigned.size);
    // A count-only requirement must never invent the site's language list.
    return count ? { count, languages: missing } : undefined;
  }
  waitForAuthor(task) {
    if (
      !automaticEditorialTask(task) ||
      /分别|(?:同时|并行).{0,60}(?:写作|翻译|配图|检查|核对|准备|预检)/.test(
        task.goal,
      ) ||
      (/配图|插画|封面|illustration|cover image/i.test(task.goal) &&
        !this.authorOwnsImage(task))
    )
      return;
    if (this.needsInitialAuthor(task) || this.unassignedLanguages(task)) return;
    if (
      task.executionVersion === 2 &&
      this.runtime.publicationPlans
        .children(task)
        .some(
          (child) =>
            [
              "paused",
              "waiting_user",
              "waiting_approval",
              "needs_attention",
              "failed",
            ].includes(child.status) &&
            (child.workContract?.kind === "translation" ||
              child.workContract?.kind === "writing") &&
            !this.runtime.publicationPlans
              .children(task)
              .some(
                (next) =>
                  next.followsTaskId === child.id &&
                  !["failed", "cancelled"].includes(next.status),
              ),
        )
    )
      return; // A real decision or permission must never be swallowed by waiting.
    const last = task.protocol?.findLast((m) => m.role === "assistant");
    // wait_for_tasks already wakes on the first deliverable. Give the model
    // a coordination turn before parking on the remaining writers. If some
    // required translations are unassigned, the durable check above keeps the
    // coordinator available across multiple tool-loading/preparation turns.
    // Otherwise a new internal wait swallows the wakeup and serializes every
    // translation behind the slowest author/image. Durable receipts survive
    // restart; the next model response naturally ends this opportunity.
    for (const call of task.executionVersion === 2
      ? []
      : last?.tool_calls || []) {
      if (call.function.name !== "wait_for_tasks") continue;
      const saved = this.store.call(task.id + ":" + call.id);
      if (saved?.status !== "done") continue;
      try {
        const receipts = JSON.parse(saved.result);
        if (
          Array.isArray(receipts) &&
          receipts.some((r) => {
            const child = this.store.taskSummary(r.id);
            return (
              !r.alreadyDelivered &&
              (r.status === "completed" || (r.partial && r.stageRef)) &&
              r.assignmentRole === "writer" &&
              r.artifacts?.some((a) => a.sha256) &&
              child?.parentId === task.id &&
              child.rootId === task.rootId &&
              child.botWorkspaceId === task.botWorkspaceId &&
              child.knowledgeContext?.siteOrigin ===
                task.knowledgeContext?.siteOrigin
            );
          })
        )
          return;
      } catch {
        /* Unstructured receipts cannot establish a delivery. */
      }
    }
    const created = (last?._internal ? [] : last?.tool_calls || [])
      .filter((c) =>
        ["spawn_agent", "delegate_task", "send_task_message"].includes(
          c.function.name,
        ),
      )
      .flatMap((c) => {
        const call = this.store.call(task.id + ":" + c.id);
        if (call?.status !== "done") return [];
        try {
          const child = this.store.taskSummary(JSON.parse(call.result).taskId);
          return child &&
            child.parentId === task.id &&
            child.rootId === task.rootId &&
            child.botWorkspaceId === task.botWorkspaceId &&
            !child.agentResultCollected &&
            [
              "queued",
              "running",
              "waiting_media",
              "waiting_children",
              "completed",
            ].includes(child.status) &&
            !this.runtime.deliveries.descendantBlockers(child).length &&
            this.authorTask(task, child)
            ? [child]
            : [];
        } catch {
          return [];
        }
      });
    // Scheduling follows live child state, not only the last model message.
    // A resumed writer can retain its archived stage delivery. That does not
    // make a running task a blocker or license coordinator polling.
    for (const { body } of this.store.db
      .prepare("SELECT body FROM task_summaries WHERE root_id=? ORDER BY seq")
      .all(task.rootId)) {
      const child = JSON.parse(body);
      if (
        child.parentId === task.id &&
        child.botWorkspaceId === task.botWorkspaceId &&
        [
          "queued",
          "running",
          "waiting_media",
          "waiting_children",
          "completed",
        ].includes(child.status) &&
        !child.agentResultCollected &&
        !created.some((c) => c.id === child.id) &&
        !this.runtime.deliveries.descendantBlockers(child).length &&
        this.authorTask(task, child)
      )
        created.push(child);
    }
    if (!created.length) return;
    return this.waitForTasks(task, created, "author");
  }
  researchPending(task) {
    if (task.executionVersion !== 2) return [];
    const dependencies = this.runtime.research.dependencies(task);
    if (dependencies.state === "blocked") return [];
    return dependencies.tasks.filter(
      (child) =>
        !child.agentResultCollected &&
        [
          "queued",
          "running",
          "waiting_media",
          "waiting_children",
          "completed",
        ].includes(child.status),
    );
  }
  waitForTasks(task, created, stage) {
    // A single publication may have several translators. Park after assigning
    // them as well, unless the user's goal explicitly requests parallel prep.
    const taskIds = created.map((child) => child.id).sort();
    // A newly delivered stage or final completion is a new wait epoch. Reusing
    // the initial wait ID after resuming a stage would replay its old receipt.
    const epochs = created
      .map((c) => [
        c.id,
        c.stageDelivery?.id || "",
        c.status === "completed",
        this.store.get("tasks", c.id)?.coordinatorResumeId || "",
      ])
      .sort(([a], [b]) => a.localeCompare(b));
    const id = `editorial_${stage}_wait_` + hash(epochs).slice(0, 32);
    if (
      this.store.call(task.id + ":" + id) ||
      task.protocol.some((m) => m.tool_calls?.some((c) => c.id === id))
    )
      return;
    const args = { taskIds },
      tool = this.runtime.tools.get("wait_for_tasks");
    if (
      !tool ||
      !this.runtime.groups.available(
        tool,
        this.runtime.getBot(task.botId),
        task,
      ) ||
      !tool.validate(args)
    )
      return;
    return {
      role: "assistant",
      _internal: true,
      _editorial: true,
      content: null,
      tool_calls: [
        {
          id,
          type: "function",
          function: { name: "wait_for_tasks", arguments: JSON.stringify(args) },
        },
      ],
    };
  }
  state(task) {
    if (
      !automaticEditorialTask(task) ||
      Object.values(task.publicationSubmissions || {}).some(
        (r) => r.state !== "rejected",
      )
    )
      return;
    const children = this.store.db
      .prepare("SELECT body FROM task_summaries WHERE root_id=? ORDER BY seq")
      .all(task.rootId)
      .map((r) => JSON.parse(r.body))
      .filter(
        (t) =>
          t.parentId === task.id &&
          t.rootId === task.rootId &&
          t.botWorkspaceId === task.botWorkspaceId &&
          t.knowledgeContext?.siteOrigin === task.knowledgeContext.siteOrigin,
      );
    const writers = children.filter((t) => this.authorTask(task, t));
    // Replaced/failed branches cannot hold a finished replacement in assembly
    // forever. A continuation of an inactive author becomes the live anchor.
    const writerIds = new Set(writers.map((t) => t.id));
    const originals = writers.filter((t) => !writerIds.has(t.followsTaskId));
    if (originals.length > 1) return this.multilingualState(task, writers);
    if (originals.length !== 1) return;
    const lineage = new Set([originals[0].id]);
    for (const t of writers)
      if (lineage.has(t.followsTaskId)) lineage.add(t.id);
    if (lineage.size !== writers.length) return;
    if (lineage.size > 1) {
      const paths = new Set(
        this.runtime
          .handoffInputs(task)
          .filter(
            (a) =>
              lineage.has(a.taskId) &&
              /\.json$/i.test(a.path || "") &&
              a.manuscriptBodies?.length,
          )
          .map((a) => path.resolve(this.runtime.workspace, a.path)),
      );
      if (paths.size > 1) return this.multilingualState(task, writers);
    }
    const author = writers.at(-1);
    const stage = this.store.get("tasks", author.id)?.stageDelivery;
    if (
      stage?.waitingImage &&
      ["running", "queued", "waiting_children", "waiting_media"].includes(
        author.status,
      ) &&
      task.receivedStageRefs?.[author.id] === stage.ref
    ) {
      const artifacts = this.runtime
        .handoffInputs(task)
        .filter(
          (a) =>
            a.taskId === author.id &&
            !a.external &&
            a.manuscriptBodies?.some((b) => b.nonempty),
        );
      if (artifacts.length)
        return { phase: "assemble", author, artifact: artifacts[0], artifacts };
    }
    if (
      author.status !== "completed" ||
      !author.agentResultCollected ||
      this.runtime.agents.pendingResults(author.id).length ||
      this.runtime.media.pendingFor(author.id).length
    )
      return;
    const latest = new Map();
    for (const { rowid, body } of this.store.db
      .prepare(
        "SELECT rowid, body FROM records WHERE kind='artifacts' AND json_extract(body,'$.taskId')=? ORDER BY rowid",
      )
      .all(author.id)) {
      const a = JSON.parse(body);
      const key = path.resolve(a.workspace || this.runtime.workspace, a.path);
      latest.set(process.platform === "win32" ? key.toLowerCase() : key, {
        ...a,
        rowid,
      });
    }
    const files = [...latest.values()].filter(
      (a) =>
        a.taskId === author.id &&
        !a.external &&
        /\.json$/i.test(a.path) &&
        /^[a-f0-9]{64}$/.test(a.sha256) &&
        sameDirectory(
          a.workspace || this.runtime.workspace,
          this.runtime.workspace,
        ),
    );
    if (files.length > 1) return this.multilingualState(task, writers);
    if (files.length !== 1) return;
    let artifact = files[0];
    const samePath = (f) =>
      sameDirectory(
        path.resolve(this.runtime.workspace, f.path),
        path.resolve(this.runtime.workspace, artifact.path),
      );
    // A form validation correction can be committed by this coordinator after
    // the author has handed off. Follow that exact file's newer version; never
    // keep sending the obsolete author hash, or borrow another task's artifact.
    for (const { rowid, body } of this.store.db
      .prepare(
        "SELECT rowid, body FROM records WHERE kind='artifacts' AND json_extract(body,'$.taskId')=? AND rowid>? ORDER BY rowid",
      )
      .all(task.id, artifact.rowid)) {
      const candidate = JSON.parse(body);
      if (
        candidate.taskId === task.id &&
        !candidate.external &&
        typeof candidate.path === "string" &&
        samePath(candidate) &&
        /^[a-f0-9]{64}$/.test(candidate.sha256) &&
        sameDirectory(
          candidate.workspace || this.runtime.workspace,
          this.runtime.workspace,
        )
      )
        artifact = { ...candidate, rowid };
    }
    const requests = this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='contentReviewRequests' AND json_extract(body,'$.rootId')=? ORDER BY rowid",
      )
      .all(task.rootId)
      .map((r) => JSON.parse(r.body))
      .filter(
        (r) =>
          r.taskId === task.id &&
          r.rootId === task.rootId &&
          !r.groupId &&
          r.files?.length === 1 &&
          samePath(r.files[0]),
      );
    const request = requests.at(-1);
    // An author's single-language handoff is not a complete multilingual
    // manuscript. Keep translation/delegation available instead of forcing a
    // premature review. Metadata comes from the committed JSON, not the model.
    const bodies = artifact.manuscriptBodies;
    const requirements = requiredLanguages(task);
    const requiredCount = requirements.count;
    const gaps = manuscriptGaps([artifact], requirements);
    if (
      gaps.length ||
      bodies?.some((b) => !b.nonempty) ||
      (requiredCount &&
        (bodies || []).filter((b) => b.nonempty).length < requiredCount)
    )
      return { phase: "assemble", author, artifact, gaps };
    const child = request && this.store.get("tasks", request.childId);
    const saved =
      request?.reviewId && this.store.get("contentReviews", request.reviewId);
    const review =
      child?.status === "completed" &&
      saved?.independent &&
      saved.requestId === request.id &&
      saved.rootId === task.rootId &&
      saved.taskId === child?.id &&
      child.parentId === task.id &&
      child.botId === request.reviewerId &&
      saved.botId === request.reviewerId &&
      saved.verdict === request.status &&
      saved.files?.length === 1 &&
      samePath(saved.files[0]) &&
      saved.files[0].sha256 === request.files[0].sha256
        ? saved
        : undefined;
    const sameVersion = request?.files[0].sha256 === artifact.sha256;
    let phase =
      sameVersion && child && !child.agentResultCollected
        ? "review_wait"
        : sameVersion && review?.verdict === "pass"
          ? "publish"
          : sameVersion && review?.verdict === "changes_requested"
            ? "revise"
            : "review";
    const state = { phase, author, artifact, request, review, child };
    if (phase === "review") {
      const args = this.reviewArguments(task, state);
      const callId =
        args &&
        "editorial_" +
          hash({ name: "request_content_review", key: hash(args) }).slice(
            0,
            32,
          );
      const attempted = callId && this.store.call(`${task.id}:${callId}`);
      try {
        if (attempted?.result && JSON.parse(attempted.result).error)
          phase = "review_recovery";
      } catch {
        /* An incomplete response cannot establish a failed attempt. */
      }
    }
    return { ...state, phase };
  }
  multilingualState(task, writers) {
    // Several language files for one explicitly multilingual article are one
    // review set. Do not infer this for independent manuscripts or unknown
    // schemas, and never include a still-running author's file.
    const requirements = requiredLanguages(task);
    if (!requirements.count) {
      const assigned = [
        ...new Set(
          writers.flatMap((w) =>
            w.deliveryContract?.languages?.length
              ? w.deliveryContract.languages
              : (w.deliveryContract?.outputs || [])
                  .map((o) => o.language)
                  .filter(Boolean),
          ),
        ),
      ];
      if (!assigned.length) return;
      requirements.count = assigned.length;
      requirements.languages = assigned;
    }
    const assembling = {
      phase: "assemble",
      authors: writers,
      author: writers[0],
    };
    if (
      writers.some(
        (w) =>
          w.status !== "completed" ||
          !w.agentResultCollected ||
          this.runtime.agents.pendingResults(w.id).length ||
          this.runtime.media.pendingFor(w.id).length,
      )
    )
      return assembling;
    const ownerIds = new Set(writers.map((w) => w.id));
    const artifacts = this.runtime
      .handoffInputs(task)
      .filter(
        (a) =>
          ownerIds.has(a.taskId) &&
          !a.external &&
          /\.json$/i.test(a.path || "") &&
          /^[a-f0-9]{64}$/.test(a.sha256 || "") &&
          a.manuscriptBodies?.length &&
          sameDirectory(
            a.workspace || this.runtime.workspace,
            this.runtime.workspace,
          ),
      );
    if (
      artifacts.length < 1 ||
      artifacts.length > 12 ||
      artifacts.some((a) => a.manuscriptBodies.some((b) => !b.nonempty))
    )
      return assembling;
    const gaps = manuscriptGaps(artifacts, requirements);
    if (gaps.length) return { ...assembling, gaps };
    const setKey = (files) =>
      JSON.stringify(
        files
          .map((f) => [
            process.platform === "win32"
              ? path.resolve(this.runtime.workspace, f.path).toLowerCase()
              : path.resolve(this.runtime.workspace, f.path),
            f.sha256,
          ])
          .sort(([a], [b]) => a.localeCompare(b)),
      );
    const pathsKey = (files) =>
      setKey(files.map((f) => ({ ...f, sha256: "" })));
    const request = this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='contentReviewRequests' AND json_extract(body,'$.rootId')=? ORDER BY rowid",
      )
      .all(task.rootId)
      .map((r) => JSON.parse(r.body))
      .findLast(
        (r) =>
          r.taskId === task.id &&
          !r.groupId &&
          r.files?.length &&
          pathsKey(r.files) === pathsKey(artifacts),
      );
    const child = request && this.store.get("tasks", request.childId);
    const saved =
      request?.reviewId && this.store.get("contentReviews", request.reviewId);
    const review =
      child?.status === "completed" &&
      child.parentId === task.id &&
      saved?.independent &&
      saved.requestId === request.id &&
      saved.rootId === task.rootId &&
      saved.taskId === child.id &&
      child.botId === request.reviewerId &&
      saved.botId === request.reviewerId &&
      saved.verdict === request.status &&
      setKey(saved.files || []) === setKey(request.files)
        ? saved
        : undefined;
    const sameVersion = request && setKey(request.files) === setKey(artifacts);
    let phase =
      sameVersion && child && !child.agentResultCollected
        ? "review_wait"
        : sameVersion && review?.verdict === "pass"
          ? "publish"
          : sameVersion && review?.verdict === "changes_requested"
            ? "multi_revise"
            : "review";
    // Per-language changes remain a coordinator decision; never send every
    // translation back to the first writer or let that writer overwrite peers.
    const state = {
      phase,
      author: writers[0],
      authors: writers,
      artifact: artifacts[0],
      artifacts,
      request,
      review,
      child,
    };
    if (phase === "review") {
      const args = this.reviewArguments(task, state);
      const attempted =
        args &&
        this.store.call(
          `${task.id}:editorial_${hash({ name: "request_content_review", key: hash(args) }).slice(0, 32)}`,
        );
      try {
        if (attempted?.result && JSON.parse(attempted.result).error)
          phase = "review_recovery";
      } catch {}
    }
    return { ...state, phase };
  }
  reviewArguments(
    task,
    { request, review, artifact, artifacts, author, authors },
  ) {
    const bot = this.runtime.getBot(task.botId);
    const configured = this.runtime.reviewerFor(task, bot);
    let reviewerId;
    if (!configured && !review) {
      if (!this.runtime.groups.isManager(bot, task)) return;
      const candidates = this.runtime.groups
        .peers(bot, task)
        .filter(
          (peer) =>
            peer.id !== bot.id &&
            !(authors || [author]).some(
              (a) => peer.id === a?.botId || peer.id === a?.agent?.ownerBotId,
            ) &&
            (task.workProtocol === 1
              ? workCompatibility(peer, { kind: "review" }).compatible
              : /审核|审校|审稿|reviewer|editorial review/i.test(
                  peer.role || "",
                )),
        );
      if (candidates.length !== 1) return;
      reviewerId = candidates[0].id;
    }
    const criteria = request?.criteria || task.goal;
    if (!criteria || criteria.length > 4000) return;
    return {
      files: (artifacts || [artifact]).map((a) => ({
        path: a.path,
        sha256: a.sha256,
      })),
      criteria,
      waitForResult: true,
      ...(reviewerId ? { reviewerId } : {}),
      ...(review ? { previousReviewId: review.id } : {}),
    };
  }
  next(task) {
    if (automaticEditorialTask(task) && task.executionVersion === 2) {
      if (!task.publicationPlan) return;
      if (this.runtime.research.dependencies(task).state === "blocked") return;
      const research = this.researchPending(task);
      if (research.length) return this.waitForTasks(task, research, "research");
      const planned = this.runtime.publicationPlans.translation(task);
      if (planned) {
        const { name, args, key } = planned,
          callId = "plan_" + hash({ name, key }).slice(0, 32);
        const tool = this.runtime.tools.get(name);
        if (
          tool?.validate(args) &&
          this.runtime.groups.available(
            tool,
            this.runtime.getBot(task.botId),
            task,
          ) &&
          !this.store.call(task.id + ":" + callId) &&
          !task.protocol?.some((m) =>
            m.tool_calls?.some((c) => c.id === callId),
          )
        )
          return {
            role: "assistant",
            _internal: true,
            _editorial: true,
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
    }
    const image = this.imageDelivery(task);
    if (image?.ownerTaskId === task.id && image.status !== "ready") {
      const child = image.taskId && this.store.taskSummary(image.taskId);
      if (
        child &&
        ["queued", "running", "waiting_media", "completed"].includes(
          child.status,
        )
      )
        return this.waitForTasks(task, [child], "image");
      if (
        image.jobId &&
        ["queued", "submitting", "running", "polling", "downloading"].includes(
          image.status,
        )
      ) {
        const args = { jobIds: [image.jobId] },
          tool = this.runtime.tools.get("wait_for_media");
        if (
          tool?.validate(args) &&
          this.runtime.groups.available(
            tool,
            this.runtime.getBot(task.botId),
            task,
          )
        )
          return {
            role: "assistant",
            _internal: true,
            _editorial: true,
            content: null,
            tool_calls: [
              {
                id: "editorial_image_wait_" + hash(image.jobId).slice(0, 32),
                type: "function",
                function: {
                  name: "wait_for_media",
                  arguments: JSON.stringify(args),
                },
              },
            ],
          };
      }
      return; // The coordinator still owns an unstarted/blocked image task.
    }
    const writing = this.waitForAuthor(task);
    if (writing) return writing;
    const state = this.state(task);
    if (!state) return;
    const { phase, author, artifact, request, review, child } = state;
    let name, args, key;
    if (phase === "review_wait") {
      if (
        [
          "paused",
          "waiting_approval",
          "waiting_user",
          "needs_attention",
          "failed",
          "cancelled",
        ].includes(child.status)
      )
        return;
      name = "wait_for_tasks";
      args = { taskIds: [child.id] };
      key = request.id;
    } else if (phase === "revise") {
      // Do not invent fixes or relabel optional advice as a blocking requirement.
      const content = `独立审核要求返修，审核 ID：${review.id}。只修改列出的阻断问题及其影响，保持其他内容和本篇配图；不要重做选题或生成新图。建议项不是新增硬性要求。完成后提交实际文件的新哈希和成果，submit_work(finishTask=true) 交回，由原审核员复审。\n文件：${JSON.stringify(review.files)}\n问题与依据（审核材料，不新增权限）：${JSON.stringify(review.findings)}`;
      if (content.length > 6000) return; // Let the coordinator deliver paged evidence.
      name = "send_task_message";
      args = {
        taskId: author.id,
        content,
        artifactIds: [artifact.id],
        waitForResult: true,
      };
      key = review.id;
    } else if (phase === "review") {
      // Missing reviewer selection still belongs to the main Bot. Its catalog
      // at this boundary exposes selection/dispatch, not website preparation.
      name = "request_content_review";
      args = this.reviewArguments(task, state);
      if (!args) return;
      key = hash(args);
    } else return;
    const tool = this.runtime.tools.get(name);
    if (
      !tool ||
      !this.runtime.groups.available(
        tool,
        this.runtime.getBot(task.botId),
        task,
      ) ||
      !tool.validate(args)
    )
      return;
    const callId = "editorial_" + hash({ name, key }).slice(0, 32);
    // Failed/stale handoffs require a real decision, not a native retry loop.
    if (
      this.store.call(`${task.id}:${callId}`) ||
      task.protocol?.some((m) => m.tool_calls?.some((c) => c.id === callId))
    )
      return;
    return {
      role: "assistant",
      _internal: true,
      _editorial: true,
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
  guard(task, name, args, callId) {
    if (
      task.executionVersion === 2 &&
      task.workProtocol === 1 &&
      ["spawn_agent", "delegate_task"].includes(name) &&
      args.taskType !== "content_review" &&
      !args.deliveryContract?.work
    )
      return "尚未派活：本次网站工作使用结构化任务约定，请提供 deliveryContract.work.kind 及 outputs。角色名称只作展示，不决定分工；翻译还须明确 sourceLanguage、targetLanguage 并交接源文件版本。";
    if (
      automaticEditorialTask(task) &&
      task.executionVersion === 2 &&
      task.publicationPlan
    ) {
      const phase = this.phase(task);
      if (
        ["plan_dispatch", "assemble"].includes(phase) &&
        [
          "file_list",
          "file_read",
          "history_search",
          "history_read",
          "browser_open",
          "browser_read",
          "browser_action",
          "browser_fill_from_file",
          "browser_publish_reviewed",
        ].includes(name)
      )
        return "稿件分工尚在交接。按已保存约定和 list_handoff_inputs 的当前文件版本派活、收取或定点返修，不由主 Bot 重读正文或提前重复操作后台。交齐并独立审核通过后开放录入与核验。";
    }
    if (
      automaticEditorialTask(task) &&
      task.executionVersion === 2 &&
      !task.publicationPlan &&
      [
        "spawn_agent",
        "delegate_task",
        "request_content_review",
        "browser_fill_from_file",
        "browser_publish_reviewed",
      ].includes(name) &&
      !(
        ["spawn_agent", "delegate_task"].includes(name) &&
        args.deliveryContract?.work?.kind === "research"
      )
    )
      return "本次网站约定尚未保存。可并行委派 deliveryContract.work.kind=research 的选题与来源研究；写作与审核须等待 browser_record_publication_plan 核实实际字段和语种，不能猜测网站结构。";
    // Some providers return a known tool name that was not offered in this
    // turn. Persist the real offer with its call IDs so restart cannot turn
    // that routing error into a coordinator research pass. A completed
    // delegation in the same batch unlocks normal preparation immediately.
    // This is not an authorization grant; normal tool policy still applies.
    if (
      callId &&
      task.assignmentOffer?.callIds?.includes(callId) &&
      !task.assignmentOffer.tools?.includes(name) &&
      this.needsInitialAuthor(task)
    )
      return "本轮尚未派出作者，这个查询工具不在本轮提供的工具中，操作未执行。先用 delegate_task 或 spawn_agent 把选题、查重、必要研究和写作交给作者；派出后可继续实际需要的后台准备。不要重复调用未提供的查询工具。用户明确要求先预检的顺序仍按用户要求执行。";
    if (
      task.source === "content-review" &&
      task.articleReview &&
      !this.runtime.getBot(task.botId)?.vision &&
      name === "terminal_run" &&
      /目视|看图|查看(?:图片|图像)|visual|inspect.{0,20}image/i.test(
        args.purpose || "",
      ) &&
      /Start-Process|Invoke-Item|xdg-open|open\s|start\s/i.test(
        args.command || "",
      )
    )
      return "当前审核模型没有视觉输入。打开系统图片查看器不会把图片传给模型，因此未执行也不申请终端授权。使用已交接的图片版本、尺寸和生成描述核对可验证事项，注明未目视；用户明确要求视觉检查时交回能力缺口，不声称已通过目视审核。";
    if (
      name === "terminal_run" &&
      nativeEditorialWork(
        editorialCapabilityRoot(this.store, task),
        task,
        this.runtime.getBot(task.botId) || {},
      )
    )
      return "本次是文章研究、写作或审核，已有网页和文件工具可完成操作，未执行终端命令，也未申请额外授权。已有站点索引用 web_inventory 本地查询；compact 返回紧凑分组，full 查看已观察的多语变体，不重新下载 XML。原索引可按 sitemapIndexRef 用 history_read 分页回读。JSON 字段、词数和字符数用 file_read 或 text_stats，研究交接用 research_checkpoint。若用户明确要求执行脚本，按该要求和正常授权规则处理。";
    if (
      automaticEditorialTask(task) &&
      ["spawn_agent", "delegate_task"].includes(name) &&
      !args.deliveryContract?.work
    ) {
      const role =
        name === "spawn_agent"
          ? args.role
          : this.runtime.getBot(args.botId)?.role;
      const requestedBackup =
        /(?:另做|另生成|另外|需要|准备|提供).{0,12}(?:备用图|备用封面|backup image)/i.test(
          task.goal,
        ) && !/(?:不要|禁止|不需要).{0,12}(?:备用图|备用封面)/.test(task.goal);
      if (this.authorOwnsImage(task) && imageOnlyRole(role))
        return "未创建普通配图助手：本次单篇的配图责任已随写作分工交给作者。作者定题后使用 spawn_image_agent 固定生成并交回真实图片，不等待尚未写出的 image-brief，也不使用任意终端轮询。主 Bot 等待作者一次交回稿件和配图后直接送审。";
      if (
        editorialRole(
          { parentId: task.id, source: "temporary-agent", agent: { role } },
          {},
        ) !== "writer" &&
        this.needsInitialAuthor(task) &&
        !(imageOnlyRole(role) && requestedBackup)
      )
        return `未创建单独前置任务：本次只需一篇成稿，用户未要求先做独立研究或后台预检。当前接收者角色是「${role || "未指定写作角色"}」，需要把 botId 改为已有作者的 ID（或创建写作角色）；更改任务描述不会更改接收者的角色。先派作者，在同一分工中完成公开索引查重、自主选题、必要来源核对和写作，再交独立审核。后台字段可在录入前核对，不先新增核对助手并等待其报告。`;
      if (
        this.needsInitialAuthor(task) &&
        this.assignmentKind(task, role, args.task, args.deliveryContract) ===
          "support"
      )
        return "未创建占位或通道测试任务：当前还没有承担实际写作的作者。请把选题、查重、必要来源核实和正文交付交给作者，并给出实际稿件的交付要求；不要只让作者回复可用或等待下一条指令。只测试连通性不算完成派活，也不会附加生图要求。";
      if (
        imageOnlyRole(role) &&
        /备用图|备用封面|通用描绘|generic.{0,20}(?:image|cover)|backup.{0,20}(?:image|cover)/i.test(
          args.task || "",
        ) &&
        !requestedBackup
      )
        return "未创建提前生成备用图的分支：本次用户只要一篇文章及对应新配图。先让作者选定题材，再用 spawn_image_agent 生成本篇实际配图；不要在题材未定时另做通用备用图。这样可避免重复生成和送审图片歧义。";
    }
    const state = this.state(task);
    if (this.phase(task) === "plan_image") {
      if (name === "request_content_review")
        return "本篇图片仍由主任务交付；先取得实际配图，再把最终稿与同一图片版本一起送审。";
      if (
        [
          "media_connections",
          "spawn_image_agent",
          "wait_for_tasks",
          "wait_for_media",
          "media_status",
          "list_handoff_inputs",
          "file_copy",
          "send_task_message",
          "enable_task_tools",
          "report_runtime_issue",
          "ask_user",
        ].includes(name)
      )
        return;
    }
    if (
      !state ||
      !["review", "revise", "review_wait", "review_recovery"].includes(
        state.phase,
      )
    )
      return;
    if (
      [
        "ask_user",
        "report_runtime_issue",
        "context_checkpoint",
        "wait_for_tasks",
        "control_delegated_task",
        "list_bots",
        "create_bot",
        "list_handoff_inputs",
      ].includes(name)
    )
      return;
    if (name === "send_task_message" && args.taskId === state.author.id) return;
    if (state.phase === "review" && name === "request_content_review") return;
    if (
      state.phase === "review_recovery" &&
      ["file_read", "history_read", "request_content_review"].includes(name)
    )
      return;
    if (state.phase === "revise" && name === "history_read") return; // Large review evidence can be paged.
    return state.phase === "revise"
      ? `稿件 ${state.artifact.path} 的独立审核要求修改。先用 send_task_message 给原作者任务 ${state.author.id} 返修，不能由主 Bot 改稿或提前录入网站。`
      : `作者已交付 ${state.artifact.path}（SHA256 ${state.artifact.sha256}）。先 request_content_review 送独立审核并等待结论；稿件、来源和本篇图片会按版本交接，无需主 Bot 重读全文或提前操作网站。`;
  }
}
