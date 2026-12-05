import React, { useEffect, useRef, useState } from "react";
import {
  Clock3,
  Plus,
  X,
  Monitor,
  Globe2,
  FolderOpen,
  FileText,
  RefreshCw,
  Settings2,
  Trash2,
  ChevronRight,
  Plug,
} from "lucide-react";
import { Avatar } from "./avatars";
import { api, artifactUrl, attachmentUrl } from "./api";
import { BotLibraryPanel } from "./bot-library";
import { scheduleLabel } from "../shared/schedules.mjs";
import {
  panelSchedules,
  scheduleState,
  panelConnections,
} from "../shared/bot-panel.mjs";
import "./bot-details.css";

const fmt = (date, timeZone) =>
  date
    ? new Date(date).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        ...(timeZone ? { timeZone } : {}),
      })
    : "—";
const originName = (state, key) =>
  key?.startsWith("group:")
    ? state.groups.find((g) => `group:${g.id}` === key)?.name || "已删除群聊"
    : state.bots.find((b) => `bot:${b.id}` === key)?.name || "已删除 Bot";

export function BotDetails({
  state,
  bot,
  group,
  conversation,
  tasks,
  tabs,
  workspace,
  renderTask,
  media,
  onClose,
  onSchedule,
  onWebhook,
  onTask,
  onBrowser,
  onDirectory,
  onPreview,
  onConnections,
  onView,
  mutate,
  reload,
}) {
  const [tab, setTab] = useState("activity");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState(null);
  const [allTasks, setAllTasks] = useState(false);
  const schedules = panelSchedules(state.schedules, conversation, bot?.id);
  const connections = panelConnections(state, bot, group);
  const cloud = state.runtime.executionMode === "cloud";
  useEffect(() => {
    const escape = (event) => {
      if (
        event.key === "Escape" &&
        !document.querySelector('[role="dialog"], .browser-panel')
      )
        onClose();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [onClose]);
  const changeSchedule = async (s) => {
    setBusy(s.id);
    setError("");
    try {
      await mutate(`schedules/${s.id}/toggle`, { enabled: !s.enabled });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  };
  return (
    <aside
      className="activity-panel bot-details"
      aria-label={group ? "群聊详情" : "Bot 详情"}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <header className="bot-details-heading">
        <Avatar bot={bot} group={group} size="tiny" />
        <div>
          <strong>{group?.name || bot?.name}</strong>
          <small>{group ? "群聊工作与资料" : bot?.role}</small>
        </div>
        <button className="icon-button" aria-label="收起详情" onClick={onClose}>
          <X size={16} />
        </button>
      </header>
      <div className="panel-tabs" role="tablist" aria-label="详情内容">
        <button
          role="tab"
          aria-selected={tab === "activity"}
          className={tab === "activity" ? "active" : ""}
          onClick={() => setTab("activity")}
        >
          动态
        </button>
        <button
          role="tab"
          aria-selected={tab === "library"}
          className={tab === "library" ? "active" : ""}
          onClick={() => setTab("library")}
        >
          资料库
        </button>
      </div>
      {tab === "activity" ? (
        <div role="tabpanel" aria-label="动态">
          <section className="detail-section" aria-label="即将进行的计划">
            <div className="detail-section-heading">
              <h3>即将进行</h3>
              <button
                className="icon-button"
                aria-label="为当前会话添加计划"
                onClick={() => onSchedule()}
              >
                <Plus size={16} />
              </button>
            </div>
            {!schedules.length && (
              <p className="detail-muted">
                还没有计划。可安排定时执行，或在收到事件时开工。
              </p>
            )}
            {schedules.map((s) => (
              <article className="detail-schedule" key={s.id}>
                <div className="detail-schedule-top">
                  <Clock3 size={17} />
                  <button
                    className="detail-schedule-title"
                    aria-label={`编辑计划 ${s.name}`}
                    onClick={() => onSchedule(s)}
                  >
                    <strong>{s.name}</strong>
                    <small>{scheduleLabel(s)}</small>
                  </button>
                  <button
                    className="schedule-toggle"
                    role="switch"
                    aria-checked={!!s.enabled}
                    aria-label={`${s.enabled ? "暂停" : "启用"}计划 ${s.name}`}
                    disabled={!!busy}
                    onClick={() => changeSchedule(s)}
                  >
                    <span />
                  </button>
                </div>
                <div className="detail-schedule-meta">
                  <span>
                    {scheduleState(s)}
                    {s.enabled && s.nextRunAt
                      ? ` · 下次 ${fmt(s.nextRunAt, s.timeZone)}`
                      : ""}
                  </span>
                  <span>
                    执行：
                    {s.botId
                      ? state.bots.find((b) => b.id === s.botId)?.name ||
                        "Bot 已删除"
                      : originName(state, s.conversationId)}
                  </span>
                  {s.scopeConversationId &&
                    s.scopeConversationId !== conversation && (
                      <span>
                        来源：{originName(state, s.scopeConversationId)}
                      </span>
                    )}
                  {s.siteOrigin && <span>{s.siteOrigin}</span>}
                  {s.lastError && (
                    <span className="detail-error">{s.lastError}</span>
                  )}
                  {s.lastEventAt && (
                    <span>最近事件 {fmt(s.lastEventAt, s.timeZone)}</span>
                  )}
                </div>
                <div className="detail-row-actions">
                  {s.kind === "webhook" && (
                    <button onClick={() => onWebhook(s)}>连接事件</button>
                  )}
                  {s.lastTaskId && (
                    <button onClick={() => onTask(s.lastTaskId)}>
                      最近执行
                    </button>
                  )}
                  <button
                    aria-label={`删除计划 ${s.name}`}
                    onClick={() => setDeleting(s)}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </article>
            ))}
            {error && (
              <p className="detail-error" role="alert">
                {error}
              </p>
            )}
            {deleting && (
              <div
                className="detail-delete"
                role="alertdialog"
                aria-label="删除计划确认"
              >
                <strong>删除「{deleting.name}」？</strong>
                <p>
                  停止未来触发，保留成果。已开始的任务仍会运行，可在任务详情中暂停或取消。
                </p>
                <button
                  disabled={!!busy}
                  onClick={async () => {
                    setBusy(deleting.id);
                    setError("");
                    try {
                      await api(
                        `schedules/${deleting.id}`,
                        undefined,
                        "DELETE",
                      );
                      await reload();
                      setDeleting(null);
                    } catch (e) {
                      setError(e.message);
                    } finally {
                      setBusy("");
                    }
                  }}
                >
                  确认删除计划
                </button>
                <button disabled={!!busy} onClick={() => setDeleting(null)}>
                  取消
                </button>
              </div>
            )}
            <p className="detail-footnote">
              {cloud
                ? "由云端执行器运行。"
                : "需电脑保持运行；关闭窗口可留在托盘，彻底退出后停止执行。"}
            </p>
            <button className="detail-link" onClick={() => onView("schedules")}>
              管理全部计划
              <ChevronRight size={14} />
            </button>
          </section>
          <section className="detail-section" aria-label="当前工作">
            <div className="detail-section-heading">
              <h3>
                当前工作 <small>{tasks.length}</small>
              </h3>
            </div>
            {tasks.length ? (
              tasks.slice(0, allTasks ? 18 : 3).map(renderTask)
            ) : (
              <p className="detail-muted">还没有任务，发消息就能开始。</p>
            )}
            {tasks.length > 3 && (
              <button
                className="detail-link"
                onClick={() => setAllTasks(!allTasks)}
              >
                {allTasks ? "收起工作列表" : "展开工作列表"}
              </button>
            )}
            {allTasks && tasks.length > 18 && (
              <button className="detail-link" onClick={() => onView("tasks")}>
                更多任务在任务中心查看
              </button>
            )}
          </section>
          <section className="detail-section" aria-label="Bot 的电脑">
            <div className="detail-section-heading">
              <h3>电脑</h3>
              <Monitor size={16} />
            </div>
            <div className="detail-computer">
              <strong>{cloud ? "云端执行器" : "本地执行器"}</strong>
              <p>{workspace?.name || "默认工作区"}</p>
              <code>
                {workspace
                  ? workspace.directory || "尚未设置目录"
                  : state.settings.workspace || "尚未设置目录"}
              </code>
              {workspace?.error && (
                <p className="detail-error">{workspace.error}</p>
              )}
              <span>
                {state.runtime.desktopAvailable
                  ? "桌面工具可用 · 按任务权限执行"
                  : "桌面工具不可用"}
              </span>
              <small>
                浏览器按任务隔离；桌面和终端使用{cloud ? "服务器" : "当前电脑"}
                资源。
              </small>
              <button className="detail-link" onClick={onBrowser}>
                <Globe2 size={15} />
                浏览器预览{tabs.length ? ` · ${tabs.length} 个网页` : ""}
                <ChevronRight size={14} />
              </button>
              <button className="detail-link" onClick={onDirectory}>
                <FolderOpen size={15} />
                管理工作目录
                <ChevronRight size={14} />
              </button>
              {workspace && (
                <button
                  className="detail-link"
                  disabled={!workspace.configured || !!workspace.error}
                  onClick={onPreview}
                >
                  <FileText size={15} />
                  本地 HTML 预览
                  <ChevronRight size={14} />
                </button>
              )}
            </div>
          </section>
          <section className="detail-section" aria-label="可用服务">
            <div className="detail-section-heading">
              <h3>服务连接</h3>
              <Plug size={16} />
            </div>
            {connections.map((c) => (
              <div className="detail-connection" key={c.id}>
                <strong>
                  {c.name}
                  <small>{c.type}</small>
                </strong>
                <span>{c.status}</span>
                {c.testedAt && (
                  <small>
                    {fmt(c.testedAt)} · {c.toolCount} 个工具（非实时在线状态）
                  </small>
                )}
                {c.origin && <small>{c.origin}</small>}
                {group && <small>使用者：{c.members.join("、")}</small>}
              </div>
            ))}
            {!connections.length && (
              <p className="detail-muted">
                尚未分配外部服务。邮件或聊天提醒需要先连接对应服务。
              </p>
            )}
            <button className="detail-link" onClick={onConnections}>
              <Settings2 size={15} />
              管理服务连接
              <ChevronRight size={14} />
            </button>
          </section>
        </div>
      ) : (
        <div role="tabpanel" aria-label="资料库">
          <ConversationLibrary
            key={conversation}
            state={state}
            bot={bot}
            group={group}
            conversation={conversation}
            tasks={tasks}
            onView={onView}
            media={media}
          />
        </div>
      )}
    </aside>
  );
}

function ConversationLibrary({
  state,
  bot,
  group,
  conversation,
  tasks,
  onView,
  media,
}) {
  const [kind, setKind] = useState("files"),
    [taskId, setTaskId] = useState("");
  const [input, setInput] = useState(""),
    [query, setQuery] = useState("");
  const [loadedPage, setPage] = useState(null),
    [loadedDetail, setDetail] = useState(null);
  const scopeKey = JSON.stringify([conversation, kind, taskId, query]);
  const page = loadedPage?._scopeKey === scopeKey ? loadedPage : null;
  const detail = loadedDetail?._scopeKey === scopeKey ? loadedDetail : null;
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const request = useRef(0);
  const load = async (extra = {}, append = false) => {
    const seq = ++request.current;
    setBusy(true);
    setError("");
    if (!append) {
      if (extra.id) setDetail(null);
      else {
        setPage(null);
        setDetail(null);
      }
    }
    try {
      const response = await api(
        `panel-library?${new URLSearchParams({ conversationId: conversation, kind, taskId, query, ...extra })}`,
      );
      if (request.current !== seq) return;
      const data = { ...response, _scopeKey: scopeKey };
      if (extra.id)
        setDetail((old) =>
          append && old?._scopeKey === scopeKey && old?.id === data.id
            ? { ...data, content: old.content + data.content }
            : data,
        );
      else
        setPage((old) =>
          append && old?._scopeKey === scopeKey
            ? { ...data, items: [...old.items, ...data.items] }
            : data,
        );
    } catch (e) {
      if (request.current === seq) setError(e.message);
    } finally {
      if (request.current === seq) setBusy(false);
    }
  };
  useEffect(() => {
    setPage(null);
    setDetail(null);
    setBusy(false);
    if (kind !== "archive") void load();
    return () => {
      request.current++;
    };
  }, [kind, taskId, query, conversation]);
  return (
    <section className="detail-library" aria-label="会话资料库">
      <label>
        资料类型
        <select
          aria-label="资料类型"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
            setInput("");
            setQuery("");
          }}
        >
          <option value="files">成果与附件</option>
          <option value="memories">记忆</option>
          <option value="skills">技能</option>
          {!group && <option value="archive">Bot 个人档案 · 跨会话</option>}
        </select>
      </label>
      {kind === "archive" ? (
        <BotLibraryPanel
          key={bot.id}
          state={state}
          fixedBotId={bot.id}
          compact
        />
      ) : (
        <>
          <label>
            资料范围
            <select
              aria-label="资料范围"
              value={taskId}
              onChange={(e) => setTaskId(e.target.value)}
            >
              <option value="">
                当前会话{kind === "files" ? " · 全部历史" : " · 通用及会话要求"}
              </option>
              {tasks.map((t) => (
                <option value={t.id} key={t.id}>
                  {t.goal.slice(0, 55)}
                </option>
              ))}
            </select>
          </label>
          <form
            className="detail-search"
            onSubmit={(e) => {
              e.preventDefault();
              if (input === query) load();
              else setQuery(input);
            }}
          >
            <input
              aria-label="搜索会话资料"
              value={input}
              placeholder="搜索资料"
              onChange={(e) => setInput(e.target.value)}
            />
            <button disabled={busy}>搜索</button>
            <button
              type="button"
              disabled={busy}
              aria-label="刷新资料"
              onClick={() => load()}
            >
              <RefreshCw size={14} />
            </button>
          </form>
          {kind !== "files" && (
            <p className="detail-footnote">
              仅显示适用于所选范围的内容；网站、任务专属资料请选择对应任务。查看资料不会改变当前任务背景。
            </p>
          )}
          {page?.context?.siteOrigin && (
            <p className="detail-footnote">网站：{page.context.siteOrigin}</p>
          )}
          {kind === "files" && !taskId && media}
          {error && (
            <p role="alert" className="detail-error">
              {error}
            </p>
          )}
          {detail ? (
            <div className="detail-library-content">
              <button
                onClick={() => {
                  request.current++;
                  setDetail(null);
                  setBusy(false);
                }}
              >
                返回资料列表
              </button>
              <h4>{detail.title}</h4>
              <pre>{detail.content}</pre>
              {detail.nextOffset !== null && (
                <button
                  disabled={busy}
                  onClick={() =>
                    load({ id: detail.id, offset: detail.nextOffset }, true)
                  }
                >
                  继续读取
                </button>
              )}
            </div>
          ) : (
            <>
              {page?.items.map((item) => (
                <article
                  className="detail-library-item"
                  key={`${item.recordKind || kind}:${item.id}`}
                >
                  {kind === "files" ? (
                    <>
                      <a
                        href={
                          item.recordKind === "uploads"
                            ? attachmentUrl(item.id)
                            : artifactUrl(item.id)
                        }
                        target="_blank"
                        rel="noreferrer"
                      >
                        <FileText size={16} />
                        <strong>{item.name || item.title || "文件"}</strong>
                      </a>
                      <small>
                        {item.recordKind === "uploads"
                          ? "用户附件"
                          : "工作成果"}{" "}
                        · {fmt(item.createdAt)}
                      </small>
                      <small>
                        {originName(state, item.conversationId)}
                        {item.siteOrigin ? ` · ${item.siteOrigin}` : ""}
                      </small>
                      {item.goal && <small>{item.goal}</small>}
                    </>
                  ) : (
                    <>
                      <strong>{item.title}</strong>
                      <small>
                        {item.scope === "global"
                          ? "通用共享"
                          : item.scope.startsWith("bot:")
                            ? "Bot 专属"
                            : item.scope.startsWith("task:")
                              ? "任务专属"
                              : item.scope.startsWith("group:")
                                ? "群聊专属"
                                : "网站专属"}
                      </small>
                      {item.siteOrigin && <small>{item.siteOrigin}</small>}
                      <p>{item.content}</p>
                      <button
                        disabled={busy}
                        onClick={() => load({ id: item.id })}
                      >
                        查看完整内容
                      </button>
                    </>
                  )}
                </article>
              ))}
              {page && !page.items.length && (
                <p className="detail-muted">
                  {query ? "没有找到匹配资料。" : "所选范围还没有这类资料。"}
                </p>
              )}
              {page?.next && (
                <button
                  className="detail-link"
                  disabled={busy}
                  onClick={() => load({ before: page.next }, true)}
                >
                  加载更多资料
                </button>
              )}
            </>
          )}
          {busy && <p role="status">正在读取资料…</p>}
          {kind !== "files" && (
            <button className="detail-link" onClick={() => onView(kind)}>
              管理{kind === "skills" ? "技能" : "记忆"}
              <ChevronRight size={14} />
            </button>
          )}
        </>
      )}
    </section>
  );
}
