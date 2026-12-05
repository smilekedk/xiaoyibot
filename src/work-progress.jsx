import React, { useState, useEffect, useRef, useId } from "react";
import { ArrowRight, ChevronDown, EyeOff, ListTodo } from "lucide-react";
import { Avatar } from "./avatars";
import { api } from "./api";
import { taskIsWorking } from "../shared/conversation-activity.mjs";

const TOOL_LABELS = {
  bot_recall: "正在回忆自己的工作记录",
  web_inspect: "正在检查网页状态与结构",
  browser_preview_html: "正在预览工作区 HTML",
  web_search: "正在搜索网络",
  send_task_message: "正在给同事发消息",
  submit_work: "正在交回阶段成果",
  report_runtime_issue: "正在记录运行问题",
  web_read: "正在读取网页",
  history_search: "正在查找任务历史",
  history_read: "正在回读原始记录",
  context_checkpoint: "正在保存工作笔记",
  browser_open: "正在打开网站",
  browser_read: "正在阅读网页",
  browser_click: "正在操作网页",
  browser_fill: "正在填写网页",
  browser_upload: "正在上传文件",
  file_read: "正在读取文件",
  file_write: "正在保存文件",
  media_generate: "正在提交生成请求",
  wait_for_media: "正在等待生成成果",
  delegate_task: "正在分派任务",
  list_delegated_tasks: "正在查看成员任务",
  control_delegated_task: "正在调整成员任务",
  spawn_agent: "正在创建临时 Agent",
  create_bot: "正在创建团队成员",
  clone_bot: "正在复制能力到本工作区",
  add_bot_to_group: "正在邀请 Bot 入群",
  list_groups: "正在查看协作群",
  create_group: "正在组建协作群",
  dissolve_group: "正在撤销已结束的群聊",
  wait_for_tasks: "正在收取协作结果",
  read_agent_result: "正在读取交付结果",
  browser_action: "正在操作网页",
  browser_fill_from_file: "正在按稿件文件填写网页",
  browser_select_uploaded_image: "正在选择本次上传的配图",
  web_verify_publication: "正在核对已发布正文和封面",
  request_content_review: "正在送交独立审核",
  submit_content_review: "正在交回版本审核结论",
  http_request: "正在访问网络接口",
  terminal_run: "正在运行终端命令",
  desktop_windows: "正在查看电脑窗口",
  desktop_action: "正在操作电脑",
  desktop_inspect: "正在查看电脑界面",
  desktop_click: "正在操作电脑",
  desktop_screenshot: "正在获取电脑画面",
  file_list: "正在查看文件目录",
  file_copy: "正在复制文件",
  file_move: "正在移动文件",
  file_delete: "正在删除文件",
  mcp_call: "正在调用 MCP 服务",
};
export function TaskActivity({ task, state, withTime = true }) {
  const [clock, setClock] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 10000);
    return () => clearInterval(timer);
  }, []);
  let label =
    {
      queued: "排队中",
      paused: "已暂停",
      waiting_children: "等待协作",
      waiting_approval: "等待授权",
      waiting_user: "等待你补充",
      waiting_media: "等待生成成果",
      waiting_lock: "等待资源",
      needs_attention: "等待核对",
      completed: "已完成",
      failed: "执行失败",
      cancelled: "已取消",
    }[task.status] || "正在请求模型";
  if (task.status === "paused" && task.pauseReason === "handoff")
    label = "等待主 Bot 安排";
  if (task.status === "waiting_lock" && task.blockedByTaskId)
    label = "同站点已有工作，等待原任务交接";
  if (task.status === "running")
    label =
      task.activity?.phase === "tool"
        ? TOOL_LABELS[task.activity.tool] || `正在使用 ${task.activity.tool}`
        : task.activity?.phase === "tool_error"
          ? "正在处理工具错误"
          : "正在请求模型";
  if (task.status === "waiting_children") {
    const pending = (task.waitingChildren || [])
      .map((id) => state.tasks.find((t) => t.id === id))
      .filter(
        (t) => t && !["completed", "failed", "cancelled"].includes(t.status),
      );
    const names = [
      ...new Set(
        pending.map(
          (t) =>
            state.bots.find((b) => b.id === t.botId)?.name ||
            t.agent?.name ||
            "助手",
        ),
      ),
    ];
    if (names.length)
      label = `等待 ${names.slice(0, 2).join("、")}${names.length > 2 ? ` 等 ${names.length} 位` : ""} 交回`;
  }
  if (task.status === "queued" && task.nextRunAt > clock)
    label = "等待自动重试";
  const seconds = Math.max(
    0,
    Math.floor(
      ((["completed", "failed", "cancelled"].includes(task.status)
        ? Date.parse(task.finishedAt || task.updatedAt)
        : clock) -
        Date.parse(task.startedAt || task.createdAt)) /
        1000,
    ),
  );
  const elapsed =
    seconds < 60
      ? `${seconds} 秒`
      : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return (
    <span className="task-activity" title={`${label} · 任务历时 ${elapsed}`}>
      <span>{label}</span>
      {withTime && <small> · 历时 {elapsed}（含等待）</small>}
    </span>
  );
}
const actorFor = (state, id) =>
  state.bots.find((b) => b.id === id) ||
  (state.agents || []).find((a) => a.id === id);

export function WorkProgress({
  tasks,
  state,
  conversation,
  statusLabels,
  onTask,
  onConversation,
  hidden,
  onHide,
  hasMessages,
}) {
  const [expanded, setExpanded] = useState(false);
  const [tab, setTab] = useState("tasks");
  const [page, setPage] = useState({ items: [], hasMore: false });
  const [loading, setLoading] = useState(false);
  const [olderLoading, setOlderLoading] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [loadedRevision, setLoadedRevision] = useState(null);
  const olderBusy = useRef(false),
    generation = useRef(0),
    toggle = useRef(null),
    logBody = useRef(null),
    bodyId = useId();
  useEffect(() => {
    if (hidden) setExpanded(false);
  }, [hidden]);
  const revision = tasks
    .map((task) => `${task.id}:${task.flow?.noticeAt || ""}`)
    .join("|");
  const merge = (a, b) =>
    [...new Map([...a, ...b].map((m) => [m.id, m])).values()].sort(
      (a, b) => b.seq - a.seq,
    );
  const endpoint = `messages?paginated=1&channel=progress&limit=40&conversation=${encodeURIComponent(conversation)}`;
  useEffect(() => {
    if (!expanded || hidden || tab !== "logs") return;
    const current = ++generation.current;
    setLoading(true);
    setError("");
    setOlderLoading(false);
    olderBusy.current = false;
    api(endpoint)
      .then((next) => {
        if (current !== generation.current) return;
        if (logBody.current) logBody.current.scrollTop = 0;
        setPage({ ...next, items: merge([], next.items) });
        setLoadedRevision(revision);
        setError("");
      })
      .catch((e) => {
        if (current === generation.current) setError(e.message);
      })
      .finally(() => {
        if (current === generation.current) setLoading(false);
      });
    return () => {
      generation.current++;
    };
    // Keep the reader's position and cursor stable while new events arrive.
    // Reopening or explicitly refreshing starts a new contiguous snapshot.
  }, [endpoint, expanded, hidden, tab, retry]);
  const loadOlder = async () => {
    if (loading || olderBusy.current || !page.hasMore) return;
    const current = generation.current;
    olderBusy.current = true;
    setOlderLoading(true);
    try {
      const next = await api(`${endpoint}&before=${page.beforeCursor}`);
      if (current !== generation.current) return;
      setPage((previous) => ({
        ...next,
        items: merge(previous.items, next.items),
      }));
      setError("");
    } catch (e) {
      if (current === generation.current) setError(e.message);
    } finally {
      if (current === generation.current) {
        olderBusy.current = false;
        setOlderLoading(false);
      }
    }
  };
  const visible = tasks.filter(
    (t) => !["completed", "cancelled"].includes(t.status),
  );
  // A Bot may be working in a group while its private chat is open. Show its
  // assignment and a link, without merging any other conversation's messages.
  const elsewhere = conversation.startsWith("bot:")
    ? state.tasks.filter(
        (t) =>
          t.botId === conversation.slice(4) &&
          !visible.some((v) => v.id === t.id) &&
          !["completed", "cancelled", "failed"].includes(t.status),
      )
    : [];
  const rows = [...visible, ...elsewhere];
  if (hidden || (!rows.length && !tasks.length && !hasMessages)) return null;
  const primary = rows[0];
  const primaryActor =
    primary && (actorFor(state, primary.botId) || primary.agent);
  return (
    <section className="work-progress" aria-label="协作工作进度">
      <div className="work-progress-heading">
        <button
          ref={toggle}
          className="work-progress-toggle"
          aria-label={expanded ? "收起工作进度" : "展开工作进度"}
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded(!expanded)}
        >
          <ListTodo size={15} />
          <strong>
            {rows.length ? `工作进度 · ${rows.length} 项` : "工作记录"}
          </strong>
          <span className="work-progress-summary">
            {primary ? (
              <>
                {primaryActor?.name || "Bot"} ·{" "}
                <TaskActivity task={primary} state={state} withTime={false} />
              </>
            ) : (
              "展开查看执行记录"
            )}
          </span>
          <ChevronDown size={14} className={expanded ? "expanded" : ""} />
        </button>
        <button
          className="work-progress-hide"
          aria-label="隐藏工作进度"
          title="隐藏工作进度"
          onClick={onHide}
        >
          <EyeOff size={15} />
        </button>
      </div>
      {expanded && (
        <div
          id={bodyId}
          className="work-progress-panel"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setExpanded(false);
              toggle.current?.focus();
            }
          }}
        >
          <div
            className="work-progress-tabs"
            role="group"
            aria-label="工作进度视图"
          >
            <button
              aria-pressed={tab === "tasks"}
              onClick={() => setTab("tasks")}
            >
              当前任务{rows.length ? ` ${rows.length}` : ""}
            </button>
            <button
              aria-pressed={tab === "logs"}
              onClick={() => setTab("logs")}
            >
              执行记录
            </button>
          </div>
          <div className="work-progress-body" ref={logBody}>
            {tab === "tasks" && !rows.length && (
              <p className="work-progress-empty">
                当前没有进行中的任务，历史进展可在执行记录中查看。
              </p>
            )}
            {tab === "tasks" &&
              rows.map((task) => {
                const actor = actorFor(state, task.botId) || task.agent;
                const external = elsewhere.includes(task);
                const source =
                  state.groups.find(
                    (g) => `group:${g.id}` === task.conversationId,
                  )?.name || "其他会话";
                return (
                  <div
                    className={`work-progress-row ${task.status}`}
                    key={task.id}
                    data-task-id={task.id}
                  >
                    <Avatar
                      bot={actor}
                      size={28}
                      working={taskIsWorking(task)}
                    />
                    <div className="work-progress-copy">
                      <div>
                        <strong>{actor?.name || "Bot"}</strong>
                        {task.agent && <small>临时 Agent</small>}
                        {task.source === "group-discussion" && (
                          <small>群聊回应</small>
                        )}
                        <span className="work-progress-status">
                          <TaskActivity task={task} state={state} />
                        </span>
                      </div>
                      <p title={task.goal}>{task.goal}</p>
                      {external && (
                        <button
                          className="work-source"
                          onClick={() => onConversation(task.conversationId)}
                        >
                          在「{source}」工作 <ArrowRight size={12} />
                        </button>
                      )}
                    </div>
                    <button
                      className="work-detail"
                      onClick={() => onTask(task.id)}
                      aria-label={`查看 ${actor?.name || "Bot"} 的任务详情`}
                    >
                      详情
                    </button>
                  </div>
                );
              })}
            {tab === "logs" && (
              <>
                {loadedRevision !== null && !loading && (
                  <button
                    className="work-expand"
                    onClick={() => setRetry((n) => n + 1)}
                  >
                    {loadedRevision !== revision
                      ? "有新进展 · 更新记录"
                      : "更新记录"}
                  </button>
                )}
                {error && (
                  <p className="work-progress-error" role="alert">
                    {error}{" "}
                    <button onClick={() => setRetry((n) => n + 1)}>
                      重新加载
                    </button>
                  </p>
                )}
                {loading && !page.items.length && (
                  <p className="work-progress-empty">正在加载执行记录…</p>
                )}
                {!loading && !error && !page.items.length && (
                  <p className="work-progress-empty">
                    当前会话还没有执行记录。
                  </p>
                )}
                {page.items.map((message) => (
                  <div className="work-progress-log" key={message.id}>
                    <time dateTime={message.createdAt}>
                      {new Date(message.createdAt).toLocaleString("zh-CN", {
                        month: "numeric",
                        day: "numeric",
                        hour: "2-digit",
                        minute: "2-digit",
                        second: "2-digit",
                        hour12: false,
                      })}
                    </time>
                    <WorkNotice
                      message={message}
                      onTask={onTask}
                      statusLabels={statusLabels}
                    />
                  </div>
                ))}
                {page.hasMore && (
                  <button
                    className="work-expand"
                    disabled={loading || olderLoading}
                    onClick={loadOlder}
                  >
                    {olderLoading ? "正在加载…" : "加载更早进展"}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export function WorkNotice({ message, onTask, statusLabels }) {
  const handoff = message.handoff;
  return (
    <div
      className={`work-notice ${message.taskStatus || ""}`}
      data-stage={handoff?.stage}
    >
      <div className="work-notice-actors">
        {handoff ? (
          <>
            <Avatar bot={handoff.from} size={22} />
            <ArrowRight size={12} />
            <Avatar bot={handoff.to} size={22} />
          </>
        ) : (
          <Avatar bot={message.actor} size={24} />
        )}
      </div>
      <div className="work-notice-copy">
        {message.progress && (
          <small>执行进展 · {message.actor?.name || "Bot"}</small>
        )}
        <span>{message.content}</span>
        {message.goal && <p title={message.goal}>{message.goal}</p>}
        {handoff?.status && handoff.stage !== "assigned" && (
          <small>
            {statusLabels[handoff.status] || handoff.status}
            {handoff.artifactCount > 0
              ? ` · ${handoff.artifactCount} 个交付文件`
              : ""}
          </small>
        )}
      </div>
      {message.taskId && (
        <button className="work-detail" onClick={() => onTask(message.taskId)}>
          查看
        </button>
      )}
    </div>
  );
}
