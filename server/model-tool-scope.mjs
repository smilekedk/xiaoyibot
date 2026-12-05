import {
  editorialRole,
  privateArticleTask,
  singleArticleGoal,
  nativeEditorialWork,
} from "./work-instructions.mjs";
import {
  publicationBindingRecovery,
  publicationPreparation,
  publicationPreparationExtras,
  publicationFillPreparation,
  publicationFillExtras,
} from "./reviewed-publication.mjs";
import { assignmentDeliveryProtocols } from "./work-contract.mjs";

export function unavailableModelTools(response, schemas) {
  const allowed = new Set(schemas.map((s) => s.function.name));
  return [
    ...new Set(
      (response.tool_calls || [])
        .map((c) => c.function.name)
        .filter((n) => !allowed.has(n)),
    ),
  ];
}

export function initialAssignmentGuidance({ phase, deferred = [] }) {
  if (phase === "plan_site") {
    const later = [
      "request_content_review",
      "spawn_image_agent",
      "file_read",
      "file_write",
    ].filter((name) => deferred.includes(name));
    return (
      "\n网站预检与选题研究可并行：用 deliveryContract.work.kind=research 派研究员查重、选题并交付依据；主 Bot 同时读取编辑器，browser_record_publication_plan 保存字段/语种。研究和结构均已交接后进入写作。复合字段使用实际 widgets 的 selector，不猜字段或语种。\n" +
      JSON.stringify({
        phase,
        transition: {
          tool: "browser_record_publication_plan",
          when: "saved=true",
          next: "assign",
        },
        availableLater: later,
      }) +
      "\n上列是当前权限筛选后暂未展开参数的能力，不是缺失功能。接收者权限与已配置服务仍以实际工具结果为准。\n"
    );
  }
  if (phase !== "assign") return "";
  const later = [
    "web_read",
    "web_search",
    "file_read",
    "file_write",
    "browser_open",
    "spawn_image_agent",
  ].filter((name) => deferred.includes(name));
  return (
    "\n当前是先派活阶段：本轮只向主 Bot 提供分派和必要沟通工具，这是按阶段显示，仅凭本轮目录不能判定软件缺少网页或文件能力。不要用占位、通道测试或回复收到来试探工具。先委派完整的实际写作任务；作者在自己的任务中按自身权限使用工具，主 Bot 在真实派活后切换到后续协调工具。\n" +
    `已通过当前主 Bot 权限筛选、暂留后续阶段的工具：${later.join("、") || "没有列出的后续工具"}。这份目录不授予新权限，也不保证接收者拥有相同权限或服务已配置；仅在实际执行返回具体权限/配置错误时处理该缺口，不把本轮未显示参数当成能力故障。\n`
  );
}

// This trims the model's catalog, not its authority. Execution still performs
// the original permission, task-scope and approval checks on every call.
const unrelatedReviewTools = new Set([
  "delegate_task",
  "spawn_agent",
  "request_content_review",
  "list_agent_models",
  "schedule_create",
  "schedule_toggle",
  "schedule_list",
  "memory_save",
  "memory_forget",
  "skill_save",
  "media_generate",
  "media_refine",
  "media_connections",
  "wait_for_media",
]);

export function modelToolVisible(name, bot, task, root = task) {
  if (
    task.workContract?.research?.version === 1 &&
    ["file_write", "submit_work"].includes(name)
  )
    return false;
  if (name === "terminal_run" && nativeEditorialWork(root, task, bot))
    return false;
  const p = bot.permissions || {};
  if (name.startsWith("browser_") && p.browser === "deny") return false;
  if (
    (name.startsWith("web_") ||
      name === "http_request" ||
      name === "spawn_image_agent") &&
    p.network === false
  )
    return false;
  if (
    (name.startsWith("file_") ||
      [
        "image_read",
        "spawn_image_agent",
        "request_content_review",
        "submit_content_review",
        "browser_fill_from_file",
        "browser_publish_reviewed",
        "browser_preview_html",
        "web_verify_publication",
      ].includes(name)) &&
    p.files === false
  )
    return false;
  if (name === "review_decision" && !task.reviewId) return false;
  if (task.contentReviewRequestId && unrelatedReviewTools.has(name))
    return false;
  return true;
}

const core = new Set([
  "enable_task_tools",
  "ask_user",
  "report_runtime_issue",
  "context_checkpoint",
  "history_read",
  "send_task_message",
  "submit_work",
  "research_checkpoint",
  "list_handoff_inputs",
  "file_read",
  "file_write",
  "file_list",
  "web_read",
  "web_inventory",
  "web_search",
  "request_review",
  "review_decision",
]);

// Narrow the next model request only at explicit editorial handoffs. A Bot
// can always discover an allowed tool if the user needs a different order.
function editorialHandoff(task) {
  if (
    task.parentId ||
    task.source !== "chat" ||
    task.conversationId?.startsWith("group:") ||
    !task.knowledgeContext?.siteOrigin ||
    task.steering?.length
  )
    return;
  const goal = task.goal || "";
  if (!/发布|發佈|publish/i.test(goal)) return;
  const recent = task.protocol || [];
  const single = singleArticleGoal(goal);
  if (
    single &&
    Object.values(task.publicationSubmissions || {}).some(
      (s) => s.state === "responded",
    )
  )
    return "verify";
  const explicitDelegation =
    /(?:自行|自主|先|直接)派活|(?:delegate|assign)\s+(?:the |a |this )?(?:task|writing|research)/i.test(
      goal,
    );
  const otherOrder =
    /(?:先|first).{0,100}(?:再|然后|然後|then).{0,25}(?:派活|分派|委派|delegat|assign)|(?:不|别|勿|无需|不要|不用)(?:自行|自主|先|直接)?派活/i.test(
      goal,
    );
  if (
    (task.steps || 0) < 3 &&
    explicitDelegation &&
    !otherOrder &&
    !recent.some(
      (m) =>
        m.role === "tool" &&
        ["spawn_agent", "delegate_task"].includes(m._toolName) &&
        /"taskId"\s*:/.test(m.content),
    )
  )
    return "assign";
  if (!/独立.{0,10}(?:审核|审校)|independent.{0,12}review/i.test(goal)) return;
  if (single) {
    // Read only native, collected reviewer receipts, newest first. A fresh
    // request or a later failed review supersedes an earlier passing version.
    for (const m of recent.toReversed()) {
      if (m.role !== "tool") continue;
      if (
        [
          "request_content_review",
          "file_write",
          "file_move",
          "file_delete",
          "send_task_message",
        ].includes(m._toolName)
      )
        break;
      if (
        m._toolName !== "wait_for_tasks" ||
        !m.content.includes('"contentReview"')
      )
        continue;
      try {
        const items = JSON.parse(m.content);
        if (!Array.isArray(items)) continue;
        if (
          items.some(
            (r) =>
              r?.artifacts?.some((a) =>
                /\.(?:json|md|txt)$/i.test(a.path || ""),
              ) && !r.contentReview,
          )
        )
          break;
        const reviews = items
          .map((r) => r?.status === "completed" && r.contentReview)
          .filter(Boolean);
        if (!reviews.length) continue;
        if (
          reviews.every(
            (r) =>
              r.verdict === "pass" &&
              r.independent &&
              r.files?.some(
                (f) =>
                  /\.(?:json|md|txt)$/i.test(f.path || "") &&
                  /^[a-f0-9]{64}$/.test(f.sha256),
              ),
          )
        )
          return "publish";
        break;
      } catch {
        break;
      }
    }
  }
  const latest = recent.findLast(
    (message) =>
      message.role === "tool" &&
      [
        "wait_for_tasks",
        "request_content_review",
        "send_task_message",
        "file_write",
        "file_move",
        "file_delete",
      ].includes(message._toolName),
  );
  if (latest?.role !== "tool" || latest._toolName !== "wait_for_tasks") return;
  let results;
  try {
    results = JSON.parse(latest.content);
  } catch {
    return;
  }
  if (
    Array.isArray(results) &&
    results.some(
      (r) =>
        r?.status === "completed" &&
        // Research notes can have the same extension as a manuscript. Only
        // the executor's writer handoff narrows the next catalog to review.
        r.assignmentRole === "writer" &&
        !r.contentReview &&
        r.artifacts?.some(
          (a) => /\.(?:json|md|txt)$/i.test(a.path || "") && a.sha256,
        ),
    )
  )
    return "review";
}
// This only affects the initial wire catalog. The model can request any
// currently permitted tool by its exact name, including newly installed tools.
export function taskToolCatalog(
  tools,
  bot,
  task,
  getAssignmentPeers,
  editorialPhase,
  workStage,
) {
  if (tools.length < 18 && !editorialPhase && !task.workContract?.research)
    return { active: tools, deferred: [] };
  const enabled = new Set(task.enabledToolNames || []);
  const text = [task.agent?.role || bot.role, task.goal]
    .filter(Boolean)
    .join(" ");
  const review = Boolean(task.contentReviewRequestId);
  const writer = editorialRole(task, bot) === "writer";
  const coordinating =
    privateArticleTask(task) &&
    Boolean(
      task.protocol?.some(
        (m) =>
          m.role === "tool" &&
          ["spawn_agent", "delegate_task"].includes(m._toolName) &&
          /"taskId"\s*:/.test(m.content),
      ),
    );
  const recovery = privateArticleTask(task) && publicationBindingRecovery(task);
  const preparation = privateArticleTask(task) && publicationPreparation(task);
  const fillPreparation =
    privateArticleTask(task) && publicationFillPreparation(task);
  // Completed file-backed fills are durable evidence of the publishing
  // phase. The original reviewer receipt may already be compacted out of
  // protocol; losing it must not return the coordinator to research tools.
  const hasSignedBinding =
    privateArticleTask(task) &&
    Object.entries(task.reviewedPublicationDrafts || {}).some(
      ([key, binding]) => {
        try {
          return (
            JSON.parse(key)[0] === task.knowledgeContext.siteOrigin &&
            binding.fields?.some(
              (f) =>
                typeof (f.path || binding.path) === "string" &&
                /^[a-f0-9]{64}$/.test(f.sha256 || binding.sha256),
            )
          );
        } catch {
          return false;
        }
      },
    );
  const observedHandoff = editorialHandoff(task);
  // Assignment is only an initial routing hint. Collected review receipts or
  // signed form bindings prove a later phase, including restored tasks whose
  // old author record is no longer available. Do not strand publication by
  // hiding its normal observation/fill tools behind a new assignment catalog.
  // This changes visibility only; write/review authority is checked on use.
  if (
    editorialPhase === "assign" &&
    (hasSignedBinding || (observedHandoff && observedHandoff !== "assign"))
  )
    editorialPhase = undefined;
  const handoff =
    editorialPhase ||
    (hasSignedBinding && (!observedHandoff || observedHandoff === "assign")
      ? "publish"
      : observedHandoff);
  const phase =
    recovery &&
    (!editorialPhase || editorialPhase === "publish") &&
    tools.some((t) => t.name === "browser_fill_from_file")
      ? "repair_binding"
      : [
            "assemble",
            "plan_site",
            "plan_dispatch",
            "plan_research",
            "research_blocked",
            "plan_image",
          ].includes(editorialPhase)
        ? editorialPhase
        : editorialPhase &&
            ["review", "revise", "review_wait", "review_recovery"].includes(
              editorialPhase,
            )
          ? editorialPhase
          : handoff === "assign" &&
              tools.some((t) =>
                ["delegate_task", "spawn_agent"].includes(t.name),
              )
            ? "assign"
            : handoff === "review" &&
                tools.some((t) => t.name === "request_content_review")
              ? "review"
              : ["revise", "review_wait"].includes(handoff)
                ? handoff
                : handoff === "publish" &&
                    preparation &&
                    tools.some((t) => t.name === "browser_publish_reviewed")
                  ? "publish_ready"
                  : handoff === "publish" &&
                      fillPreparation &&
                      tools.some((t) => t.name === "browser_fill_from_file")
                    ? "publish_fill"
                    : (handoff === "verify" || handoff === "publish") &&
                        tools.some((t) => t.name === "web_verify_publication")
                      ? handoff
                      : undefined;
  const assignmentPeers =
    ["assign", "review", "assemble"].includes(phase) &&
    tools.some((t) => t.name === "list_bots")
      ? getAssignmentPeers?.()
      : undefined;
  const chosen = (name) => {
    if (
      task.workContract?.research?.version === 1 &&
      ["file_write", "submit_work"].includes(name)
    )
      return false;
    if (task.workContract?.research?.version === 1)
      return (
        enabled.has(name) ||
        [
          "web_read",
          "web_search",
          "web_inspect",
          "web_inventory",
          "history_read",
          "history_search",
          "file_read",
          "file_list",
          "research_checkpoint",
          "send_task_message",
          "list_handoff_inputs",
          "context_checkpoint",
          "report_runtime_issue",
          "ask_user",
          "enable_task_tools",
        ].includes(name)
      );
    if (phase === "plan_image")
      return [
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
      ].includes(name);
    if (writer && ["translate", "deliver", "revise"].includes(workStage))
      return (
        enabled.has(name) ||
        [
          "file_read",
          "file_write",
          "submit_work",
          "send_task_message",
          "wait_for_tasks",
          "list_handoff_inputs",
          "history_read",
          "text_stats",
          "context_checkpoint",
          "report_runtime_issue",
          "enable_task_tools",
          "ask_user",
          ...(task.workContract?.media === "self"
            ? [
                "media_connections",
                "spawn_image_agent",
                "wait_for_media",
                "image_read",
                "file_copy",
              ]
            : []),
        ].includes(name)
      );
    if (phase === "publish_fill")
      return [
        "browser_fill_from_file",
        "browser_action",
        "browser_select_uploaded_image",
        "browser_open",
        "browser_tabs",
        "browser_request_login",
        "enable_task_tools",
        "report_runtime_issue",
        "ask_user",
        ...(publicationFillExtras(task, fillPreparation)
          ? task.publicationFillToolNames || []
          : []),
      ].includes(name);
    if (phase === "publish_ready")
      return [
        ...(preparation?.needsCorrection ? ["browser_read"] : []),
        "browser_publish_reviewed",
        "browser_fill_from_file",
        "browser_select_uploaded_image",
        "browser_action",
        "browser_open",
        "browser_tabs",
        "browser_request_login",
        "web_verify_publication",
        "enable_task_tools",
        "ask_user",
        "report_runtime_issue",
        ...(publicationPreparationExtras(task, preparation)
          ? task.publicationPreparationToolNames || []
          : []),
      ].includes(name);
    if (phase === "repair_binding")
      return [
        "browser_tabs",
        "browser_open",
        "browser_read",
        "browser_fill_from_file",
        "browser_request_login",
        "enable_task_tools",
        "ask_user",
        "report_runtime_issue",
        ...(task.publicationRepairToolsKey === recovery.key
          ? task.publicationRepairToolNames || []
          : []),
      ].includes(name);
    if (
      editorialPhase &&
      ["review", "revise", "review_wait", "review_recovery"].includes(phase)
    )
      return [
        "ask_user",
        "report_runtime_issue",
        "wait_for_tasks",
        "control_delegated_task",
        "list_bots",
        "create_bot",
        "set_bot_capabilities",
        "list_handoff_inputs",
        "send_task_message",
        ...(phase === "review" ? ["request_content_review"] : []),
        ...(phase === "review_recovery"
          ? ["file_read", "history_read", "request_content_review"]
          : []),
        ...(phase === "revise" ? ["history_read"] : []),
      ].includes(name);
    if (
      phase === "assign" &&
      name === "list_bots" &&
      !task.steps &&
      assignmentPeers &&
      assignmentPeers.length <= 8 &&
      !/列出|看看成员|所有工作区|查找.*[Bb]ot|list (?:all |the )?(?:members|bots)/i.test(
        task.goal,
      )
    )
      return false;
    if (phase === "verify")
      return (
        (task.verificationToolNames || []).includes(name) ||
        [
          "web_verify_publication",
          "enable_task_tools",
          "report_runtime_issue",
          "ask_user",
          "browser_read",
          "file_read",
          "list_handoff_inputs",
        ].includes(name)
      );
    // Loading a catalog must not turn the initial dispatch phase into a full
    // research pass by the coordinator. Later phases and explicit user order
    // are resolved above and keep their normal tools.
    if (phase === "plan_site")
      return [
        "set_bot_capabilities",
        "delegate_task",
        "spawn_agent",
        "list_bots",
        "send_task_message",
        "browser_open",
        "browser_read",
        "browser_action",
        "browser_request_login",
        "browser_record_publication_plan",
        "ask_user",
        "report_runtime_issue",
      ].includes(name);
    if (
      phase === "plan_dispatch" ||
      phase === "plan_research" ||
      phase === "research_blocked" ||
      (phase === "assemble" && task.executionVersion === 2)
    )
      return (
        !(phase === "research_blocked" && name === "wait_for_tasks") &&
        [
          "set_bot_capabilities",
          "spawn_agent",
          "delegate_task",
          "wait_for_tasks",
          "send_task_message",
          "control_delegated_task",
          "accept_task_delivery",
          "list_handoff_inputs",
          "list_bots",
          "report_runtime_issue",
          "ask_user",
        ].includes(name)
      );
    if (phase === "assign")
      return [
        "set_bot_capabilities",
        "spawn_agent",
        "delegate_task",
        "list_bots",
        "create_bot",
        "ask_user",
        "report_runtime_issue",
      ].includes(name);
    if (enabled.has(name)) return true;
    if (phase === "publish")
      return [
        "browser_open",
        "browser_read",
        "browser_action",
        "browser_tabs",
        "browser_request_login",
        "browser_fill_from_file",
        "browser_publish_reviewed",
        "browser_select_uploaded_image",
        "web_verify_publication",
        "file_read",
        "list_handoff_inputs",
        "media_generate",
        "wait_for_media",
        "send_task_message",
        "enable_task_tools",
        "report_runtime_issue",
        "ask_user",
      ].includes(name);
    if (phase === "review")
      return [
        "request_content_review",
        "list_handoff_inputs",
        "send_task_message",
        "enable_task_tools",
        "ask_user",
      ].includes(name);
    if ((coordinating && !handoff) || phase === "assemble")
      return [
        "wait_for_tasks",
        "send_task_message",
        "control_delegated_task",
        "accept_task_delivery",
        "spawn_agent",
        "delegate_task",
        "request_content_review",
        "list_handoff_inputs",
        "browser_open",
        "browser_read",
        "browser_action",
        "browser_request_login",
        "media_generate",
        "wait_for_media",
        "media_connections",
        "spawn_image_agent",
        "web_inspect",
        "web_read",
        "web_inventory",
        "file_read",
        "enable_task_tools",
        "ask_user",
        "report_runtime_issue",
      ].includes(name);
    // Reviewers need evidence and their bound verdict, not schemas for writing
    // an article, administering a team, or approving an unrelated operation.
    if (review)
      return [
        "enable_task_tools",
        "report_runtime_issue",
        "file_read",
        "list_handoff_inputs",
        ...(editorialRole(task, bot) === "reviewer" ? [] : ["file_list"]),
        "image_read",
        "web_read",
        "web_search",
        "web_inventory",
        "history_read",
        "submit_content_review",
        "send_task_message",
      ].includes(name);
    if (writer) {
      if (
        [
          "file_read",
          "file_write",
          "file_list",
          "list_handoff_inputs",
          "web_read",
          "web_search",
          "web_inventory",
          "submit_work",
          "send_task_message",
          "enable_task_tools",
          "context_checkpoint",
          "history_read",
          "report_runtime_issue",
          "ask_user",
        ].includes(name)
      )
        return true;
      if (/^(?:media_|wait_for_media)/.test(name))
        return (
          /配图|插[画圖图]|封面|illustrat|image/i.test(text) &&
          ["media_connections", "media_generate", "wait_for_media"].includes(
            name,
          )
        );
      if (
        ["spawn_image_agent", "wait_for_tasks", "read_agent_result"].includes(
          name,
        )
      )
        return /配图|插[画圖图]|封面|illustrat|image/i.test(text);
      if (name === "text_stats")
        return /text_stats|只.{0,5}(?:统计|数词)|word count only/i.test(text);
      return text.includes(name);
    }
    if (core.has(name)) return true;
    if (name === "spawn_image_agent")
      return /配图|插[画圖图]|封面|生图|illustrat|image/i.test(text);
    if (name === "spawn_agent" || name === "wait_for_tasks") return true;
    if (
      /^(delegate_task|list_bots|request_content_review|accept_task_delivery|control_delegated_task)$/.test(
        name,
      )
    )
      return (
        !task.parentId || /协作|分派|派活|委派|delegate|coordinate/i.test(text)
      );
    if (/^browser_|^web_(verify_publication|inspect)$/.test(name)) {
      if (text.includes(name)) return true;
      // Rare browser operations remain discoverable by name. Show the large
      // manuscript and cover schemas when there is an actual file to hand off.
      if (
        [
          "browser_fill_from_file",
          "browser_publish_reviewed",
          "browser_select_uploaded_image",
          "web_verify_publication",
        ].includes(name)
      )
        return (
          !!(
            task.siteAuthorization ||
            task.inputArtifacts?.length ||
            task.deliveryFlow?.browserReceipt ||
            Object.keys(task.publicationSubmissions || {}).length
          ) && !task.agent
        );
      if (
        ![
          "browser_open",
          "browser_read",
          "browser_action",
          "browser_tabs",
          "browser_request_login",
          "web_inspect",
        ].includes(name)
      )
        return false;
      return (
        /浏览器|后[台臺]|[网網][页頁站]|发布|發佈|browser|website|publish|\bhtml\b/i.test(
          text,
        ) &&
        (!task.agent ||
          /浏览器|后台操作|发布者|browser|publisher/i.test(task.agent.role))
      );
    }
    if (/^(media_|wait_for_media)/.test(name))
      return (
        /配图|插[图畫画]|生图|封面|视频|3D|媒体|image|illustrat|video/i.test(
          text,
        ) &&
        (!task.agent || /图|画|image|media/i.test(task.agent.role))
      );
    if (name === "text_stats")
      return /字数|词|写|稿|文章|文本|write|writing|review/i.test(text);
    if (/^schedule_/.test(name))
      return /定时|计划|例行|每天|schedule|cron|webhook/i.test(
        text.replace(/(?:不(?:需要|用|要|做|设)?|无需|勿)定时/g, ""),
      );
    if (name === "terminal_run")
      return /终端|运行|代码|程序|脚本|命令|terminal|shell|code|software|test/i.test(
        text,
      );
    if (name.startsWith("desktop_")) return /桌面|操作电脑|desktop/i.test(text);
    if (/^(memory_|skill_|bot_recall)/.test(name))
      return /记忆|技能|偏好|skill|memor/i.test(text);
    if (name === "set_bot_capabilities")
      return /派活|能力|分工|协作|委派|capabil|delegat|team/i.test(text);
    if (
      /^(create_bot|clone_bot|create_group|add_bot_to_group|dissolve_group|list_groups)$/.test(
        name,
      )
    )
      return /创建|新建|拉群|组建|解散|create|clone/i.test(text);
    return false;
  };
  return {
    active: tools
      .filter((t) => chosen(t.name))
      .map((t) => {
        if (
          task.executionVersion === 2 &&
          task.workProtocol === 1 &&
          ["spawn_agent", "delegate_task"].includes(t.name)
        ) {
          const schema = structuredClone(t.schema),
            parameters = schema.function.parameters;
          // Formal reviews retain their existing taskType contract. Ordinary
          // assignment must carry a typed work agreement on the wire as well
          // as at execution; old persisted calls are left untouched.
          if (t.name === "spawn_agent")
            parameters.required = [
              ...new Set([...parameters.required, "deliveryContract"]),
            ];
          parameters.properties.deliveryContract.required = ["work", "outputs"];
          if (parameters.properties.task)
            parameters.properties.task.description =
              "目标与事实要求；交付接口使用执行器约定，不自定义另一套字段或完成工具：" +
              JSON.stringify(assignmentDeliveryProtocols(task));
          t = { ...t, schema };
        }
        const decision =
          phase === "verify" && t.name === "web_verify_publication"
            ? "finishTask"
            : (phase === "assign" &&
                  ["spawn_agent", "delegate_task"].includes(t.name)) ||
                (phase === "review" && t.name === "request_content_review")
              ? "waitForResult"
              : null;
        if (!decision || !t.schema.function.parameters.properties?.[decision])
          return t;
        // Ask the model to decide while it already has the draft and user goal
        // in context. Legacy stored calls keep their original optional parameter.
        const fn = t.schema.function,
          parameters = fn.parameters;
        return {
          ...t,
          schema: {
            ...t.schema,
            function: {
              ...fn,
              parameters: {
                ...parameters,
                required: [...parameters.required, decision],
              },
            },
          },
        };
      }),
    deferred: tools.filter((t) => !chosen(t.name)).map((t) => t.name),
    phase,
    assignmentPeers,
  };
}
