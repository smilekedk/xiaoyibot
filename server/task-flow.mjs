import { now } from "./store.mjs";
import { hash, Suspend } from "./runtime.mjs";
import {
  observeRead,
  toolOutcome,
  readTarget,
  evidenceGuide,
} from "./read-evidence.mjs";

const labels = {
  bot_recall: "回忆自己的工作记录",
  web_inspect: "检查网页状态与结构",
  history_search: "查找任务历史",
  history_read: "回读原始记录",
  web_search: "搜索网络资料",
  web_read: "读取网页",
  http_request: "访问网站接口",
  browser_open: "打开网页",
  browser_read: "检查页面",
  browser_preview_html: "预览工作区 HTML",
  browser_tabs: "检查已有标签页",
  browser_action: "操作网页",
  browser_fill_from_file: "按稿件文件填写网页",
  browser_publish_reviewed: "核对各语言审核稿并发布",
  browser_select_uploaded_image: "选择本次上传的配图",
  web_verify_publication: "核对已发布正文和封面",
  request_content_review: "送交独立审核",
  submit_content_review: "交回版本审核结论",
  browser_request_login: "请求安全登录表单",
  terminal_run: "运行系统命令",
  file_list: "查看文件目录",
  file_read: "读取文件",
  file_write: "写入文件",
  file_move: "移动文件",
  file_delete: "删除文件",
  media_generate: "生成媒体",
  media_refine: "细化媒体",
  wait_for_media: "等待媒体结果",
  delegate_task: "分派工作",
  spawn_agent: "创建临时助手",
  wait_for_tasks: "收取协作结果",
  context_checkpoint: "保存工作笔记",
  ask_user: "确认缺少的信息",
  mcp_call: "调用外部工具",
};
const label = (name) => labels[name] || "处理工具步骤";
export class TaskFlow {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
  }
  notify(task, content, key) {
    task = this.store.get("tasks", task.id);
    if (!task || (key && task.flow?.noticeKey === key)) return;
    const actor = this.runtime.chatActor(task.botId);
    for (const conversation of this.runtime.taskConversations(task))
      this.store.message(conversation, "task_progress", content, {
        botId: task.botId,
        actor,
        taskId: task.id,
        progress: true,
      });
    this.store.patch("tasks", task.id, {
      flow: {
        ...task.flow,
        noticeKey: key,
        noticeAt: Date.now(),
        noticeStep: task.steps,
      },
    });
    this.runtime.changed();
  }
  start(task) {
    if (!task.flow?.reads?.version) {
      let reads;
      for (const call of this.store.recentCalls(task.id, 160)) {
        if (call.status !== "done" || !call.result) continue;
        try {
          reads = observeRead(
            reads,
            call,
            JSON.parse(call.result),
            task.steps,
            (value) => this.runtime.vault.redact(value),
          );
        } catch {
          /* Retain opaque legacy records without inventing evidence. */
        }
      }
      this.store.patch("tasks", task.id, {
        flow: {
          ...task.flow,
          reads: reads || { version: 1, entries: [], recent: [], stall: null },
        },
      });
    }
    if (!task.flow?.noticeAt && task.source !== "group-discussion")
      this.notify(task, "已接到任务，正在确认目标并准备下一步。", "start");
  }
  spoken(task) {
    const current = this.store.get("tasks", task.id);
    this.store.patch("tasks", task.id, {
      flow: {
        ...current.flow,
        noticeAt: Date.now(),
        noticeStep: current.steps,
      },
    });
  }
  plan(task, calls) {
    task = this.store.get("tasks", task.id);
    if (
      task.steps - (task.flow?.noticeStep ?? -3) >= 3 ||
      Date.now() - (task.flow?.noticeAt || 0) >= 30000
    )
      this.notify(
        task,
        `正在${[...new Set(calls.map((c) => label(c.function.name)))].slice(0, 3).join("、")}${(() => {
          const targets = calls.flatMap((call) => {
            try {
              const args = JSON.parse(call.function.arguments || "{}");
              return args.url
                ? [
                    this.runtime.vault.redact(
                      readTarget({ name: call.function.name, args }),
                    ),
                  ]
                : [];
            } catch {
              return [];
            }
          });
          return targets.length
            ? `（${[...new Set(targets)].slice(0, 2).join("；")}）`
            : "";
        })()}；还在处理中，尚未提交最终结果。`,
        `plan:${task.steps}`,
      );
  }
  result(taskId, call) {
    const task = this.store.get("tasks", taskId);
    if (!task || task.flow?.lastCallId === call.id) return;
    let result = {};
    try {
      result = JSON.parse(call.result || "{}");
    } catch {
      /* opaque text */
    }
    const outcome = toolOutcome(call, result),
      error = outcome.error;
    const target = this.runtime.vault.redact(readTarget(call));
    let publicationCheck = task.flow?.publicationCheck;
    if (call.name === "web_verify_publication") {
      if (result.passed === true) publicationCheck = null;
      else if (result.differences?.length) {
        const signature = hash(
          result.differences.map((d) => JSON.stringify(d)).sort(),
        );
        publicationCheck = {
          signature,
          repeats:
            publicationCheck?.signature === signature
              ? publicationCheck.repeats + 1
              : 1,
          fields: [...new Set(result.differences.map((d) => d.field))],
          urls: [
            ...new Set(result.differences.map((d) => d.url).filter(Boolean)),
          ],
        };
      }
    }
    const reads = observeRead(
      task.flow?.reads,
      call,
      result,
      task.steps,
      (value) => this.runtime.vault.redact(value),
    );
    const historyRefs = task.flow?.historyRefs || [];
    const foundRefs =
      call.name === "history_search" && Array.isArray(result?.entries)
        ? result.entries
            .map((entry) => entry?.ref)
            .filter((ref) => typeof ref === "string")
        : [];
    const newEvidence = foundRefs.some((ref) => !historyRefs.includes(ref));
    const recent = [
      ...(task.flow?.recent || []),
      {
        name: call.name,
        signature: hash({ name: call.name, args: call.args }),
        error,
        idleSearch: call.name === "history_search" && !newEvidence,
      },
    ].slice(-12);
    const searchTail = recent.findLastIndex((item) => !item.idleSearch);
    const searches = recent.length - searchTail - 1;
    const failedTail = recent.findLastIndex((item) => !item.error);
    const failures = recent.length - failedTail - 1;
    const repeatedSearch =
      recent.at(-1).idleSearch &&
      recent.filter((item) => item.signature === recent.at(-1).signature)
        .length >= 3;
    let warning = task.flow?.warning || null;
    const reason =
      searches >= 6 || repeatedSearch
        ? "history_loop"
        : failures >= 3
          ? "tool_errors"
          : null;
    if (!reason) warning = null;
    else
      warning =
        warning?.reason === reason
          ? { ...warning, repeats: warning.repeats + 1 }
          : { reason, repeats: 0 };
    this.store.patch("tasks", taskId, {
      flow: {
        ...task.flow,
        historyRefs: [...new Set([...historyRefs, ...foundRefs])].slice(-200),
        recent,
        warning,
        reads,
        publicationCheck,
        lastCallId: call.id,
        completedTools: (task.flow?.completedTools || 0) + 1,
        lastResult: {
          name: call.name,
          error,
          status: outcome.status,
          reason: outcome.reason,
          target,
          at: now(),
        },
      },
    });
    if (reads.stall && !task.flow?.reads?.stall) {
      const failed = reads.entries.findLast(
        (entry) => entry.error && entry.count > 1,
      );
      this.notify(
        task,
        `发现重复读取已有资料或重试相同错误，没有取得新的有效资料。最近一次：${target || label(call.name)}，${outcome.reason}。${failed ? `重复失败的来源：${failed.target}，${failed.reason}。` : ""}下一步将提示 Bot 利用已有记录整理结论或更换来源；如果仍重复，将停止本次空转。`,
        `read-loop:${call.id}`,
      );
    } else if (warning?.repeats === 0)
      this.notify(
        task,
        reason === "history_loop"
          ? "检测到多次查找历史却没有推进下一步，正在调整做法：优先回读找到的原始记录，核对已提供的网址和要求。"
          : `连续几次工具操作未成功；最近一次：${target || label(call.name)}，${outcome.reason}。错误信息已记录，下一步将要求 Bot 说明卡点并调整方案。`,
        `warning:${call.id}`,
      );
    else if (Date.now() - (task.flow?.noticeAt || 0) >= 30000)
      this.notify(
        task,
        error
          ? `${label(call.name)}没有成功：${target || "当前操作"}，${outcome.reason}。正在根据返回结果处理问题。`
          : `${label(call.name)}已返回结果，正在核对并安排下一步。`,
        `result:${call.id}`,
      );
  }
  guard(task) {
    if (task.flow?.publicationCheck?.repeats >= 3)
      throw new Suspend("paused", {
        pauseReason: "stalled",
        error: `公开页面连续 3 次核验得到相同差异（${task.flow.publicationCheck.fields.join("、")}），已停止重复核验。已有稿件和发布记录保留，不会再次发布。请查看问题日志中的具体字段；需要修正的是公开页面与稿件的差异。`,
      });
    if (task.flow?.reads?.stall?.repeatedSteps?.length >= 4)
      throw new Suspend("paused", {
        pauseReason: "stalled",
        error: `重复读取的内容没有变化，提醒调整后仍未推进，已停止空转。涉及：${task.flow.reads.stall.target}，${task.flow.reads.stall.reason}。原始资料和已有成果均已保留；可补充要求让 Bot 先交付已核实的结论与缺失项，或继续后调整资料来源。`,
      });
    if (task.flow?.warning?.repeats >= 3)
      throw new Suspend("paused", {
        pauseReason: "stalled",
        error:
          task.flow.warning.reason === "history_loop"
            ? "连续查找相同历史仍未推进，已停止空转。已有任务和成果保留；请补充关键资料或点击继续让 Bot 重新规划。"
            : "连续工具错误仍未解决，已停止重复尝试。请查看最近错误、补充要求或点击继续重新规划。",
      });
  }
  guidance(task) {
    return (
      "\n沟通要求：先用简短正文说明正在做什么；每完成阶段、遇到阻碍或需要授权时，说明已确认的事实、当前卡点和下一步，不要只调用工具而不对用户说话。使用现成网页、文件、网络工具完成它们能处理的操作，避免用终端重复做已能完成的网页查询。用户已给出后台网址时优先检查该地址；若需要登录，请使用安全表单。\n" +
      (task.flow?.warning
        ? task.flow.warning.reason === "history_loop"
          ? "执行器检测到反复历史搜索。当前用户目标和补充仍在请求里；不要继续重复相同查询。已有结果用 history_read 的 ref 回读；缺少关键资料就直接向用户说明，或依据已有证据推进。\n"
          : "执行器检测到连续工具错误。请解释阻碍、检查上一次错误并改变方案；不要原样重复失败操作或反复申请相同授权。\n"
        : "") +
      evidenceGuide(task.flow?.reads) +
      (task.flow?.publicationCheck
        ? "\n公开页核验已有差异清单：" +
          task.flow.publicationCheck.fields.join("、") +
          "。只处理列出的字段，不重读已通过的正文、重传相同图片或重复审核未改稿件；再次核验前必须有针对差异的修正或新证据。已有发布记录不是新文章发布许可。\n"
        : "") +
      (task.flow?.reads?.stall
        ? "\n执行器检测到重复读取且内容未变化（包括成功响应），不是新进展。现在必须调整：优先依据上方回执整理阶段结果，回读仅限确实未读的下一页，说明不能核实的项目；需要额外信息时 ask_user。不要重复整批网页、搜索或历史回读，也不要用终端重做同样的抓取。最终回复必须如实区分已完成与未完成，不能把缺失证据当作完成。\n"
        : "")
    );
  }
  reset(task) {
    return {
      ...task.flow,
      recent: [],
      warning: null,
      publicationCheck: null,
      reads: task.flow?.reads
        ? { ...task.flow.reads, recent: [], freshStreak: 0, stall: null }
        : undefined,
    };
  }
  round(task, bot) {
    if (task.steps < (task.stepLimit || bot.maxSteps)) return false;
    if (bot.autoContinue === false || task.source === "group-discussion")
      throw new Suspend("paused", {
        pauseReason: "step_limit",
        error: "达到本轮执行步数上限，可点击继续开启下一轮。",
      });
    const limit = bot.maxAutoRounds ?? 10;
    if ((task.autoRounds || 0) >= limit)
      throw new Suspend("paused", {
        pauseReason: "auto_budget",
        error: `已自动续接 ${limit} 轮，达到本任务的自动执行预算。请查看进展后继续；可在 Bot 设置中调整自动续接上限。`,
      });
    this.store.patch("tasks", task.id, {
      autoRounds: (task.autoRounds || 0) + 1,
      stepLimit: task.steps + bot.maxSteps,
      pauseReason: null,
    });
    this.notify(
      task,
      `本轮 ${bot.maxSteps} 个模型步骤已结束，任务尚未完成，正在自动续接。已有上下文、成果和授权范围继续保留。`,
      `round:${task.steps}`,
    );
    throw new Suspend("queued", { nextRunAt: Date.now() + 100 });
  }
  waiting(task) {
    if (task.status === "waiting_approval") {
      const pending = this.store
        .all("approvals")
        .filter((a) => a.taskId === task.id && a.status === "pending");
      if (pending.length)
        this.notify(
          task,
          `下一步需要你${pending[0].type === "credential" ? "通过安全表单提供登录信息" : `批准${label(pending[0].name)}`}。目前正在等待；处理后会接着本任务执行。`,
          `approval:${pending.map((a) => a.id).join(":")}`,
        );
    }
  }
}
