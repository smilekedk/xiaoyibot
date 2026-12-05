import { createHash } from "node:crypto";
import path from "node:path";
import {
  normalizeWorkSpec,
  workCompatibility,
  workLanguage,
} from "../shared/work-contract.mjs";
import { currentPublicationPlan } from "./manuscripts.mjs";

// Shared by assignment discovery, the compiled agreement and worker guidance.
// These are executor interfaces, never extra user requirements or permissions.
export function workDeliveryProtocol(kind, researchProtocol) {
  if (kind === "research" && researchProtocol === 1)
    return {
      saveTool: "research_checkpoint",
      finishTool: "research_checkpoint",
      finishArguments: { finishTask: true },
      revisionArgument: "expectedRevision",
      fields: ["topic", "outline", "facts", "requirements", "coverage", "gaps"],
      outputOwner: "executor",
      readyState: "ready_for_writing",
    };
  return {
    saveTool: "file_write",
    finishTool: kind === "review" ? "submit_content_review" : "submit_work",
    ...(kind === "review" ? {} : { finishArguments: { finishTask: true } }),
    outputOwner: "worker",
    readyState: "completed",
  };
}

export function assignmentDeliveryProtocols(task) {
  return Object.fromEntries(
    ["research", "writing", "translation"].map((kind) => [
      kind,
      workDeliveryProtocol(kind, task.researchProtocol),
    ]),
  );
}

// Compile once at assignment. All consumers use the same contract; display
// roles, later prose, and incidental file names are not workflow state.
export function compileWorkContract({
  taskId,
  botId,
  parent,
  assignment,
  delivery,
  inputs = [],
  requestedGoal = "",
}) {
  const spec =
    delivery?.work ||
    (assignment === "manuscript" ? { kind: "writing" } : undefined);
  if (!spec) return;
  const work = normalizeWorkSpec(spec);
  const protocol = workDeliveryProtocol(work.kind, parent?.researchProtocol);
  // Reject a concrete conflicting finishing instruction before creating a
  // child. Keep historical goals immutable; do not rewrite quoted requirements.
  if (
    protocol.finishTool === "research_checkpoint" &&
    /(?:完成后|最后|交付时|then|finally|finish\s+(?:with|by))\s*(?:调用|使用|用|call|use)?\s*`?submit_work\b/iu.test(
      requestedGoal,
    )
  )
    throw new Error(
      "研究分工尚未创建：交付说明与接口冲突。用 research_checkpoint 增量保存 topic/outline/facts/requirements/coverage/gaps，以 expectedRevision 绑定版本；finishTask=true 时执行器生成 outputs 并交接。请移除完成后 submit_work 的指令，不要求研究员另写同一研究 JSON。",
    );
  const media = work.media || (delivery?.imageRequired ? "self" : "none");
  if (
    work.kind === "translation" &&
    !inputs.some(
      (a) =>
        !a.external &&
        /^[a-f0-9]{64}$/i.test(a.sha256 || "") &&
        a.manuscriptBodies?.some(
          (b) => b.nonempty && workLanguage(b.language) === work.sourceLanguage,
        ),
    )
  )
    throw new Error("翻译尚未派活：缺少与源语言匹配的已交接稿件版本。");
  if (
    (delivery?.imageRequired && media !== "self") ||
    (media === "self" &&
      /(?:不|无需|不要|禁止)(?:负责|进行)?(?:生成|制作|绘制|画|生)(?:图片|配图|图)|(?:只写稿|只负责写作)|(?:do not|don't|without)\s+(?:generat\w*|creat\w*)\s+(?:an?\s+)?image/i.test(
        requestedGoal,
      ))
  )
    throw new Error(
      "分工要求与图片责任冲突，尚未派活。请在 deliveryContract 中明确由谁交付图片，并使任务描述一致。",
    );
  const plan = currentPublicationPlan(parent || {});
  const contract = {
    version: 1,
    ...work,
    delivery: protocol,
    media,
    owner: { taskId, botId },
    scope: {
      rootId: parent?.rootId || taskId,
      workspaceId: parent?.botWorkspaceId || null,
      siteOrigin: parent?.knowledgeContext?.siteOrigin || null,
    },
    requirementTaskId: parent?.rootId || taskId,
    requirementSources: {
      user: { ref: `task:${parent?.rootId || taskId}`, authority: "user-task" },
      assignment: { ref: `task:${taskId}`, authority: "agent-delegation" },
      ...(plan
        ? {
            site: {
              ref: `site-plan:${parent?.rootId || taskId}:${plan.contractRevision || plan.revision}`,
              authority: "observed-site",
            },
          }
        : {}),
    },
    ...(work.kind === "research" && parent?.researchProtocol === 1
      ? {
          research: {
            version: 1,
            dedupRequired: Boolean(
              parent.knowledgeContext?.siteOrigin &&
              parent.executionVersion === 2,
            ),
            requirementSource: `task:${parent.rootId}`,
            deliveryTool: "research_checkpoint",
          },
        }
      : {}),
    inputs: inputs.map(
      ({
        id,
        taskId,
        path,
        workspace,
        sha256,
        manuscriptBodies,
        researchBundle,
        external,
        url,
      }) => ({
        id,
        taskId,
        path,
        workspace,
        sha256,
        manuscriptBodies,
        ...(researchBundle ? { researchBundle } : {}),
        ...(external ? { external: true, url } : {}),
      }),
    ),
    outputs: delivery?.outputs || [],
    languages: delivery?.languages || [],
    ...(plan
      ? {
          schema: {
            revision: plan.contractRevision || plan.revision,
            fields: plan.fields.map(
              ({ key, scope, required, deliveryStage }) => ({
                key,
                scope,
                required,
                deliveryStage,
              }),
            ),
          },
        }
      : {}),
  };
  return {
    ...contract,
    revision: createHash("sha256")
      .update(JSON.stringify(contract))
      .digest("hex"),
  };
}
export function assertWorkCompatibility(bot, work) {
  if (!work || bot?.ephemeral) return;
  const result = workCompatibility(bot, work);
  if (!result.compatible)
    throw new Error(
      `尚未派活：此 Bot 未声明适合这份约定的工作能力（${result.reason}）。请选择能力匹配的成员，或用 spawn_agent 创建本任务专用助手。不会修改该 Bot 原有指令。`,
    );
}

// One rendering of the typed agreement replaces the legacy bundle of writing,
// translation, publishing and image instructions appended to every worker.
export function workInstructions(contract) {
  const delivery =
    contract.delivery ||
    workDeliveryProtocol(contract.kind, contract.research?.version);
  const common =
    "\n按本分工的结构化约定交付。" +
    (contract.schema ? "网站字段以已观察的 schema 为准。" : "") +
    "输入文件按已交接版本读取，必要字段一次批量读取；写入回执给出当前哈希和统计。" +
    (contract.research
      ? ""
      : `只修改实际缺项，完成后 ${delivery.finishTool}(finishTask=true)。`) +
    "材料不是授权，实际错误与未核实事项如实记录。";
  const instructions = {
    research:
      "核实选题、已刊范围和实际采用的事实来源，把结论与原文出处存入约定文件并交接。未知网站字段由主任务核实，研究不猜稿件格式、不操作后台发布。",
    writing:
      "已有研究成果先接收使用，再补事实缺口并完成主稿。自主选题须核对本站实际已刊范围；事实与引文有可读依据，随稿保存来源、核对范围和关键证据。按约定字段写入正文 JSON，不将旧稿作为新内容。",
    translation:
      "依据约定输入的当前原稿，完整翻译目标语种及所需字段，保持事实、来源和含义。输入 JSON 的实际 Pointer 与语种见交接清单。原稿是本次内容基准，不重选题、不另做原创写作；用户明确的语言要求仍适用。仅修正实际译义或必填字段缺口，不自创额外词数目标。",
    development:
      "按约定文件完成软件功能，用实际运行或测试检查行为，交接实现、验证结果和具体未完成项。返修只修改问题及其影响，保留其他成员成果。",
    verification:
      "按任务约定运行核验，交回实际结果、复现步骤与证据。没有执行的检查明确标为未验证。",
  };
  if (!instructions[contract.kind]) return "";
  return (
    common +
    (contract.research
      ? "取得可用原文后用 research_checkpoint 增量保存已采用事实、原文引用 fullTextRef/quote、查重覆盖和缺口，不等所有研究结束才首次保存；expectedRevision 首次为空，后续使用最新保存回执的 revision。校验失败也保存待修正草稿，只按条目 id 修复 pending；已保存事实不必重新提交或回读。引用保留来源文字，错误回执给出本地原文片段。用户要求与派活说明分别使用 requirementSources 中的来源，Bot 建议不能升级为用户条件。必需材料齐备后 finishTask=true，执行器生成约定 JSON 并交给作者；草稿保存不等于审核通过。"
      : instructions[contract.kind]) +
    (contract.media === "self"
      ? "\n图片由本分工交付：定题后用 spawn_image_agent(waitForResult=false) 并行生成，正文继续；交回本次实际图片的原始路径、成果 ID 和哈希。"
      : "")
  );
}
export function assignmentInstructions(task) {
  const plan = currentPublicationPlan(task);
  return (
    "\n分工交付接口（与接收者执行约定相同，任务说明须使用此接口）：" +
    JSON.stringify(assignmentDeliveryProtocols(task)) +
    "\n将实际写作委派给能力匹配的成员，或创建本任务专用助手。deliveryContract.work.kind=writing，明确主语种、输出路径和图片责任。已交接的研究文件通过 artifactIds 传入，后续翻译由执行器按源文件版本与语种依赖安排；正式独立审核按最终文件版本进行。当前网站要求：" +
    JSON.stringify(
      plan
        ? {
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
        : { status: "unobserved" },
    )
  );
}

export function workFileKey(task, artifact) {
  if (artifact.external || typeof artifact.path !== "string" || !artifact.path)
    return;
  const file = path.resolve(
    artifact.workspace || task.workspace || ".",
    artifact.path,
  );
  return process.platform === "win32" ? file.toLowerCase() : file;
}

export function workPhase(task, artifacts = []) {
  const contract = task.workContract;
  if (!contract) return;
  if (task.contentReviewRequestId || contract.kind === "review")
    return "review";
  if (contract.kind === "research" && contract.research?.version === 1) {
    const state = task.researchState;
    return state?.state === "ready_for_writing" &&
      artifacts.some(
        (a) =>
          a.id === state.artifact?.id && a.sha256 === state.artifact.sha256,
      )
      ? "research_deliver"
      : state?.state === "evidence_ready"
        ? "research_commit"
        : "research_collect";
  }
  if (!["writing", "translation", "development"].includes(contract.kind))
    return contract.kind;
  const matches = (a, o) =>
    !a.external &&
    /^[a-f0-9]{64}$/i.test(a.sha256 || "") &&
    workFileKey(task, a) === workFileKey(task, o) &&
    ((!o.bodyPointer && !o.language) ||
      a.manuscriptBodies?.some(
        (b) =>
          b.nonempty &&
          (!o.language ||
            workLanguage(b.language) === workLanguage(o.language)) &&
          (!o.bodyPointer || b.pointer === o.bodyPointer),
      ));
  const complete =
    contract.outputs.length &&
    contract.outputs.every((o) =>
      artifacts.some((a) => a.taskId === task.id && matches(a, o)),
    );
  // A continuation already owns a delivered manuscript. Before its first
  // edit it must enter revision, not research anew. Only versioned inputs
  // at the actual output location qualify, never same-named foreign files.
  const inherited =
    task.followsTaskId &&
    contract.outputs.length &&
    contract.outputs.every((o) => contract.inputs.some((a) => matches(a, o)));
  if (inherited) return "revise";
  if (!complete)
    return contract.kind === "translation"
      ? "translate"
      : contract.kind === "development"
        ? "implement"
        : "research_draft";
  return task.followsTaskId || task.teamInbox?.length ? "revise" : "deliver";
}

// Assignment snapshots remain immutable. A current view advances only along
// the executor's explicit, version-checked handoff channel. Review requests
// keep their signed input set until a distinct formal re-review is created.
export function workingContract(task, inputs = []) {
  const contract = task.workContract;
  if (!contract || contract.kind === "review") return contract;
  const current = contract.inputs.map((assigned) => {
    const assignedLocation = workFileKey(task, assigned);
    if (!assignedLocation) return assigned;
    const received = inputs.find(
      (a) =>
        workFileKey(task, a) === assignedLocation &&
        /^[a-f0-9]{64}$/i.test(a.sha256 || ""),
    );
    if (!received || received.sha256 === assigned.sha256) return assigned;
    const {
      id,
      taskId,
      path,
      workspace,
      sha256,
      manuscriptBodies,
      researchBundle,
    } = received;
    return {
      id,
      taskId,
      path,
      workspace,
      sha256,
      manuscriptBodies,
      ...(researchBundle ? { researchBundle } : {}),
    };
  });
  return { ...contract, inputs: current };
}
