import React, {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
} from "react";
import { createRoot } from "react-dom/client";
import { WorkCapabilitiesEditor } from "./work-capabilities";
import { lazyPanel } from "./lazy-panel";
const Markdown = lazyPanel(() => import("./message-markdown"));
import {
  ArrowUp,
  ArrowUpRight,
  Bot,
  Brain,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Clock3,
  Code2,
  Download,
  Ellipsis,
  FileText,
  FolderOpen,
  Globe2,
  History,
  Layers3,
  ListTodo,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pause,
  Paperclip,
  Play,
  Plus,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Users,
  Workflow,
  X,
  Zap,
} from "lucide-react";
import { api, connect, events, artifactUrl, uploadFile } from "./api";
import { ChatAttachments } from "./chat-attachments";
import { MAX_FILE_BYTES, MAX_ATTACHMENTS } from "../shared/attachments.mjs";
import { Avatar, AvatarPicker } from "./avatars";
import { BotWelcome } from "./bot-welcome";
import { GroupIconPicker } from "./group-icons";
import { WorkspaceForm, WorkspaceOnboarding } from "./workspace";
import { CloneBotForm } from "./bot-workspaces";
import { WorkspaceHtmlPreview } from "./workspace-html";
import { CredentialForm } from "./credential-form";
import { ApprovalExplanation } from "./approval-explanation";
import { modelOutput, outputMode } from "../shared/output-limits.mjs";
import { contextMode, contextBudget } from "../shared/context-limits.mjs";
import {
  BOT_PRESETS,
  DEFAULT_BOT_PRESET,
  matchingPreset,
} from "../shared/bot-presets.mjs";
import {
  DEFAULT_AVATAR_STYLE,
  DEFAULT_AVATAR_COLOR,
} from "../shared/avatars.mjs";
import "./style.css";
import "./composer.css";
import "./capabilities.css";
import { Sidebar } from "./sidebar";
import { useConversationRead } from "./conversation-read";
import { useCompletionSound, playCompletionSound } from "./completion-sound";
import {
  botIsWorking,
  taskIsWorking,
} from "../shared/conversation-activity.mjs";
const MediaSettings = lazyPanel(
  () => import("./media-settings"),
  "MediaSettings",
);
const MediaJobs = lazyPanel(() => import("./media-settings"), "MediaJobs");
const AgentModelSettings = lazyPanel(
  () => import("./agent-model-settings"),
  "AgentModelSettings",
);
const ExecutionSettings = lazyPanel(
  () => import("./execution-settings"),
  "ExecutionSettings",
);
import { OPERATION_POLICIES } from "../shared/operation-policy.mjs";
import { conversationTasks } from "../shared/collaboration.mjs";
import { MAX_GROUP_MEMBERS } from "../shared/groups.mjs";
import { scheduleState } from "../shared/bot-panel.mjs";
import { WorkProgress, WorkNotice } from "./work-progress";
const BotDetails = lazyPanel(() => import("./bot-details"), "BotDetails");
const BrowserPanel = lazyPanel(() => import("./browser-panel"), "BrowserPanel");
const RuntimeIssueLog = lazyPanel(
  () => import("./runtime-issues"),
  "RuntimeIssueLog",
);
const WebsiteSettings = lazyPanel(
  () => import("./website-settings"),
  "WebsiteSettings",
);
const BotLibraryPanel = lazyPanel(
  () => import("./bot-library"),
  "BotLibraryPanel",
);
const MaintenanceDialog = lazyPanel(
  () => import("./maintenance"),
  "MaintenanceDialog",
);
import { ModelReasoning } from "./model-reasoning";
const UsagePage = lazyPanel(() => import("./usage"), "UsagePage");
const StorageSettings = lazyPanel(
  () => import("./storage-settings"),
  "StorageSettings",
);
const AccessControl = lazyPanel(
  () => import("./capabilities"),
  "AccessControl",
);
const BotCapabilities = lazyPanel(
  () => import("./capabilities"),
  "BotCapabilities",
);
const McpSettings = lazyPanel(() => import("./capabilities"), "McpSettings");
import {
  WEEKDAYS,
  zonedInput,
  zonedTimestamp,
  scheduleLabel,
} from "../shared/schedules.mjs";

const STATUS = {
  queued: "排队中",
  running: "正在执行",
  paused: "已暂停",
  waiting_children: "等待协作",
  waiting_media: "等待生成成果",
  waiting_approval: "等待授权",
  waiting_user: "需要你协助",
  waiting_lock: "等待资源",
  needs_attention: "需要核对",
  completed: "已完成",
  failed: "执行失败",
  cancelled: "已取消",
};
const ACTIVE = [
  "queued",
  "running",
  "waiting_children",
  "waiting_lock",
  "waiting_media",
];
const actorFor = (state, id) =>
  state.bots.find((bot) => bot.id === id) ||
  (state.agents || []).find((agent) => agent.id === id);
function AgentBadge({ task, state }) {
  if (!task.agent) return null;
  const agent = (state.agents || []).find((a) => a.id === task.botId);
  return (
    <span className="agent-badge">
      临时 Agent ·{" "}
      {agent?.status === "released"
        ? "已回收"
        : agent?.status === "releasing"
          ? "回收中"
          : "按任务创建"}
    </span>
  );
}
function AgentModel({ task, state, detail = false }) {
  if (!task.agent) return null;
  const route =
    actorFor(state, task.botId)?.modelRoute || task.agent.modelRoute;
  if (!route) return null;
  return (
    <div className={`agent-model-info ${detail ? "detail" : ""}`}>
      <span>
        {route.mode === "selected" ? "按任务选模" : "继承主 Bot"} ·{" "}
        {route.model}
      </span>
      {detail && (
        <>
          <span>API：{route.connectionName}</span>
          <p>{route.reason}</p>
        </>
      )}
    </div>
  );
}
const fmt = (value) =>
  value
    ? new Date(value).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";
function Status({ status, pauseReason }) {
  return (
    <span className={`status ${status}`}>
      {status === "running" && <Loader2 size={11} className="spin" />}
      {status === "paused" && pauseReason === "handoff"
        ? "等待主 Bot 安排"
        : STATUS[status] || status}
    </span>
  );
}
function Button({
  children,
  icon: Icon,
  secondary = false,
  danger = false,
  className = "",
  ...props
}) {
  return (
    <button
      className={`button ${secondary ? "secondary" : ""} ${danger ? "danger" : ""} ${className}`}
      {...props}
    >
      {Icon && <Icon size={15} />}
      {children}
    </button>
  );
}
function IconButton({ icon: Icon, title, ...props }) {
  return (
    <button className="icon-button" title={title} aria-label={title} {...props}>
      <Icon size={18} />
    </button>
  );
}
function Field({ label, hint, children, className = "" }) {
  const fieldId = React.useId();
  const control =
    React.isValidElement(children) &&
    ["input", "textarea", "select"].includes(children.type);
  return (
    <div className={`field ${className}`}>
      <label htmlFor={control ? fieldId : undefined}>{label}</label>
      {control
        ? React.cloneElement(children, {
            id: fieldId,
            "aria-describedby": hint ? `${fieldId}-hint` : undefined,
          })
        : children}
      {hint && <small id={`${fieldId}-hint`}>{hint}</small>}
    </div>
  );
}
function Modal({
  title,
  subtitle,
  onClose,
  children,
  wide = false,
  className = "",
}) {
  return (
    <div
      className="modal-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        className={`modal ${wide ? "wide" : ""} ${className}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="modal-heading">
          <div>
            <h2>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <IconButton icon={X} title="关闭" onClick={onClose} />
        </div>
        {children}
      </section>
    </div>
  );
}
function Empty({ icon: Icon = Layers3, title, detail, children }) {
  return (
    <div className="empty">
      <div className="empty-icon">
        <Icon size={25} />
      </div>
      <h3>{title}</h3>
      <p>{detail}</p>
      {children}
    </div>
  );
}

function App() {
  const [state, setState] = useState(null);
  const [view, setView] = useState("chat");
  const [conversation, setConversation] = useState("");
  const convRef = useRef("");
  const [messages, setMessages] = useState([]);
  const [historyInfo, setHistoryInfo] = useState(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const historyEpoch = useRef(0),
    historyRevision = useRef(null),
    historyBusy = useRef(false),
    scrollArea = useRef(null),
    prependScroll = useRef(null),
    followBottom = useRef(true);
  const mergeMessages = (previous, incoming, key) =>
    [
      ...new Map(
        [...previous.filter((m) => m.conversation === key), ...incoming].map(
          (m) => [m.id, m],
        ),
      ).values(),
    ].sort((a, b) => a.seq - b.seq);
  const loadEarlier = async () => {
    if (historyBusy.current || !historyInfo?.hasMore) return;
    const key = convRef.current,
      epoch = historyEpoch.current;
    historyBusy.current = true;
    setHistoryLoading(true);
    try {
      const page = await api(
        `messages?paginated=1&channel=chat&conversation=${encodeURIComponent(key)}&before=${historyInfo.beforeCursor}`,
      );
      if (key !== convRef.current || epoch !== historyEpoch.current) return;
      if (scrollArea.current)
        prependScroll.current = {
          height: scrollArea.current.scrollHeight,
          top: scrollArea.current.scrollTop,
        };
      setMessages((current) => mergeMessages(current, page.items, key));
      setHistoryInfo({
        ...page,
        items: undefined,
        conversation: key,
        olderLoaded: true,
      });
    } catch (error) {
      if (epoch === historyEpoch.current) notify(error.message);
    } finally {
      if (epoch === historyEpoch.current) {
        historyBusy.current = false;
        setHistoryLoading(false);
      }
    }
  };
  const [drafts, setDrafts] = useState({});
  const draft = drafts[conversation] || "";
  const setDraft = (value) =>
    setDrafts((current) => ({ ...current, [conversation]: value }));
  const [uploading, setUploading] = useState("");
  const uploadBusy = useRef(false);
  const fileInput = useRef(null);
  const composerInput = useRef(null);
  useEffect(() => {
    const node = composerInput.current;
    if (node) {
      node.style.height = "0px";
      node.style.height = `${Math.min(176, Math.max(44, node.scrollHeight))}px`;
    }
  }, [draft, conversation, view]);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const [target, setTarget] = useState("");
  const [mode, setMode] = useState("steer");
  const [steerTask, setSteerTask] = useState("");
  const [steerScope, setSteerScope] = useState("tree");
  const [taskBackground, setTaskBackground] = useState({});
  const [modal, setModal] = useState(null);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [connectionBusy, setConnectionBusy] = useState(false);
  const [toast, setToast] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(
    () => window.innerWidth > 1150,
  );
  const [taskDetail, setTaskDetail] = useState(null);
  useConversationRead({
    conversation,
    completion: state?.conversationCompletions?.[conversation],
    messages,
    enabled: view === "chat" && !modal && !taskDetail,
    scrollArea,
  });
  const [deferredCredentials, setDeferredCredentials] = useState([]);
  useCompletionSound(state);
  const bottom = useRef(null);
  const busyReload = useRef(false);
  const reloadPending = useRef(false);
  const messageRequest = useRef(0);
  const notify = useCallback((message) => {
    setToast(message);
    setTimeout(() => setToast(""), 4500);
  }, []);
  const reload = useCallback(async () => {
    reloadPending.current = true;
    if (busyReload.current) return;
    busyReload.current = true;
    try {
      do {
        reloadPending.current = false;
        const next = await api("state");
        if (historyRevision.current !== (next.settings.historyRevision || "")) {
          historyRevision.current = next.settings.historyRevision || "";
          historyEpoch.current++;
          setMessages([]);
          setHistoryInfo(null);
        }
        setState(next);
        setError("");
        if (
          !next.bots.some((b) => convRef.current === `bot:${b.id}`) &&
          !next.groups.some((g) => convRef.current === `group:${g.id}`)
        ) {
          convRef.current = next.bots.length ? `bot:${next.bots[0].id}` : "";
          setConversation(convRef.current);
          setMessages([]);
          setHistoryInfo(null);
        }
        const key = convRef.current;
        if (key) {
          const request = ++messageRequest.current;
          const list = await api(
            `messages?paginated=1&channel=chat&conversation=${encodeURIComponent(key)}`,
          );
          if (key === convRef.current && request === messageRequest.current) {
            setMessages((current) => mergeMessages(current, list.items, key));
            setHistoryInfo((current) =>
              current?.conversation === key && current.olderLoaded
                ? current
                : {
                    ...list,
                    items: undefined,
                    conversation: key,
                    olderLoaded: false,
                  },
            );
          }
        }
      } while (reloadPending.current);
    } catch (e) {
      setError(e.message);
    } finally {
      busyReload.current = false;
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let retry;
    const boot = async () => {
      try {
        await connect();
        await reload();
        events(reload, controller.signal);
      } catch (e) {
        setError(e.message);
        retry = setTimeout(boot, 2500);
      }
    };
    boot();
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [reload]);
  useEffect(() => {
    convRef.current = conversation;
    setTarget("");
    setMode("steer");
    setSteerScope("tree");
    setSteerTask("");
    setTaskBackground({});
    setMessages([]);
    setHistoryInfo(null);
    setHistoryLoading(false);
    historyBusy.current = false;
    historyEpoch.current++;
    prependScroll.current = null;
    followBottom.current = true;
    const request = ++messageRequest.current;
    if (conversation)
      api(
        `messages?paginated=1&channel=chat&conversation=${encodeURIComponent(conversation)}`,
      )
        .then((list) => {
          if (
            convRef.current === conversation &&
            request === messageRequest.current
          ) {
            setMessages(list.items);
            setHistoryInfo({
              ...list,
              items: undefined,
              conversation,
              olderLoaded: false,
            });
          }
        })
        .catch((e) => notify(e.message));
  }, [conversation]);
  useLayoutEffect(() => {
    const node = scrollArea.current;
    if (node && prependScroll.current) {
      const old = prependScroll.current;
      node.scrollTop = old.top + node.scrollHeight - old.height;
      prependScroll.current = null;
    } else if (node && followBottom.current) node.scrollTop = node.scrollHeight;
  }, [messages]);
  useEffect(() => {
    const close = (event) => {
      document.querySelectorAll(".composer details[open]").forEach((detail) => {
        if (
          event.key === "Escape" ||
          (event.type === "pointerdown" && !detail.contains(event.target))
        )
          detail.open = false;
      });
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, []);
  useEffect(() => {
    // File drops outside the chat must not navigate Electron away from the app.
    const preventNavigation = (event) => {
      if (Array.from(event.dataTransfer?.types || []).includes("Files")) {
        if (!event.defaultPrevented && event.type === "dragover")
          event.dataTransfer.dropEffect = "none";
        event.preventDefault();
      }
    };
    const resetDrag = () => {
      dragDepth.current = 0;
      setDragging(false);
    };
    window.addEventListener("dragover", preventNavigation);
    window.addEventListener("drop", preventNavigation);
    window.addEventListener("drop", resetDrag);
    window.addEventListener("dragend", resetDrag);
    window.addEventListener("blur", resetDrag);
    return () => {
      window.removeEventListener("dragover", preventNavigation);
      window.removeEventListener("drop", preventNavigation);
      window.removeEventListener("drop", resetDrag);
      window.removeEventListener("dragend", resetDrag);
      window.removeEventListener("blur", resetDrag);
    };
  }, []);
  useEffect(() => {
    const pending =
      state?.approvals.filter(
        (a) =>
          a.type === "credential" &&
          state.tasks.some(
            (t) => t.id === a.taskId && t.status === "waiting_user",
          ),
      ) || [];
    if (modal?.type === "credential" && !pending.some((a) => a.id === modal.id))
      setModal(null);
    if (modal || taskDetail) return;
    const request = pending.find((a) => !deferredCredentials.includes(a.id));
    if (request) setModal({ type: "credential", id: request.id });
  }, [state, modal, taskDetail, deferredCredentials]);
  const mutate = async (endpoint, body, success, method) => {
    try {
      const result = await api(endpoint, body, method);
      await reload();
      if (success) notify(success);
      return result;
    } catch (e) {
      notify(e.message);
      throw e;
    }
  };
  const selectConversation = (key) => {
    setConversation(key);
    setView("chat");
    setMessages([]);
    setDragging(false);
    dragDepth.current = 0;
  };
  const pendingFiles = (state?.uploads || []).filter(
    (file) => file.conversationId === conversation,
  );
  const parsingUpload = state?.uploadProcessing?.find(
    (item) => item.conversationId === conversation,
  );
  const addFiles = async (input) => {
    const files = Array.from(input || []);
    if (!files.length || !conversation) return;
    if (uploadBusy.current || sending) {
      notify("正在读取附件或发送消息，请稍候再添加文件。");
      return;
    }
    if (pendingFiles.length + files.length > MAX_ATTACHMENTS) {
      notify(`每条消息最多 ${MAX_ATTACHMENTS} 个附件，请分批发送。`);
      return;
    }
    const destination = conversation;
    uploadBusy.current = true;
    try {
      for (const file of files) {
        setUploading(file.name);
        try {
          if (file.size > MAX_FILE_BYTES)
            throw new Error("单个文件不能超过 10 MB。");
          await uploadFile(file, destination);
          await reload();
        } catch (error) {
          notify(`${file.name}：${error.message}`);
        }
      }
    } finally {
      uploadBusy.current = false;
      setUploading("");
      await reload();
    }
  };
  const dropFiles = (event) => {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (modal || taskDetail) {
      notify("请先关闭当前窗口，再把文件拖入聊天区域。");
      return;
    }
    const items = Array.from(event.dataTransfer.items || []).filter(
      (item) => item.kind === "file",
    );
    const folders = items.filter(
      (item) => item.webkitGetAsEntry?.()?.isDirectory,
    );
    if (folders.length)
      notify("请打开文件夹后选择其中的文件，暂不支持直接拖入文件夹。");
    const files = items.length
      ? items
          .filter((item) => !folders.includes(item))
          .map((item) => item.getAsFile())
          .filter(Boolean)
      : Array.from(event.dataTransfer.files);
    void addFiles(files);
  };
  const send = async () => {
    if (conversationSpace?.error && mode !== "steer") {
      setModal({ type: "bot-workspace", id: conversationSpace.id });
      return;
    }
    if (
      (!draft.trim() && !pendingFiles.length) ||
      sending ||
      uploadBusy.current
    )
      return;
    if (needsTaskSelection) {
      notify("请先选择要补充的任务，或排队为新任务。");
      return;
    }
    const destination = conversation;
    const sentDraft = draft;
    const sentBackground = taskBackground;
    const sentEpoch = historyEpoch.current;
    setSending(true);
    try {
      await mutate("chat", {
        conversationId: destination,
        botId: target || undefined,
        content: draft,
        mode,
        steerScope: mode === "steer" ? steerScope : undefined,
        taskId: mode === "steer" ? chosenSteerTask || undefined : undefined,
        siteOrigin: taskBackground.siteOrigin,
        contextTaskId: taskBackground.contextTaskId || undefined,
        siteAuthorization:
          mode !== "steer" && taskBackground.authorizeSite
            ? {
                origin: new URL(taskBackground.siteOrigin).origin,
                generatedUploads: Boolean(
                  taskBackground.authorizeGeneratedUploads,
                ),
              }
            : undefined,
        attachmentIds: pendingFiles.map((file) => file.id),
      });
      setDrafts((current) =>
        current[destination] === sentDraft
          ? { ...current, [destination]: "" }
          : current,
      );
      if (convRef.current === destination && historyEpoch.current === sentEpoch)
        setTaskBackground((current) =>
          current === sentBackground ? {} : current,
        );
    } catch {
    } finally {
      setSending(false);
    }
  };
  const showTask = async (task) => {
    try {
      setTaskDetail(
        await api(`tasks/${typeof task === "string" ? task : task.id}`),
      );
    } catch (e) {
      notify(e.message);
    }
  };
  if (!state)
    return (
      <div className="boot">
        <div className="brand-symbol">
          <img src="/robot-icon.png" alt="小易 Bot 机器人图标" />
        </div>
        <h2>小易 Bot</h2>
        <p>{error || "正在连接本地执行器…"}</p>
        <Loader2 size={20} className="spin" />
        <ExecutionSettings compact />
        <button className="button secondary" onClick={() => location.reload()}>
          重新连接
        </button>
      </div>
    );
  if (state.runtime.workspaceReady === false && !state.botWorkspaces?.length)
    return (
      <WorkspaceOnboarding
        state={state}
        executionControl={<ExecutionSettings compact />}
        onSave={async (path) => {
          await mutate("workspace", { path });
        }}
      />
    );
  const group = state.groups.find((g) => `group:${g.id}` === conversation);
  const bot =
    state.bots.find((b) => `bot:${b.id}` === conversation) ||
    state.bots.find((b) => b.id === group?.leaderId);
  const tasks = conversationTasks(state.tasks, conversation);
  const browserTabs = (state.tabs || []).filter((tab) =>
    tasks.some((task) => task.id === tab.taskId),
  );
  const steerCandidates = state.tasks.filter(
    (task) =>
      task.conversationId === conversation &&
      task.botId === (target || bot?.id) &&
      task.source !== "group-discussion" &&
      !["completed", "failed", "cancelled"].includes(task.status),
  );
  const chosenSteerTask =
    steerCandidates.length === 1
      ? steerCandidates[0].id
      : steerCandidates.some((task) => task.id === steerTask)
        ? steerTask
        : "";
  const needsTaskSelection =
    mode === "steer" && steerCandidates.length > 1 && !chosenSteerTask;
  const active = tasks.filter((t) => ACTIVE.includes(t.status));
  const approvals = state.approvals.filter((a) =>
    tasks.some((t) => t.id === a.taskId),
  );
  const memberBots = group
    ? state.bots.filter((b) => group.members.includes(b.id))
    : [];
  const artifacts = state.artifacts.filter((a) =>
    tasks.some((t) => t.id === a.taskId),
  );
  const conversationSpace = (state.botWorkspaces || []).find(
    (s) => s.id === bot?.botWorkspaceId,
  );
  return (
    <div className="app-shell">
      <Sidebar
        state={state}
        view={view}
        conversation={conversation}
        onConversation={selectConversation}
        onView={setView}
        onCreate={(type, initial) => setModal({ type, initial })}
        onDirectory={(id) => setModal({ type: "bot-workspace", id })}
        onHtmlPreview={(id) => setModal({ type: "workspace-html", id })}
        onClone={(id) => setModal({ type: "clone-bot", id })}
        onDelete={(type, id) =>
          setModal({
            type: "maintenance",
            action:
              type === "workspace"
                ? "delete_workspace"
                : type === "bot"
                  ? "delete_bot"
                  : "delete_group",
            targetId: id,
          })
        }
      />
      <main className="main">
        {view === "chat" && conversationSpace?.error && (
          <div className="bot-workspace-banner" role="status">
            <span>{conversationSpace.error} 所属成员将使用同一目录。</span>
            <button
              onClick={() =>
                setModal({ type: "bot-workspace", id: conversationSpace.id })
              }
            >
              设置工作目录
            </button>
          </div>
        )}
        {error && (
          <div className="connection-error">
            {error}
            <button onClick={reload}>重新连接</button>
          </div>
        )}
        {view === "chat" && !bot && !group ? (
          <BotWelcome
            hasBots={Boolean(state.bots.length)}
            hasModels={(state.modelConnections || []).some((c) => c.configured)}
            onCreate={(initial) => setModal({ type: "bot", initial })}
            onModels={() => {
              setView("settings");
              requestAnimationFrame(() =>
                document
                  .getElementById("shared-model-library")
                  ?.scrollIntoView({ block: "start" }),
              );
            }}
          />
        ) : view === "chat" ? (
          <>
            <header className="chat-header">
              <Avatar
                bot={bot}
                group={group}
                working={botIsWorking(state.tasks, bot?.id)}
              />
              <div>
                <h1>
                  {group?.name || bot?.name}
                  <span className="tag">
                    {group ? "协作群组" : "通用智能体"}
                  </span>
                </h1>
                <p>
                  {group
                    ? `${group.members.length} 位 Bot · ${bot ? `${bot.name} 负责协调` : "未设置负责人"}`
                    : bot?.role}
                </p>
              </div>
              <div className="header-actions">
                <button
                  className="subtle-button"
                  aria-label="查看 Bot 详情"
                  aria-expanded={detailsOpen}
                  onClick={() => setDetailsOpen(!detailsOpen)}
                >
                  <Layers3 size={15} />
                  详情
                </button>
                <button
                  className="subtle-button"
                  aria-label="查看 Bot 浏览器"
                  aria-expanded={browserOpen}
                  onClick={() => setBrowserOpen(!browserOpen)}
                >
                  <Globe2 size={15} />
                  浏览器{browserTabs.length ? ` · ${browserTabs.length}` : ""}
                </button>
                {group && (
                  <div className="avatar-stack">
                    {memberBots.map((b) => (
                      <Avatar
                        key={b.id}
                        bot={b}
                        size="tiny"
                        working={botIsWorking(tasks, b.id)}
                      />
                    ))}
                  </div>
                )}
                <button
                  className="subtle-button"
                  onClick={() =>
                    setModal({
                      type: group ? "group" : "bot",
                      value: group || bot,
                    })
                  }
                >
                  <Settings2 size={15} />
                  {group ? "群组设置" : "Bot 设置"}
                </button>
              </div>
            </header>
            <div className="chat-layout">
              <section
                className={`conversation ${dragging ? "dragging-files" : ""}`}
                aria-label="聊天区域"
                onDragEnter={(event) => {
                  if (Array.from(event.dataTransfer.types).includes("Files")) {
                    event.preventDefault();
                    dragDepth.current++;
                    setDragging(true);
                  }
                }}
                onDragOver={(event) => {
                  if (Array.from(event.dataTransfer.types).includes("Files")) {
                    event.preventDefault();
                    event.dataTransfer.dropEffect =
                      uploadBusy.current || sending || modal || taskDetail
                        ? "none"
                        : "copy";
                    setDragging(true);
                  }
                }}
                onDragLeave={() => {
                  dragDepth.current = Math.max(0, dragDepth.current - 1);
                  if (!dragDepth.current) setDragging(false);
                }}
                onDrop={dropFiles}
              >
                {dragging && (
                  <div className="conversation-drop-overlay" role="status">
                    <Paperclip size={32} />
                    <strong>
                      {uploadBusy.current || sending
                        ? "正在处理附件，请稍候"
                        : "松开添加图片或文件"}
                    </strong>
                    <span>添加后可预览、移除，点击发送交给 Bot</span>
                  </div>
                )}
                <div
                  className="message-scroll"
                  ref={scrollArea}
                  onScroll={(e) => {
                    const node = e.currentTarget;
                    followBottom.current =
                      node.scrollHeight - node.scrollTop - node.clientHeight <
                      100;
                  }}
                >
                  {historyInfo?.hasMore && (
                    <div className="history-pagination">
                      <Button
                        secondary
                        disabled={historyLoading}
                        onClick={loadEarlier}
                      >
                        {historyLoading ? "正在加载历史…" : "加载更早消息"}
                      </Button>
                    </div>
                  )}
                  {!messages.length && (
                    <div className="welcome">
                      <div className="welcome-mark">
                        <Sparkles size={30} strokeWidth={1.5} />
                      </div>
                      <div className="eyebrow">YOUR IDEAS. REAL WORK.</div>
                      <h2>
                        {group
                          ? "让团队一起完成目标"
                          : `把目标交给${bot?.name || "小易"}`}
                      </h2>
                      <p>
                        从一个想法开始。让 Bot 自主规划、使用工具，
                        <br />
                        把工作推进到真正完成。
                      </p>
                      <div className="starter-grid">
                        {[
                          {
                            icon: Globe2,
                            title: "调研一个主题",
                            text: "帮我研究一个主题，搜索可靠资料，整理带来源链接的报告。",
                            label: "搜索、阅读、交叉核对",
                          },
                          {
                            icon: FolderOpen,
                            title: "整理本地资料",
                            text: "先查看工作目录，告诉我有哪些资料，再提出整理方案。",
                            label: "文件、归纳、成果交付",
                          },
                          {
                            icon: Workflow,
                            title: "交给团队协作",
                            text: "查看有哪些 Bot 可以协作，并根据各自专长给出任务分工建议。",
                            label: "分工、协作、共享结果",
                          },
                        ].map((s) => (
                          <button
                            key={s.title}
                            onClick={() => setDraft(s.text)}
                          >
                            <s.icon size={21} />
                            <strong>{s.title}</strong>
                            <span>{s.label}</span>
                            <ArrowUpRight size={14} />
                          </button>
                        ))}
                      </div>
                      {!group &&
                        !(bot?.modelRouting === "auto"
                          ? (state.agentModels || []).some(
                              (m) => m.available && (!bot.vision || m.vision),
                            )
                          : (state.modelConnections || []).some(
                              (c) =>
                                c.id === bot?.modelConnectionId && c.configured,
                            )) && (
                          <button
                            className="setup-hint"
                            onClick={() => setView("settings")}
                          >
                            <Zap size={15} />
                            打开共享模型库，配置模型连接
                            <ChevronRight size={15} />
                          </button>
                        )}
                    </div>
                  )}
                  {messages.length > 0 && (
                    <div className="conversation-date">
                      {new Date(messages[0].createdAt).toLocaleDateString(
                        "zh-CN",
                        { month: "long", day: "numeric" },
                      )}
                    </div>
                  )}
                  {messages.map((m) => {
                    if (m.role === "task_progress") return null;
                    const author = actorFor(state, m.botId) || m.actor;
                    if (
                      ["handoff", "task_status", "group_notice"].includes(
                        m.role,
                      )
                    )
                      return (
                        <WorkNotice
                          key={m.id}
                          message={m}
                          onTask={showTask}
                          statusLabels={STATUS}
                        />
                      );
                    return (
                      <div key={m.id} className={`message ${m.role}`}>
                        {m.role === "assistant" && <Avatar bot={author} />}
                        <div className="message-body">
                          <div className="message-author">
                            {m.role === "user" ? "你" : author?.name || "Bot"}
                            <time>
                              {new Date(m.createdAt).toLocaleTimeString(
                                "zh-CN",
                                { hour: "2-digit", minute: "2-digit" },
                              )}
                            </time>
                            {m.steering && (
                              <span className="tag">补充要求</span>
                            )}
                            {m.interim && <span className="tag">进展</span>}
                            {author?.ownerBotId && (
                              <span className="tag">临时 Agent</span>
                            )}
                          </div>
                          <div className="message-content">
                            <Markdown
                              components={{
                                a: (props) => (
                                  <a
                                    {...props}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                  />
                                ),
                              }}
                            >
                              {m.content}
                            </Markdown>
                          </div>
                          <ChatAttachments files={m.attachments} />
                          {m.role === "assistant" &&
                            !m.interim &&
                            Boolean(m.taskId) &&
                            state.artifacts
                              .filter((a) => a.taskId === m.taskId)
                              .map((a) => <Artifact key={a.id} artifact={a} />)}
                        </div>
                      </div>
                    );
                  })}
                  {approvals.map((a) => (
                    <Approval
                      key={a.id}
                      approval={a}
                      state={state}
                      onAnswer={(data) => mutate("approval", data)}
                      onCredential={() =>
                        setModal({ type: "credential", id: a.id })
                      }
                    />
                  ))}
                  <div ref={bottom} />
                </div>
                <div className="composer-wrap">
                  <WorkProgress
                    key={conversation}
                    tasks={tasks}
                    state={state}
                    conversation={conversation}
                    hasMessages={messages.length > 0}
                    statusLabels={STATUS}
                    onTask={showTask}
                    onConversation={selectConversation}
                    hidden={state.settings?.progressDisplay === "hidden"}
                    onHide={() => {
                      void mutate("settings", {
                        progressDisplay: "hidden",
                      }).catch(() => {});
                    }}
                  />
                  {group?.archived ? (
                    <p className="form-help" role="status">
                      此群聊已撤销，Bot、历史记录和成果已保留。可在其他会话继续工作。
                    </p>
                  ) : (
                    <>
                      <div
                        className={`composer ${dragging ? "drop-active" : ""}`}
                      >
                        <input
                          ref={fileInput}
                          type="file"
                          multiple
                          hidden
                          aria-label="选择图片或文件"
                          onChange={(event) => {
                            void addFiles(event.target.files);
                            event.target.value = "";
                          }}
                        />
                        <ChatAttachments
                          files={pendingFiles}
                          disabled={Boolean(uploading) || sending}
                          onRemove={async (file) => {
                            try {
                              await api(
                                `uploads/${file.id}`,
                                undefined,
                                "DELETE",
                              );
                              await reload();
                            } catch (error) {
                              notify(error.message);
                            }
                          }}
                        />
                        {uploading && (
                          <p className="attachment-status" role="status">
                            <Loader2 size={14} className="spin" />
                            {parsingUpload
                              ? `正在 OCR 识别 ${parsingUpload.name}（第 ${parsingUpload.page} / ${parsingUpload.pages} 页）…`
                              : `正在上传并读取 ${uploading}…`}
                          </p>
                        )}
                        <textarea
                          ref={composerInput}
                          aria-label="给 Bot 发消息"
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                          onPaste={(event) => {
                            if (event.clipboardData.files.length) {
                              event.preventDefault();
                              void addFiles(event.clipboardData.files);
                            }
                          }}
                          onKeyDown={(e) => {
                            if (
                              e.key === "Enter" &&
                              !e.shiftKey &&
                              !e.nativeEvent.isComposing
                            ) {
                              e.preventDefault();
                              send();
                            }
                          }}
                          placeholder={
                            active.length
                              ? "补充要求，或调整正在进行的工作…"
                              : `给${group ? "团队" : bot?.name}发消息…`
                          }
                          rows={1}
                        />
                        <div className="composer-toolbar">
                          <div>
                            <IconButton
                              icon={Paperclip}
                              title="添加图片或文件"
                              disabled={Boolean(uploading) || sending}
                              onClick={() => fileInput.current?.click()}
                            />
                            {state.settings?.progressDisplay === "hidden" && (
                              <IconButton
                                icon={ListTodo}
                                title="显示工作进度"
                                onClick={() => {
                                  void mutate("settings", {
                                    progressDisplay: "compact",
                                  }).catch(() => {});
                                }}
                              />
                            )}
                            <details
                              className="composer-options"
                              key={`options:${conversation}`}
                            >
                              <summary
                                title="接收者与发送方式"
                                aria-label="接收者与发送方式"
                              >
                                <Settings2 size={16} />
                              </summary>
                              <div className="composer-popover">
                                {group && (
                                  <select
                                    aria-label="选择群组接收者"
                                    value={target}
                                    onChange={(e) => {
                                      setTarget(e.target.value);
                                      setSteerScope(
                                        e.target.value ? "task" : "tree",
                                      );
                                      setMode("steer");
                                      setSteerTask("");
                                    }}
                                  >
                                    <option value="">@ 全体成员</option>
                                    {memberBots.map((b) => (
                                      <option key={b.id} value={b.id}>
                                        @ {b.name}
                                      </option>
                                    ))}
                                  </select>
                                )}
                                {
                                  <select
                                    aria-label="发送方式"
                                    value={mode}
                                    onChange={(e) => setMode(e.target.value)}
                                  >
                                    <option value="steer">
                                      {steerCandidates.length
                                        ? "补充当前任务"
                                        : "继续当前对话"}
                                    </option>
                                    <option value="new">
                                      {group && !target
                                        ? "发起新一轮群聊"
                                        : "排队为新任务"}
                                    </option>
                                  </select>
                                }
                                {mode === "steer" &&
                                  steerCandidates.length > 0 && (
                                    <select
                                      aria-label="补充通知范围"
                                      value={steerScope}
                                      onChange={(e) =>
                                        setSteerScope(e.target.value)
                                      }
                                    >
                                      <option value="tree">
                                        通知当前 Bot 和子任务
                                      </option>
                                      <option value="task">
                                        仅通知当前 Bot
                                      </option>
                                    </select>
                                  )}
                                {mode === "steer" &&
                                  steerCandidates.length > 1 && (
                                    <select
                                      aria-label="选择要补充的任务"
                                      value={chosenSteerTask}
                                      onChange={(e) =>
                                        setSteerTask(e.target.value)
                                      }
                                      className="steer-task-picker"
                                    >
                                      <option value="">
                                        选择要补充的任务…
                                      </option>
                                      {steerCandidates.map((task) => (
                                        <option key={task.id} value={task.id}>
                                          {STATUS[task.status]} ·{" "}
                                          {task.goal.slice(0, 60)} ·{" "}
                                          {fmt(task.createdAt)}
                                        </option>
                                      ))}
                                    </select>
                                  )}
                                {group && !target && (
                                  <p className="form-help">
                                    全体成员分别回应，负责人协调执行。
                                  </p>
                                )}
                              </div>
                            </details>
                          </div>
                          <button
                            className="send-button"
                            aria-label="发送消息"
                            disabled={
                              (!draft.trim() && !pendingFiles.length) ||
                              sending ||
                              needsTaskSelection ||
                              Boolean(uploading)
                            }
                            onClick={send}
                          >
                            {sending ? (
                              <Loader2 size={18} className="spin" />
                            ) : (
                              <ArrowUp size={20} />
                            )}
                          </button>
                        </div>
                        {(mode === "new" || !steerCandidates.length) && (
                          <details
                            className="task-background"
                            key={`background:${conversation}`}
                          >
                            <summary
                              title="任务背景：网站与历史任务"
                              aria-label="任务背景"
                            >
                              <Layers3 size={16} />
                              {taskBackground.contextTaskId ||
                              taskBackground.siteOrigin ||
                              group?.siteOrigin ? (
                                <i className="configured-dot" />
                              ) : null}
                            </summary>
                            <div className="composer-popover">
                              <strong>任务背景</strong>
                              <Field label="本任务的网站（可选）">
                                <input
                                  aria-label="本任务的网站"
                                  value={
                                    taskBackground.siteOrigin ??
                                    group?.siteOrigin ??
                                    ""
                                  }
                                  placeholder="https://example.com；未指定时不加载网站记忆"
                                  onChange={(e) =>
                                    setTaskBackground({
                                      siteOrigin: e.target.value,
                                    })
                                  }
                                />
                              </Field>
                              <Field label="沿用已完成任务（可选）">
                                <select
                                  aria-label="沿用已完成任务"
                                  value={taskBackground.contextTaskId || ""}
                                  onChange={(e) => {
                                    const prior = state.tasks.find(
                                      (item) => item.id === e.target.value,
                                    );
                                    setTaskBackground({
                                      ...taskBackground,
                                      contextTaskId: e.target.value,
                                      ...(prior
                                        ? {
                                            siteOrigin:
                                              prior.knowledgeContext
                                                ?.siteOrigin || "",
                                          }
                                        : {}),
                                    });
                                  }}
                                >
                                  <option value="">
                                    独立任务，不带入其他任务的背景
                                  </option>
                                  {state.tasks
                                    .filter(
                                      (item) =>
                                        item.conversationId === conversation &&
                                        !item.parentId &&
                                        item.status === "completed",
                                    )
                                    .map((item) => (
                                      <option key={item.id} value={item.id}>
                                        {item.goal.slice(0, 65)}
                                        {item.knowledgeContext?.siteOrigin
                                          ? ` · ${item.knowledgeContext.siteOrigin}`
                                          : ""}
                                      </option>
                                    ))}
                                </select>
                              </Field>
                              {mode !== "steer" &&
                                taskBackground.siteOrigin &&
                                state.settings.operationPolicy !==
                                  "ask_all" && (
                                  <div className="form-help">
                                    <label>
                                      <input
                                        type="checkbox"
                                        checked={Boolean(
                                          taskBackground.authorizeSite,
                                        )}
                                        onChange={(e) =>
                                          setTaskBackground({
                                            ...taskBackground,
                                            authorizeSite: e.target.checked,
                                          })
                                        }
                                      />
                                      授权主 Bot
                                      在本次任务中操作上述网站（包括保存和发布）
                                    </label>
                                    {taskBackground.authorizeSite && (
                                      <label>
                                        <input
                                          type="checkbox"
                                          checked={Boolean(
                                            taskBackground.authorizeGeneratedUploads,
                                          )}
                                          onChange={(e) =>
                                            setTaskBackground({
                                              ...taskBackground,
                                              authorizeGeneratedUploads:
                                                e.target.checked,
                                            })
                                          }
                                        />
                                        同时允许上传本任务生成的图片；其他本地文件仍单独授权
                                      </label>
                                    )}
                                  </div>
                                )}
                              <p className="form-help">
                                网站按完整来源地址区分。补充正在进行的任务会保留该任务的背景。
                              </p>
                            </div>
                          </details>
                        )}
                      </div>
                      {pendingFiles.length > 0 && (
                        <div className="attachment-help">
                          <p>
                            最多 6 个附件 · 单文件 10 MB · 单张图片 5 MB · 合计
                            20 MB
                          </p>
                          {pendingFiles.some((file) => file.kind === "image") &&
                            (!state.bots.find(
                              (item) => item.id === (target || bot?.id),
                            )?.vision ||
                              state.runtime.imagesBlocked) && (
                              <p>
                                {state.runtime.imagesBlocked
                                  ? "安全输入保护已开启，本次运行不会向模型发送图像。"
                                  : "图片文字会自动通过本地 OCR 读取；理解画面内容还需开启视觉输入并使用支持图片的模型。"}
                              </p>
                            )}
                          <p>
                            PDF、DOCX、XLSX、PPTX 自动解析；扫描 PDF
                            和图片文字由本地 OCR 识别。
                          </p>
                          {pendingFiles
                            .filter(
                              (file) =>
                                file.extraction &&
                                file.extraction.status !== "ready",
                            )
                            .map((file) => (
                              <p
                                className="attachment-parse-warning"
                                key={file.id}
                              >
                                {file.name}：{file.extraction.warnings?.[0]}
                              </p>
                            ))}
                        </div>
                      )}
                      <p className="composer-note">
                        <span>
                          {group
                            ? target
                              ? `发给 ${memberBots.find((b) => b.id === target)?.name || "成员"}`
                              : "发给全体成员"
                            : ""}
                          {mode === "steer" && steerCandidates.length
                            ? " · 补充当前任务"
                            : ""}
                        </span>
                        <span>Enter 发送 · Shift + Enter 换行</span>
                      </p>
                    </>
                  )}
                </div>
              </section>
              {detailsOpen && (
                <BotDetails
                  key={conversation}
                  state={state}
                  bot={bot}
                  group={group}
                  conversation={conversation}
                  tasks={tasks}
                  tabs={browserTabs}
                  workspace={conversationSpace}
                  renderTask={(t) => (
                    <TaskCard
                      key={t.id}
                      task={t}
                      state={state}
                      onOpen={() => showTask(t)}
                      onAction={(action) =>
                        mutate("control", { taskId: t.id, action }).catch(
                          () => {},
                        )
                      }
                    />
                  )}
                  media={
                    <MediaJobs
                      compact
                      jobs={(state.mediaJobs || []).filter((job) =>
                        tasks.some((t) => t.id === job.taskId),
                      )}
                      artifacts={artifacts}
                      mutate={mutate}
                    />
                  }
                  onClose={() => setDetailsOpen(false)}
                  onSchedule={(value) =>
                    setModal({
                      type: "schedule",
                      value,
                      initial: {
                        conversationId: conversation,
                        botId: group ? null : bot.id,
                      },
                    })
                  }
                  onWebhook={(value) =>
                    setModal({ type: "schedule-webhook", value })
                  }
                  onTask={showTask}
                  onBrowser={() => setBrowserOpen(true)}
                  onDirectory={() =>
                    setModal(
                      conversationSpace
                        ? { type: "bot-workspace", id: conversationSpace.id }
                        : { type: "workspace" },
                    )
                  }
                  onPreview={() =>
                    setModal({
                      type: "workspace-html",
                      id: conversationSpace.id,
                    })
                  }
                  onConnections={() =>
                    setModal({
                      type: "panel-connections",
                      botId: bot.id,
                      members: group?.members || [bot.id],
                    })
                  }
                  onView={setView}
                  mutate={mutate}
                  reload={reload}
                />
              )}
            </div>
          </>
        ) : (
          <div className="page-scroll">
            {view === "tasks" && (
              <>
                <PageHeading
                  eyebrow="WORK IN PROGRESS"
                  title="任务中心"
                  detail="每一项工作都有来处、进展和结果。"
                />
                <div className="task-cleanup">
                  <Button
                    secondary
                    icon={Trash2}
                    onClick={() =>
                      setModal({ type: "maintenance", action: "clear_tasks" })
                    }
                  >
                    清空全部任务
                  </Button>
                </div>
                <div className="stats">
                  <Stat
                    label="进行中"
                    value={
                      state.tasks.filter((t) => ACTIVE.includes(t.status))
                        .length
                    }
                  />
                  <Stat
                    label="等待你处理"
                    value={
                      state.approvals.length +
                      state.tasks.filter((t) => t.status === "needs_attention")
                        .length
                    }
                  />
                  <Stat
                    label="已完成"
                    value={
                      state.tasks.filter((t) => t.status === "completed").length
                    }
                  />
                  <Stat
                    label="累计模型 Token"
                    value={state.tasks
                      .reduce((n, t) => n + t.usage.input + t.usage.output, 0)
                      .toLocaleString()}
                  />
                </div>
                <RuntimeIssueLog state={state} />
                {state.tasks.length ? (
                  <div className="task-table">
                    <div className="table-head">
                      <span>任务</span>
                      <span>负责人</span>
                      <span>状态</span>
                      <span>创建时间</span>
                    </div>
                    {state.tasks.map((t) => (
                      <button
                        className="table-row"
                        key={t.id}
                        onClick={() => showTask(t)}
                      >
                        <span>
                          <strong>{t.goal.slice(0, 90)}</strong>
                          <small>
                            {t.agent
                              ? "临时 Agent 子任务"
                              : t.parentId
                                ? "协作子任务"
                                : t.source.startsWith("schedule:")
                                  ? "自动化任务"
                                  : "对话任务"}{" "}
                            · {t.steps} 个模型步骤
                          </small>
                        </span>
                        <span className="task-owner">
                          <Avatar
                            bot={actorFor(state, t.botId)}
                            size="tiny"
                            working={taskIsWorking(t)}
                          />
                          <span>{actorFor(state, t.botId)?.name}</span>
                        </span>
                        <span>
                          <Status
                            status={t.status}
                            pauseReason={t.pauseReason}
                          />
                          <AgentBadge task={t} state={state} />
                        </span>
                        <span>{fmt(t.createdAt)}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <Empty
                    icon={ListTodo}
                    title="还没有任务"
                    detail="给任意 Bot 发消息，就能开始第一项工作。"
                  />
                )}
              </>
            )}
            {["memories", "skills"].includes(view) && (
              <>
                <PageHeading
                  eyebrow={
                    view === "skills"
                      ? "LEARN ONCE. USE AGAIN."
                      : "CONTEXT THAT STAYS"
                  }
                  title={view === "skills" ? "技能库" : "记忆"}
                  detail={
                    view === "skills"
                      ? "把验证过的做法留下来，下次交给 Bot 继续使用。"
                      : "通用偏好可共享；群组、网站和任务的背景按范围保存。"
                  }
                  action={
                    <Button
                      icon={Plus}
                      onClick={() => setModal({ type: view })}
                    >
                      {view === "skills" ? "添加技能" : "添加记忆"}
                    </Button>
                  }
                />
                {view === "memories" && <BotLibraryPanel state={state} />}
                <div className="knowledge-grid">
                  {state[view].map((item) => (
                    <article className="knowledge-card" key={item.id}>
                      <div>
                        <span className="knowledge-icon">
                          {view === "skills" ? (
                            <Layers3 size={19} />
                          ) : (
                            <Brain size={19} />
                          )}
                        </span>
                        <button
                          className="icon-button"
                          aria-label="编辑"
                          onClick={() => setModal({ type: view, value: item })}
                        >
                          <MoreHorizontal size={18} />
                        </button>
                      </div>
                      <h3>{item.name || item.title}</h3>
                      <p>{item.description || item.content.slice(0, 150)}</p>
                      <footer>
                        <span className="tag">
                          {item.scopeVersion !== 1 ||
                          (view === "skills" &&
                            (item.skillPolicyVersion !== 1 ||
                              item.status === "needs_review"))
                            ? "待确认范围"
                            : scopeName(item.scope, state)}
                          {view === "skills" && item.skillPolicyVersion === 1
                            ? item.skillKind === "general"
                              ? " · 通用流程"
                              : " · 专属技能"
                            : ""}
                          {item.baseSkill
                            ? ` · 基础流程 v${item.baseSkill.version}`
                            : ""}
                          {item.suggestedScope ? " · 有共享建议" : ""}
                          {item.siteOrigin && !item.scope.startsWith("site:")
                            ? ` · ${item.siteOrigin}`
                            : ""}
                        </span>
                        <span>
                          v{item.version} · {fmt(item.updatedAt)}
                        </span>
                      </footer>
                    </article>
                  ))}
                </div>
                {!state[view].length && (
                  <Empty
                    icon={view === "skills" ? Layers3 : Brain}
                    title={
                      view === "skills"
                        ? "让好方法成为技能"
                        : "从你的第一个偏好开始"
                    }
                    detail={
                      view === "skills"
                        ? "可以手动添加，也可以在聊天里让 Bot 保存成功经验。"
                        : "告诉 Bot“记住我的写作偏好”，也可以在这里直接编辑。"
                    }
                  />
                )}
              </>
            )}
            {view === "schedules" && (
              <>
                <PageHeading
                  eyebrow="WORK THAT KEEPS GOING"
                  title="自动化"
                  detail="设定目标和时间，让 Bot 在本机持续执行。"
                  action={
                    <Button
                      icon={Plus}
                      onClick={() => setModal({ type: "schedule" })}
                    >
                      创建自动任务
                    </Button>
                  }
                />
                <div className="info-banner">
                  <Clock3 size={18} />
                  <span>
                    小易保持运行且电脑未睡眠时执行。关闭窗口会留在托盘运行，托盘“退出”会停止执行。重新启动后，错过的计划只补跑一次。
                  </span>
                </div>
                {state.schedules.length ? (
                  <div className="schedule-grid">
                    {state.schedules.map((s) => (
                      <article className="schedule-card" key={s.id}>
                        <div>
                          <span className="knowledge-icon">
                            <Clock3 size={20} />
                          </span>
                          <span
                            className={`status ${s.enabled ? "completed" : "paused"}`}
                          >
                            {scheduleState(s)}
                          </span>
                        </div>
                        <h3>{s.name}</h3>
                        <p>{s.prompt}</p>
                        {s.lastError && (
                          <p className="schedule-error" role="status">
                            计划已暂停：{s.lastError}
                            。请编辑计划，修正后重新启用。
                          </p>
                        )}
                        <div className="schedule-meta">
                          <span>{scheduleLabel(s)}</span>
                          <small>
                            {s.enabled
                              ? s.kind === "webhook"
                                ? "等待事件 · 同一事件只执行一次"
                                : `下次执行：${fmt(s.nextRunAt)}`
                              : s.completedAt
                                ? "一次性计划已触发"
                                : "已暂停，启用后重新安排时间"}
                          </small>
                          {s.lastRunAt && (
                            <small>最近触发：{fmt(s.lastRunAt)}</small>
                          )}
                        </div>
                        <footer>
                          <button
                            className="schedule-toggle"
                            role="switch"
                            aria-checked={s.enabled}
                            aria-label={`${s.enabled ? "暂停" : "启用"} ${s.name}`}
                            onClick={() =>
                              mutate(`schedules/${s.id}/toggle`, {
                                enabled: !s.enabled,
                              }).catch(() => {})
                            }
                          >
                            <span />
                          </button>
                          {s.kind === "webhook" && (
                            <Button
                              secondary
                              onClick={() =>
                                setModal({ type: "schedule-webhook", value: s })
                              }
                            >
                              连接事件
                            </Button>
                          )}
                          <IconButton
                            icon={Settings2}
                            title="编辑定时任务"
                            onClick={() =>
                              setModal({ type: "schedule", value: s })
                            }
                          />
                          <IconButton
                            icon={Trash2}
                            title="删除定时任务"
                            onClick={() =>
                              setModal({ type: "delete-schedule", value: s })
                            }
                          />
                        </footer>
                      </article>
                    ))}
                  </div>
                ) : (
                  <Empty
                    icon={Clock3}
                    title="把重复工作交给 Bot"
                    detail="每天调研、定时整理、定期巡检，都从一段任务描述开始。"
                  />
                )}
              </>
            )}
            {view === "settings" && (
              <Settings
                state={state}
                mutate={mutate}
                onEditWorkspace={() => setModal({ type: "workspace" })}
                notify={notify}
              />
            )}
            {view === "usage" && <UsagePage state={state} />}
          </div>
        )}
      </main>
      {view === "chat" && browserOpen && (
        <BrowserPanel
          key={conversation}
          tabs={browserTabs}
          tasks={tasks}
          bots={state.bots}
          agents={state.agents}
          blocked={state.runtime.browserPreviewBlocked}
          onClose={() => setBrowserOpen(false)}
        />
      )}
      {modal?.type === "credential" &&
        state.approvals.some((a) => a.id === modal.id) && (
          <CredentialForm
            key={modal.id}
            request={state.approvals.find((a) => a.id === modal.id)}
            botName={
              actorFor(
                state,
                state.approvals.find((a) => a.id === modal.id)?.botId,
              )?.name || "Bot"
            }
            onClose={() => {
              setDeferredCredentials((ids) => [...ids, modal.id]);
              setModal(null);
            }}
            onSubmit={async (body) => {
              await mutate(
                "credential",
                body,
                body.cancelled ? "已取消安全输入请求" : "已安全填写到网页",
              );
              setDeferredCredentials((ids) => [...ids, body.id]);
              setModal(null);
            }}
          />
        )}
      {modal?.type === "workspace" && (
        <Modal
          title="更改工作区域"
          subtitle="为之后的任务选择文件保存位置。"
          onClose={() => setModal(null)}
          wide
        >
          <WorkspaceForm
            state={state}
            onClose={() => setModal(null)}
            onSave={async (path) => {
              await mutate("workspace", { path }, "工作区域已更新");
              setModal(null);
            }}
          />
        </Modal>
      )}
      {modal?.type === "workspace-html" && (
        <Modal title="本地 HTML 预览" wide onClose={() => setModal(null)}>
          <WorkspaceHtmlPreview key={modal.id} workspaceId={modal.id} />
        </Modal>
      )}
      {modal?.type === "bot-workspace" &&
        state.botWorkspaces?.find((s) => s.id === modal.id) && (
          <Modal
            title="设置 Bot 工作区目录"
            subtitle={state.botWorkspaces.find((s) => s.id === modal.id).name}
            onClose={() => setModal(null)}
            wide
          >
            <WorkspaceForm
              key={modal.id}
              state={state}
              botWorkspace={state.botWorkspaces.find((s) => s.id === modal.id)}
              onClose={() => setModal(null)}
              onSave={async (path) => {
                await mutate(
                  "bot-workspaces",
                  { id: modal.id, path },
                  "工作区目录已保存",
                );
                setModal(null);
              }}
            />
          </Modal>
        )}
      {modal?.type === "clone-bot" &&
        state.bots.find((b) => b.id === modal.id) && (
          <Modal title="复制 Bot 到工作区" onClose={() => setModal(null)}>
            <CloneBotForm
              bot={state.bots.find((b) => b.id === modal.id)}
              state={state}
              onClose={() => setModal(null)}
              onSave={async (value) => {
                const saved = await mutate(
                  "bots/clone",
                  value,
                  "已创建独立副本",
                );
                setModal(null);
                selectConversation(`bot:${saved.id}`);
              }}
            />
          </Modal>
        )}
      {toast && (
        <div className="toast" role="status">
          <CircleHelp size={16} />
          {toast}
        </div>
      )}
      {modal?.type === "bot" && (
        <BotForm
          value={modal.value}
          initial={modal.initial}
          state={state}
          onClose={() => setModal(null)}
          onDelete={() =>
            setModal({
              type: "maintenance",
              action: "delete_bot",
              targetId: modal.value.id,
            })
          }
          onSave={async (value) => {
            const saved = await mutate("bots", value, "Bot 配置已保存");
            const space = saved.botKind === "main" && saved.botWorkspaceId;
            setModal(
              space && !modal.value
                ? { type: "bot-workspace", id: space }
                : null,
            );
            if (!modal.value) selectConversation(`bot:${saved.id}`);
          }}
        />
      )}
      {modal?.type === "group" && (
        <GroupForm
          value={modal.value}
          state={state}
          onClose={() => setModal(null)}
          onDelete={() =>
            setModal({
              type: "maintenance",
              action: "delete_group",
              targetId: modal.value.id,
            })
          }
          onSave={async (value) => {
            const saved = await mutate("groups", value, "群组已保存");
            setModal(null);
            selectConversation(`group:${saved.id}`);
          }}
        />
      )}
      {modal?.type === "maintenance" && (
        <MaintenanceDialog
          {...modal}
          Modal={Modal}
          Button={Button}
          onClose={() => setModal(null)}
          onDone={async (result) => {
            setModal(null);
            setTaskDetail(null);
            setMessages([]);
            setHistoryInfo(null);
            historyEpoch.current++;
            if (result.action === "clear_tasks") setDrafts({});
            else if (result.deletedConversationIds)
              setDrafts((current) =>
                Object.fromEntries(
                  Object.entries(current).filter(
                    ([key]) => !result.deletedConversationIds.includes(key),
                  ),
                ),
              );
            setSteerTask("");
            setTaskBackground({});
            setTarget("");
            await reload();
            notify(`已完成，稿件文件保留。备份：${result.backupPath}`);
          }}
        />
      )}
      {["memories", "skills"].includes(modal?.type) && (
        <KnowledgeForm
          kind={modal.type}
          value={modal.value}
          state={state}
          onClose={() => setModal(null)}
          onSave={async (value) => {
            await mutate(modal.type, value, "已保存");
            setModal(null);
          }}
          onDelete={async () => {
            await api(`${modal.type}/${modal.value.id}`, undefined, "DELETE");
            reload();
            setModal(null);
          }}
        />
      )}
      {modal?.type === "schedule" && (
        <ScheduleForm
          key={modal.value?.id || modal.initial?.conversationId || "new"}
          initial={modal.initial}
          value={modal.value}
          state={state}
          onClose={() => setModal(null)}
          onSave={async (value) => {
            await mutate("schedules", value, "自动任务已保存");
            setModal(null);
          }}
        />
      )}
      {modal?.type === "schedule-webhook" && (
        <ScheduleWebhook
          value={modal.value}
          onClose={() => {
            setModal(null);
            reload();
          }}
        />
      )}
      {modal?.type === "delete-schedule" && (
        <Modal title="删除计划" onClose={() => setModal(null)}>
          <p>
            删除「{modal.value.name}
            」后不再触发。成果和已开始的任务会保留，正在执行的任务需单独暂停或取消。
          </p>
          <div className="form-actions">
            <Button secondary onClick={() => setModal(null)}>
              取消
            </Button>
            <Button
              onClick={async () => {
                try {
                  await api(`schedules/${modal.value.id}`, undefined, "DELETE");
                  await reload();
                  setModal(null);
                } catch (e) {
                  notify(e.message);
                }
              }}
            >
              确认删除计划
            </Button>
          </div>
        </Modal>
      )}
      {modal?.type === "panel-connections" && (
        <Modal
          title="服务连接"
          subtitle="服务配置可共享；每个 Bot 单独选择使用哪些服务。"
          wide
          onClose={() => setModal(null)}
        >
          <p className="form-help">
            邮件、X、微信和 Slack 需要对应的 MCP 服务或应用
            API。这里只显示实际配置，不会因开启计划就自动连接账号。
          </p>
          <Field label="配置哪个 Bot 可使用的服务">
            <select
              value={modal.botId}
              disabled={connectionBusy}
              onChange={(event) =>
                setModal({ ...modal, botId: event.target.value })
              }
            >
              {state.bots
                .filter((b) => modal.members.includes(b.id))
                .map((b) => (
                  <option value={b.id} key={b.id}>
                    {b.name}
                  </option>
                ))}
            </select>
          </Field>
          {(state.mcpServers || []).map((s) => {
            const currentBot = state.bots.find((b) => b.id === modal.botId);
            if (!currentBot) return null;
            return (
              <label className="check-label" key={s.id}>
                <input
                  type="checkbox"
                  checked={currentBot.mcpServerIds?.includes(s.id) || false}
                  disabled={connectionBusy}
                  onChange={async (event) => {
                    setConnectionBusy(true);
                    try {
                      await mutate("bots", {
                        id: currentBot.id,
                        mcpServerIds: event.target.checked
                          ? [
                              ...new Set([
                                ...(currentBot.mcpServerIds || []),
                                s.id,
                              ]),
                            ]
                          : (currentBot.mcpServerIds || []).filter(
                              (id) => id !== s.id,
                            ),
                      });
                    } catch {
                    } finally {
                      setConnectionBusy(false);
                    }
                  }}
                />
                {s.name}
              </label>
            );
          })}
          <McpSettings
            state={state}
            mutate={mutate}
            Button={Button}
            Field={Field}
            Modal={Modal}
            notify={notify}
          />
          <Button
            secondary
            onClick={() => {
              setModal(null);
              setView("settings");
              requestAnimationFrame(() =>
                document
                  .getElementById("application-connections")
                  ?.scrollIntoView(),
              );
            }}
          >
            管理应用 API 连接
          </Button>
        </Modal>
      )}
      {taskDetail && (
        <TaskDetail
          detail={taskDetail}
          state={state}
          onClose={() => setTaskDetail(null)}
          onRefresh={() => showTask(taskDetail.task)}
          onAction={async (action) => {
            await mutate("control", { taskId: taskDetail.task.id, action });
            showTask(taskDetail.task);
          }}
          onReconcile={async (value) => {
            await mutate("reconcile", { taskId: taskDetail.task.id, ...value });
            showTask(taskDetail.task);
          }}
        />
      )}
    </div>
  );
}
function PageHeading({ eyebrow, title, detail, action }) {
  return (
    <header className="page-heading">
      <div>
        <div className="eyebrow">{eyebrow}</div>
        <h1>{title}</h1>
        <p>{detail}</p>
      </div>
      {action}
    </header>
  );
}
function Stat({ label, value }) {
  return (
    <div className="stat">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}
function scopeName(scope, state) {
  if (scope === "global") return "通用共享";
  if (scope?.startsWith("site:")) return `网站 · ${scope.slice(5)}`;
  if (scope?.startsWith("task:"))
    return `任务 · ${state.tasks.find((t) => `task:${t.id}` === scope)?.goal.slice(0, 35) || scope.slice(5)}`;
  return (
    state.bots.find((b) => `bot:${b.id}` === scope)?.name ||
    state.groups.find((g) => `group:${g.id}` === scope)?.name ||
    scope
  );
}
function ScopeOptions({ state, category, skillKind, personalScope }) {
  return (
    <>
      <option value="">请选择范围…</option>
      <option
        value="global"
        disabled={category === "context" || skillKind === "scoped"}
      >
        所有 Bot · 仅通用偏好或通用流程
      </option>
      {state.bots.map((b) => (
        <option
          key={b.id}
          value={`bot:${b.id}`}
          disabled={
            (category === "context" && personalScope !== `bot:${b.id}`) ||
            skillKind === "scoped"
          }
        >
          {b.name} ·{" "}
          {personalScope === `bot:${b.id}`
            ? "个人记忆，保留来源范围"
            : "跨任务通用"}
        </option>
      ))}
      {state.groups.map((g) => (
        <option
          key={g.id}
          value={`group:${g.id}`}
          disabled={skillKind === "general"}
        >
          {g.name} · 群组共享
        </option>
      ))}
      <option value="site" disabled={skillKind === "general"}>
        指定网站…
      </option>
      {state.tasks
        .filter((t) => !t.agent)
        .map((t) => (
          <option
            key={t.id}
            value={`task:${t.id}`}
            disabled={skillKind === "general"}
          >
            仅任务及其子任务 · {t.goal.slice(0, 45)}
          </option>
        ))}
    </>
  );
}
function TaskCard({ task, state, onOpen, onAction }) {
  const bot = actorFor(state, task.botId) || task.agent;
  return (
    <article className="task-card">
      <div className="task-card-top">
        <Avatar bot={bot} size="tiny" />
        <span>{bot?.name}</span>
        <Status status={task.status} pauseReason={task.pauseReason} />
      </div>
      <AgentBadge task={task} state={state} />
      <AgentModel task={task} state={state} />
      <button className="task-title" onClick={onOpen}>
        {task.goal.slice(0, 100)}
      </button>
      {task.error && <p className="task-error">{task.error}</p>}
      <footer>
        <span>
          {task.steps} 步 · {fmt(task.createdAt)}
        </span>
        <div>
          {ACTIVE.includes(task.status) && (
            <IconButton
              icon={Pause}
              title="暂停任务"
              onClick={() => onAction("pause")}
            />
          )}
          {task.status === "paused" && !task.attentionCall && (
            <IconButton
              icon={Play}
              title="继续任务"
              onClick={() => onAction("resume")}
            />
          )}
          {task.status === "failed" && (
            <IconButton
              icon={Play}
              title="重试任务"
              onClick={() => onAction("retry")}
            />
          )}
          {!["completed", "cancelled", "failed"].includes(task.status) && (
            <IconButton
              icon={Square}
              title="取消任务"
              onClick={() => onAction("cancel")}
            />
          )}
          <IconButton
            icon={ChevronRight}
            title="查看任务详情"
            onClick={onOpen}
          />
        </div>
      </footer>
    </article>
  );
}
function Artifact({ artifact }) {
  return (
    <a
      className="artifact"
      href={artifactUrl(artifact.id)}
      target="_blank"
      rel="noreferrer"
    >
      <span>
        <FileText size={19} />
      </span>
      <div>
        <strong>{artifact.name}</strong>
        <small>{fmt(artifact.createdAt)}</small>
      </div>
      <Download size={15} />
    </a>
  );
}
function Approval({ approval, state, onAnswer, onCredential }) {
  const [answer, setAnswer] = useState("");
  const [siteScope, setSiteScope] = useState(false);
  const [busy, setBusy] = useState(false);
  if (approval.type === "credential")
    return (
      <div className="approval-card">
        <div className="approval-title">
          <ShieldCheck size={17} />
          <strong>需要安全输入</strong>
          <span>{actorFor(state, approval.botId)?.name}</span>
        </div>
        <p>{approval.reason}</p>
        <small>{approval.origin}</small>
        <footer>
          <Button onClick={onCredential}>打开安全表单</Button>
        </footer>
      </div>
    );
  const submit = async (approved) => {
    setBusy(true);
    try {
      await onAnswer({
        id: approval.id,
        approved,
        answer,
        scope:
          approved && siteScope && approval.siteScopeOffer
            ? "task_site"
            : "once",
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="approval-card">
      <div className="approval-title">
        <ShieldCheck size={18} />
        <strong>
          {approval.type === "question" ? "需要你协助" : "操作等待授权"}
        </strong>
        <span>{actorFor(state, approval.botId)?.name}</span>
      </div>
      {approval.type === "question" ? (
        <>
          <p>{approval.question}</p>
          <textarea
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            placeholder="输入补充信息，或说明已完成登录等操作…"
          />
        </>
      ) : (
        <ApprovalExplanation
          approval={approval}
          state={state}
          siteScopeOrigin={siteScope && approval.siteScopeOffer?.origin}
        />
      )}
      {approval.siteScopeOffer && (
        <div className="approval-site-scope">
          <label>
            <input
              type="checkbox"
              checked={siteScope}
              onChange={(e) => setSiteScope(e.target.checked)}
            />
            本任务内允许 {approval.siteScopeOffer.origin} 的后续页面操作
          </label>
          <p>
            包括点击、填写、提交，以及网站数据的修改和删除。仅限此 Bot
            的当前任务和该网站，不包含文件上传、终端或其他网站；任务详情里可随时撤销。
          </p>
        </div>
      )}
      <footer>
        <Button secondary disabled={busy} onClick={() => submit(false)}>
          拒绝
        </Button>
        <Button
          disabled={busy || (approval.type === "question" && !answer.trim())}
          onClick={() => submit(true)}
        >
          {approval.type === "question"
            ? "回复并继续"
            : siteScope && approval.siteScopeOffer
              ? "允许本任务的网站操作"
              : "允许本次操作"}
        </Button>
      </footer>
    </div>
  );
}
function BotForm({ value, initial, state, onClose, onSave, onDelete }) {
  const initialPreset =
    BOT_PRESETS.find((item) => item.id === initial?.presetId) ||
    DEFAULT_BOT_PRESET;
  const connections = state.modelConnections || [];
  const initialConnection = value
    ? connections.find((item) => item.id === value.modelConnectionId)
    : connections.find((item) => item.configured);
  const [form, setForm] = useState({
    name: initial?.name || "",
    role: initialPreset.role,
    instructions: initialPreset.instructions,
    keywords: [],
    teamManagement: initial?.botKind === "member" ? "disabled" : "enabled",
    botKind: value ? value.botKind || "legacy" : initial?.botKind || "main",
    botWorkspaceId: initial?.botWorkspaceId || "",
    provider: initialConnection?.provider || "deepseek",
    baseUrl: initialConnection?.baseUrl || state.providers[0].baseUrl,
    model: initialConnection?.defaultModel || state.providers[0].model,
    modelRouting: value ? value.modelRouting || "fixed" : "auto",
    modelConnectionId: initialConnection?.id || "",
    color: initial?.color || DEFAULT_AVATAR_COLOR,
    avatarStyle: initial?.avatarStyle || DEFAULT_AVATAR_STYLE,
    maxSteps: 24,
    autoContinue: true,
    maxAutoRounds: 10,
    maxOutputTokens: null,
    contextBudget: 60000,
    webProvider: "builtin",
    webKeySource: "separate",
    permissions: {
      browser: "review",
      shell: "ask",
      desktop: "ask",
      network: true,
      files: true,
    },
    ...value,
    outputMode: outputMode(value),
    contextMode: contextMode(value),
    webApiKey: "",
  });
  const [extra, setExtra] = useState(
    JSON.stringify(value?.extraBody || {}, null, 2),
  );
  const [domains, setDomains] = useState(
    (value?.allowedDomains || []).join("\n"),
  );
  const [keywords, setKeywords] = useState((value?.keywords || []).join("，"));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const models = (state.agentModels || []).filter(
    (m) =>
      connections.some((c) => c.id === m.connectionId && c.configured) ||
      (value?.modelConnectionId === m.connectionId &&
        value.model === m.model &&
        value.hasKey),
  );
  const outputSpecification = modelOutput(form);
  const [routingTouched, setRoutingTouched] = useState(false);
  const waitingForModel =
    value?.modelConnectionId === "" && value.model === "" && !routingTouched;
  const [presetId, setPresetId] = useState(
    value ? matchingPreset(value)?.id || "custom" : initialPreset.id,
  );
  const [beforePreset, setBeforePreset] = useState(null);
  const selectedPreset = BOT_PRESETS.find((item) => item.id === presetId);
  const selectPreset = (nextId) => {
    setPresetId(nextId);
    const preset = BOT_PRESETS.find((item) => item.id === nextId);
    if (!preset) return;
    setBeforePreset({
      role: form.role,
      instructions: form.instructions,
      presetId,
    });
    setForm((current) => ({
      ...current,
      role: preset.role,
      instructions: preset.instructions,
    }));
  };
  const editInstruction = (key, next) => {
    setPresetId("custom");
    setForm((current) => ({ ...current, [key]: next }));
  };
  const set = (key, next) => setForm((f) => ({ ...f, [key]: next }));
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const {
        provider,
        baseUrl,
        modelConnectionId,
        model,
        modelRouting,
        ...settings
      } = form;
      if (
        modelRouting === "fixed" &&
        (!modelConnectionId || !model) &&
        !waitingForModel
      )
        throw new Error(
          "请先在设置与连接的共享模型库接入模型，再选择固定模型。",
        );
      await onSave({
        ...settings,
        ...(modelConnectionId ? { modelConnectionId, model } : {}),
        ...(!value ||
        routingTouched ||
        modelRouting !== (value.modelRouting || "fixed")
          ? { modelRouting }
          : {}),
        botKind: form.botKind === "legacy" ? undefined : form.botKind,
        keywords: keywords
          .split(/[,，\n]/)
          .map((word) => word.trim())
          .filter(Boolean),
        extraBody: JSON.parse(extra || "{}"),
        allowedDomains: domains
          .split(/[\n,]/)
          .map((d) => d.trim())
          .filter(Boolean),
      });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={value ? `设置 ${value.name}` : "创建你的 Bot"}
      subtitle="设置职责、工作权限和模型使用方式。"
      onClose={onClose}
      className="bot-setup-modal"
      wide
    >
      <form onSubmit={submit} className="bot-setup-form">
        <div className="form-grid">
          <Field label="Bot 名称">
            <input
              required
              value={form.name}
              onChange={(e) => set("name", e.target.value)}
              placeholder="例如：小易、研究员、审核员"
              maxLength={60}
            />
          </Field>
          <Field label="角色 / 专长">
            <input
              value={form.role}
              onChange={(e) => editInstruction("role", e.target.value)}
            />
          </Field>
        </div>
        <AvatarPicker
          value={form}
          onChange={(next) => setForm((current) => ({ ...current, ...next }))}
        />
        {!value && (
          <>
            <Field
              label="Bot 类型"
              hint="主 Bot 自动创建工作区；成员沿用所属主 Bot 的工作目录。"
            >
              <select
                aria-label="Bot 类型"
                value={form.botKind}
                onChange={(e) =>
                  setForm({
                    ...form,
                    botKind: e.target.value,
                    reviewerId: "",
                    teamManagement:
                      e.target.value === "member" ? "disabled" : "enabled",
                  })
                }
              >
                <option value="main">主 Bot（新建工作区）</option>
                <option value="member">工作区成员</option>
              </select>
            </Field>
            {form.botKind === "member" && (
              <Field label="所属 Bot 工作区">
                <select
                  required
                  aria-label="所属 Bot 工作区"
                  value={form.botWorkspaceId}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      botWorkspaceId: e.target.value,
                      reviewerId: "",
                    })
                  }
                >
                  <option value="">请选择主 Bot 的工作区</option>
                  {(state.botWorkspaces || []).map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}
          </>
        )}
        {value?.botWorkspaceId && (
          <p className="workspace-help">
            所属工作区：
            {
              state.botWorkspaces?.find((s) => s.id === value.botWorkspaceId)
                ?.name
            }
            。
            {value.botKind === "member"
              ? "由该主 Bot 调度；跨工作区使用请复制。"
              : "工作目录可在侧栏文件夹按钮中设置。"}
          </p>
        )}
        <div className="instruction-presets">
          <div className="instruction-presets-heading">
            <Sparkles size={16} />
            <strong>内置助手</strong>
            <span>{BOT_PRESETS.length} 种工作方向</span>
          </div>
          <Field
            label="工作指令模板"
            hint="选择后会替换角色和工作指令，可继续修改；保存 Bot 后生效。"
          >
            <select
              value={presetId}
              onChange={(e) => selectPreset(e.target.value)}
            >
              <option value="custom">自定义（保留当前指令）</option>
              {BOT_PRESETS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.role}
                </option>
              ))}
            </select>
          </Field>
          <p className="instruction-preset-description" role="status">
            {selectedPreset?.description ||
              "当前使用自定义指令，可直接编辑下方的职责和工作方式。"}
          </p>
          {beforePreset && (
            <button
              type="button"
              className="instruction-preset-undo"
              onClick={() => {
                setForm((current) => ({
                  ...current,
                  role: beforePreset.role,
                  instructions: beforePreset.instructions,
                }));
                setPresetId(beforePreset.presetId);
                setBeforePreset(null);
              }}
            >
              撤销套用模板
            </button>
          )}
        </div>
        <Field
          label="工作指令"
          hint="填写长期职责与通用交付标准；网站或某项任务的专属要求放在相应任务中。"
        >
          <textarea
            rows={8}
            value={form.instructions}
            onChange={(e) => editInstruction("instructions", e.target.value)}
            placeholder="你是一位认真核对来源的研究员…"
          />
        </Field>
        <Field
          label="能力关键词"
          hint="介绍与检索用，最多 16 个，以逗号分隔。实际派活能力在下方设置。"
        >
          <input
            value={keywords}
            onChange={(event) => setKeywords(event.target.value)}
          />
        </Field>
        <WorkCapabilitiesEditor
          value={form.workCapabilities}
          onChange={(value) => set("workCapabilities", value)}
        />
        <Field
          label="自主团队管理"
          hint="主 Bot 可创建并命名成员、编写工作指令、组建和撤销自己负责的群。新建成员不会自动获得管理权限；工具授权规则继续生效。"
        >
          <select
            value={form.teamManagement}
            disabled={form.botKind === "member"}
            onChange={(event) => set("teamManagement", event.target.value)}
          >
            <option value="auto">跟随群负责人身份</option>
            <option value="enabled">启用（单聊也能组建团队）</option>
            <option value="disabled">关闭</option>
          </select>
        </Field>
        <div className="form-divider">模型使用方式</div>
        <Field
          label="选模方式"
          hint="API 和模型在「设置与连接 → 共享模型库」统一接入。"
        >
          <select
            value={form.modelRouting}
            onChange={(e) => {
              setRoutingTouched(true);
              set("modelRouting", e.target.value);
            }}
          >
            <option value="auto">按任务自动选择（默认）</option>
            <option value="fixed">固定使用一个共享模型</option>
          </select>
        </Field>
        {form.modelRouting === "auto" ? (
          <p className="form-help">
            每项任务按所需能力、复杂度和相对成本选择共享模型。任务数据会发送给所选服务商。
          </p>
        ) : (
          <>
            <Field label="固定使用的共享模型">
              <select
                required={!waitingForModel}
                value={
                  models.find(
                    (m) =>
                      m.connectionId === form.modelConnectionId &&
                      m.model === form.model,
                  )?.id || ""
                }
                onChange={(e) => {
                  const profile = models.find((m) => m.id === e.target.value);
                  if (!profile) return;
                  setRoutingTouched(true);
                  const connection = connections.find(
                    (c) => c.id === profile.connectionId,
                  );
                  setExtra("{}");
                  setForm((current) => ({
                    ...current,
                    modelConnectionId: connection.id,
                    provider: connection.provider,
                    baseUrl: connection.baseUrl,
                    model: profile.model,
                    reasoningEffort: profile.reasoningEffort,
                    reasoningProtocol: profile.reasoningProtocol,
                    webKeySource:
                      connection.provider === "deepseek"
                        ? current.webKeySource
                        : "separate",
                  }));
                }}
              >
                <option value="" disabled>
                  {waitingForModel ? "等待接入可用模型" : "请选择已接入的模型"}
                </option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.connectionName} · {m.model}
                  </option>
                ))}
              </select>
            </Field>
            <ModelReasoning
              value={form}
              Field={Field}
              onChange={(next) =>
                setForm((current) => ({ ...current, ...next }))
              }
            />
          </>
        )}
        <AccessControl
          value={form}
          Field={Field}
          onChange={(next) => setForm((current) => ({ ...current, ...next }))}
        />
        <BotCapabilities
          value={form}
          state={state}
          onChange={(next) => setForm((current) => ({ ...current, ...next }))}
        />
        <div className="form-divider">网络搜索与网页读取</div>
        <Field
          label="搜索与抓取服务"
          hint="此配置独立于推理模型。GLM、Qwen 等模型也能使用 DeepSeek 搜索和抓取。"
        >
          <select
            value={form.webProvider}
            onChange={(e) => set("webProvider", e.target.value)}
          >
            <option value="builtin">内置搜索 + 本机网页读取</option>
            <option value="deepseek">DeepSeek Search + Fetch</option>
          </select>
        </Field>
        {form.webProvider === "deepseek" && (
          <>
            <Field label="搜索服务凭据">
              <select
                value={form.webKeySource}
                onChange={(e) => set("webKeySource", e.target.value)}
              >
                <option value="separate">单独设置 DeepSeek API Key</option>
                <option value="model" disabled={form.provider !== "deepseek"}>
                  复用此 Bot 的 DeepSeek 官方模型 Key
                </option>
              </select>
            </Field>
            {form.webKeySource === "separate" && (
              <Field
                label="DeepSeek 搜索 API Key"
                hint={
                  value?.hasWebKey
                    ? "已加密保存。留空保持不变。"
                    : "使用 DeepSeek 平台的 API Key，与此 Bot 的模型 Key 分开保存。"
                }
              >
                <input
                  type="password"
                  autoComplete="new-password"
                  value={form.webApiKey}
                  onChange={(e) => set("webApiKey", e.target.value)}
                  placeholder={
                    value?.hasWebKey
                      ? "••••••••（已配置）"
                      : "填写 DeepSeek API Key"
                  }
                />
              </Field>
            )}
            {value?.hasWebKey && (
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={Boolean(form.clearWebKey)}
                  onChange={(e) => set("clearWebKey", e.target.checked)}
                />
                移除单独保存的搜索 Key
              </label>
            )}
            <p className="form-help">
              搜索词和待抓取的网址会发送给
              DeepSeek，按成功请求单独计费。网页抓取适用于公开内容，登录后台仍使用本机浏览器。
              <a
                href="https://api-docs.deepseek.com/zh-cn/guides/search/"
                target="_blank"
                rel="noreferrer"
              >
                查看服务说明与价格
              </a>
            </p>
          </>
        )}
        <details className="advanced">
          <summary>
            工具权限与高级设置
            <ChevronDown size={14} />
          </summary>
          <p className="form-help">
            浏览器交互可由审核 Bot
            批准。终端与桌面操作使用你的系统账号权限，工作目录限制只适用于文件工具。
          </p>
          <div className="form-grid">
            {[
              ["browser", "浏览器交互"],
              ["shell", "终端命令"],
              ["desktop", "Windows 桌面"],
            ].map(([key, label]) => (
              <Field key={key} label={label}>
                <select
                  value={form.permissions[key]}
                  onChange={(e) =>
                    set("permissions", {
                      ...form.permissions,
                      [key]: e.target.value,
                    })
                  }
                >
                  <option value="review">审核 Bot 批准，未设置时询问我</option>
                  <option value="ask">每次询问我</option>
                  <option value="auto">允许自主执行</option>
                  <option value="deny">禁止使用</option>
                </select>
              </Field>
            ))}
            <Field label="单聊审核 Bot">
              <select
                value={form.reviewerId || ""}
                onChange={(e) => set("reviewerId", e.target.value)}
              >
                <option value="">未设置</option>
                {state.bots
                  .filter(
                    (b) =>
                      b.id !== form.id &&
                      !(!value && form.botKind === "main") &&
                      (b.botWorkspaceId || "") === (form.botWorkspaceId || ""),
                  )
                  .map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
              </select>
            </Field>
            <Field label="每轮检查间隔（模型步骤）">
              <input
                type="number"
                min={1}
                max={100}
                value={form.maxSteps}
                onChange={(e) => set("maxSteps", Number(e.target.value))}
              />
            </Field>
            <Field label="长任务自动续接">
              <select
                value={String(form.autoContinue)}
                onChange={(e) => set("autoContinue", e.target.value === "true")}
              >
                <option value="true">自动继续处理</option>
                <option value="false">每轮结束后手动继续</option>
              </select>
              <small>
                自动续接保留上下文；输出截断会先自动恢复。需要授权、缺少信息或检测到持续空转时仍会等待。
              </small>
            </Field>
            <Field label="每次启动最多自动续接轮数">
              <input
                type="number"
                min={1}
                max={100}
                value={form.maxAutoRounds}
                onChange={(e) => set("maxAutoRounds", Number(e.target.value))}
              />
            </Field>
            <Field
              label="单次输出长度"
              hint="默认使用模型最大输出额度；这是上限，不要求每次写满。思考可能占用输出额度。发生截断时保留片段，最多自动恢复 3 次。"
            >
              <select
                aria-label="单次输出长度"
                value={form.outputMode}
                onChange={(e) => set("outputMode", e.target.value)}
              >
                <option value="model">使用模型上限（自动）</option>
                <option value="custom">自定义输出上限</option>
              </select>
              {form.outputMode === "custom" ? (
                <input
                  aria-label="自定义输出上限（Token）"
                  type="number"
                  min={1}
                  max={outputSpecification.tokens || undefined}
                  value={form.maxOutputTokens ?? ""}
                  placeholder={
                    outputSpecification.tokens
                      ? String(outputSpecification.tokens)
                      : "填写此 API 支持的 Token 数"
                  }
                  onChange={(e) =>
                    set("maxOutputTokens", Number(e.target.value))
                  }
                />
              ) : (
                <small className="hint">
                  {outputSpecification.tokens
                    ? `当前最大输出：${outputSpecification.tokens.toLocaleString()} Token。`
                    : outputSpecification.providerDefaultMax
                      ? "此接口默认即为模型最大输出，软件不附加较小的限制。"
                      : "此模型或 API 通道的上限尚未核实，使用服务商默认额度；可选择自定义并填写通道上限。"}
                </small>
              )}
              {outputSpecification.source && (
                <a
                  href={outputSpecification.source}
                  target="_blank"
                  rel="noreferrer"
                >
                  查看官方输出规格
                </a>
              )}
            </Field>
            <Field
              label="请求文本预算（字符）"
              hint="自动按已核实的接口容量预留输出空间，DeepSeek 官方长上下文模型使用 200,000 字符，其余默认 60,000。字符不等于 Token；原文仍完整存档。"
            >
              <select
                aria-label="请求文本预算模式"
                value={form.contextMode}
                onChange={(e) => set("contextMode", e.target.value)}
              >
                <option value="auto">自动匹配模型</option>
                <option value="custom">自定义预算</option>
              </select>
              <input
                type="number"
                aria-label="请求文本预算（字符）"
                min={20000}
                max={4000000}
                step={1000}
                value={
                  form.contextMode === "auto"
                    ? contextBudget(form)
                    : form.contextBudget
                }
                disabled={form.contextMode === "auto"}
                onChange={(e) => set("contextBudget", Number(e.target.value))}
              />
            </Field>
          </div>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={Boolean(form.vision)}
              onChange={(e) => set("vision", e.target.checked)}
            />
            启用视觉输入（所选模型需支持图片）
          </label>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={form.permissions.network}
              onChange={(e) =>
                set("permissions", {
                  ...form.permissions,
                  network: e.target.checked,
                })
              }
            />
            允许网络访问
          </label>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={form.permissions.files}
              onChange={(e) =>
                set("permissions", {
                  ...form.permissions,
                  files: e.target.checked,
                })
              }
            />
            允许读写工作目录
          </label>
          <Field
            label="允许访问的域名"
            hint="每行一个域名，也涵盖子域名。网站依赖的登录、接口和 CDN 域名需一并加入；留空允许公开网站，内网访问需在设置开启。"
          >
            <textarea
              rows={2}
              value={domains}
              onChange={(e) => setDomains(e.target.value)}
            />
          </Field>
          <Field
            label="服务商额外参数 JSON"
            hint="例如思考模式等参数，以所选模型的文档为准。"
          >
            <textarea
              className="code-input"
              rows={3}
              value={extra}
              onChange={(e) => setExtra(e.target.value)}
            />
          </Field>
        </details>
        {error && <p className="form-error">{error}</p>}
        <div className="form-actions">
          <Button secondary type="button" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? "保存中…" : "保存 Bot"}
          </Button>
          {value && (
            <button
              className="maintenance-link"
              type="button"
              disabled={busy}
              onClick={onDelete}
            >
              删除 Bot
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}
function GroupForm({ value, state, onClose, onSave, onDelete }) {
  const [form, setForm] = useState({
    name: "",
    description: "",
    members: [],
    leaderId: "",
    reviewerId: "",
    siteOrigin: "",
    allowBotManagement: true,
    ...value,
  });
  const [error, setError] = useState("");
  const selected = state.bots.filter((b) => form.members.includes(b.id));
  const toggle = (bot) => {
    const leader = state.bots.find((b) => b.id === form.leaderId);
    if (
      !form.members.includes(bot.id) &&
      leader &&
      (leader.botWorkspaceId || "") !== (bot.botWorkspaceId || "")
    )
      return setError("群成员需属于同一个 Bot 工作区，请先复制到目标工作区。");
    const members = form.members.includes(bot.id)
      ? form.members.filter((id) => id !== bot.id)
      : [...form.members, bot.id];
    if (members.length > MAX_GROUP_MEMBERS)
      return setError(`每个群组最多 ${MAX_GROUP_MEMBERS} 个 Bot`);
    setForm({
      ...form,
      members,
      leaderId: members.includes(form.leaderId)
        ? form.leaderId
        : members[0] || "",
      reviewerId: members.includes(form.reviewerId) ? form.reviewerId : "",
    });
    setError("");
  };
  return (
    <Modal
      title={value ? "群组设置" : "组建协作群组"}
      subtitle="明确目标，让不同专长的 Bot 一起工作。"
      onClose={onClose}
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await onSave(form);
          } catch (e) {
            setError(e.message);
          }
        }}
      >
        <Field label="群组名称">
          <input
            required
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            placeholder="例如：内容团队"
          />
        </Field>
        <GroupIconPicker
          value={form}
          onChange={(iconId) => setForm({ ...form, iconId })}
        />
        <Field label="共同目标">
          <textarea
            value={form.description}
            onChange={(e) => setForm({ ...form, description: e.target.value })}
            rows={2}
          />
        </Field>
        <Field label="默认网站（可选）">
          <input
            value={form.siteOrigin}
            onChange={(e) => setForm({ ...form, siteOrigin: e.target.value })}
            placeholder="https://example.com"
          />
          <p className="form-help">
            新任务默认使用此网站范围，可在发送前更改；进行中的任务保持原范围。
          </p>
        </Field>
        <div className="field">
          <span>
            选择成员 · {form.members.length}/{MAX_GROUP_MEMBERS}
          </span>
          <div className="member-picker">
            {state.bots.map((b) => (
              <button
                type="button"
                key={b.id}
                className={form.members.includes(b.id) ? "chosen" : ""}
                onClick={() => toggle(b)}
              >
                <Avatar bot={b} />
                <div>
                  <strong>{b.name}</strong>
                  <small>{b.role}</small>
                </div>
                {form.members.includes(b.id) && <Check size={16} />}
              </button>
            ))}
          </div>
        </div>
        <div className="form-grid">
          <Field label="群组负责人">
            <select
              required
              value={form.leaderId}
              onChange={(e) => setForm({ ...form, leaderId: e.target.value })}
            >
              <option value="">选择负责人</option>
              {selected.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="操作审核 Bot">
            <select
              value={form.reviewerId}
              onChange={(e) => setForm({ ...form, reviewerId: e.target.value })}
            >
              <option value="">未设置</option>
              {selected.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <p className="form-help">
          群消息默认发给全体成员，也可单独指定成员。负责人负责协调工作，并担任群管理员。审核
          Bot 通过具体操作后，执行者可以自动继续；审核者不能批准自己的操作。
        </p>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={form.allowBotManagement}
            onChange={(e) =>
              setForm({ ...form, allowBotManagement: e.target.checked })
            }
          />
          允许负责人自主创建 Bot、组建团队、邀请成员和撤销已结束的群聊
        </label>
        <AccessControl
          group
          value={form}
          Field={Field}
          onChange={(next) => setForm((current) => ({ ...current, ...next }))}
        />
        {error && <p className="form-error">{error}</p>}
        <div className="form-actions">
          <Button secondary type="button" onClick={onClose}>
            取消
          </Button>
          <Button type="submit">保存群组</Button>
          {value && (
            <button
              className="maintenance-link"
              type="button"
              onClick={onDelete}
            >
              删除群组
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}
function KnowledgeForm({ kind, value, state, onClose, onSave, onDelete }) {
  const [form, setForm] = useState({
    scope: "",
    category: kind === "skills" ? "procedure" : "context",
    siteOrigin: "",
    groupId: "",
    title: "",
    name: "",
    description: "",
    content: "",
    skillKind:
      value?.skillKind ||
      (value?.scope === "global" || value?.scope?.startsWith("bot:")
        ? "general"
        : "scoped"),
    requirements: "",
    parameters: "",
    ...value,
    baseSkillId: value?.baseSkill?.id || "",
    generalReviewed: false,
    ...(value?.scope?.startsWith("site:")
      ? { scope: "site", siteOrigin: value.scope.slice(5) }
      : {}),
  });
  const [versions, setVersions] = useState(null);
  const [error, setError] = useState("");
  const skill = kind === "skills";
  const editing = form.id ? value : null;
  const base = state.skills.find((item) => item.id === form.baseSkillId);
  const set = (k, v) =>
    setForm({
      ...form,
      [k]: v,
      generalReviewed: k === "generalReviewed" ? v : false,
    });
  return (
    <Modal
      title={`${editing ? "编辑" : "添加"}${skill ? "技能" : "记忆"}`}
      onClose={onClose}
      wide
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            const origin =
              form.scope === "site"
                ? new URL(form.siteOrigin).origin
                : form.siteOrigin;
            await onSave({
              ...form,
              scope: form.scope === "site" ? `site:${origin}` : form.scope,
              siteOrigin: origin,
            });
          } catch (e) {
            setError(e.message);
          }
        }}
      >
        {editing &&
          (editing.scopeVersion !== 1 ||
            (skill &&
              (editing.skillPolicyVersion !== 1 ||
                editing.status === "needs_review"))) && (
            <p className="form-help">
              旧记录已保留，确认类型和范围前不会自动提供给 Bot。
            </p>
          )}
        {editing?.suggestedScope && (
          <p className="form-help">
            Bot 建议共享至：{scopeName(editing.suggestedScope, state)}
            。目前仍只在原任务使用，请核对内容后选择范围并保存。
          </p>
        )}
        {skill && form.derivedFromSkillId && !editing && (
          <p className="form-help">
            正在提炼一份新的通用流程，原技能保持原范围。只写可复用步骤，固定网址、栏目、文件路径和任务要求请留在专属技能中。
          </p>
        )}
        {skill && (
          <Field label="技能类型">
            <select
              value={form.skillKind}
              onChange={(e) =>
                setForm({
                  ...form,
                  skillKind: e.target.value,
                  scope: "",
                  siteOrigin: "",
                  groupId: "",
                  requirements: "",
                  baseSkillId: "",
                  generalReviewed: false,
                })
              }
            >
              <option value="scoped">专属技能 · 网站、群组或任务使用</option>
              <option
                value="general"
                disabled={Boolean(
                  editing &&
                  editing.scope !== "global" &&
                  !editing.scope.startsWith("bot:"),
                )}
              >
                通用流程 · 可跨任务复用
              </option>
            </select>
          </Field>
        )}
        {!skill && (
          <Field label="内容类型">
            <select
              value={form.category}
              onChange={(e) =>
                setForm({
                  ...form,
                  category: e.target.value,
                  scope: "",
                  groupId: "",
                  siteOrigin: "",
                  generalReviewed: false,
                })
              }
            >
              <option value="context">
                背景或要求 · 按群组、网站或任务隔离
              </option>
              <option value="preference">通用偏好 · 可跨任务共享</option>
            </select>
          </Field>
        )}
        <div className="form-grid">
          <Field label={skill ? "技能名称" : "记忆标题"}>
            <input
              required
              value={skill ? form.name : form.title}
              onChange={(e) => set(skill ? "name" : "title", e.target.value)}
            />
          </Field>
          <Field label="可访问范围">
            <select
              required
              value={form.scope}
              onChange={(e) =>
                setForm({
                  ...form,
                  scope: e.target.value,
                  groupId: "",
                  siteOrigin: "",
                  generalReviewed: false,
                })
              }
            >
              <ScopeOptions
                state={state}
                category={form.category}
                skillKind={skill ? form.skillKind : undefined}
                personalScope={
                  !skill && editing?.status === "personal"
                    ? editing.scope
                    : undefined
                }
              />
              {form.scope.startsWith("task:") &&
                !state.tasks.some((t) => `task:${t.id}` === form.scope) && (
                  <option value={form.scope}>
                    原任务 · {form.scope.slice(5)}
                  </option>
                )}
            </select>
          </Field>
        </div>
        {(form.scope === "site" || form.scope.startsWith("group:")) && (
          <Field
            label={form.scope === "site" ? "网站地址" : "仅用于此网站（可选）"}
          >
            <input
              required={form.scope === "site"}
              value={form.siteOrigin}
              onChange={(e) => set("siteOrigin", e.target.value)}
              placeholder="https://example.com"
            />
          </Field>
        )}
        {form.scope === "site" && (
          <Field label="仅在此群组使用（可选）">
            <select
              value={form.groupId}
              onChange={(e) => set("groupId", e.target.value)}
            >
              <option value="">该网站的所有任务</option>
              {state.groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        <p className="form-help">
          {skill
            ? "通用流程保存方法，专属技能保存实际要求和参数。复用流程不会把任务结果写回公共模板。"
            : "通用偏好只应包含语言、表达习惯等共性规则。具体文章、客户、网站的要求请保存到对应范围。任务记忆只供该任务及其后续委派使用。"}
        </p>
        {skill && (
          <Field label="用途简介">
            <input
              value={form.description}
              onChange={(e) => set("description", e.target.value)}
            />
          </Field>
        )}
        {skill && form.skillKind === "scoped" && (
          <Field label="复用通用流程（可选）">
            <select
              aria-label="复用通用流程（可选）"
              value={form.baseSkillId}
              onChange={(e) => set("baseSkillId", e.target.value)}
            >
              <option value="">独立操作流程</option>
              {state.skills
                .filter(
                  (item) =>
                    item.skillKind === "general" &&
                    item.skillPolicyVersion === 1 &&
                    item.status === "confirmed" &&
                    item.generalReviewHash &&
                    item.id !== form.id,
                )
                .map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} · v{item.version} ·{" "}
                    {scopeName(item.scope, state)}
                  </option>
                ))}
              {form.baseSkillId &&
                (!base ||
                  base.status !== "confirmed" ||
                  base.skillKind !== "general") && (
                  <option value={form.baseSkillId}>
                    原基础流程已失效，请重新选择
                  </option>
                )}
            </select>
            {editing?.baseSkill?.id === form.baseSkillId && (
              <p className="form-help">
                已固定基础流程 v{editing.baseSkill.version}
                ；后续改版不会自动改变本技能。
              </p>
            )}
            {editing?.baseSkill?.id === form.baseSkillId &&
              base?.version !== editing.baseSkill.version && (
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={Boolean(form.refreshBase)}
                    onChange={(e) => set("refreshBase", e.target.checked)}
                  />
                  更新基础流程到当前已确认版本
                </label>
              )}
          </Field>
        )}
        {skill && (
          <Field
            label={
              form.skillKind === "general"
                ? "流程参数说明（不填实际值）"
                : "实际参数（仅当前范围）"
            }
          >
            <textarea
              rows={2}
              value={form.parameters}
              onChange={(e) => set("parameters", e.target.value)}
              placeholder={
                form.skillKind === "general"
                  ? "{{site_origin}}：当前任务的网站；{{output_path}}：本任务的输出路径"
                  : "例如：本网站地址、文章栏目、输出文件位置"
              }
            />
          </Field>
        )}
        {skill && form.skillKind === "scoped" && (
          <Field label="专属要求（仅当前范围）">
            <textarea
              rows={3}
              value={form.requirements}
              onChange={(e) => set("requirements", e.target.value)}
              placeholder="本网站、群组或任务需要遵循的要求，不会写入通用流程。"
            />
          </Field>
        )}
        <Field label={skill ? "操作说明 · 支持 Markdown" : "内容"}>
          <textarea
            rows={10}
            value={form.content}
            onChange={(e) => set("content", e.target.value)}
            required={!skill || !form.baseSkillId}
            placeholder={
              skill
                ? "适用场景\n输入材料\n执行步骤\n结果验证\n失败处理"
                : "写下要持续记住的偏好、知识或事实，并标注来源。"
            }
          />
        </Field>
        {skill && form.skillKind === "general" && (
          <label className="check-row">
            <input
              type="checkbox"
              required
              checked={form.generalReviewed}
              onChange={(e) => set("generalReviewed", e.target.checked)}
            />
            我已确认这是通用方法，已移除网站、群组、任务的专属要求和实际参数
          </label>
        )}
        {skill &&
          editing &&
          editing.scope !== "global" &&
          !editing.scope.startsWith("bot:") && (
            <Button
              secondary
              type="button"
              onClick={() => {
                setError("");
                setForm({
                  category: "procedure",
                  skillKind: "general",
                  scope: "global",
                  name: "",
                  description: "",
                  content: "",
                  requirements: "",
                  parameters: "",
                  groupId: "",
                  siteOrigin: "",
                  baseSkillId: "",
                  generalReviewed: false,
                  derivedFromSkillId: editing.id,
                });
              }}
            >
              提炼为通用流程
            </Button>
          )}
        {editing && (
          <details
            onToggle={async (e) => {
              if (e.target.open)
                setVersions(await api("versions", { id: editing.id }));
            }}
          >
            <summary className="history-summary">
              <History size={15} />
              查看历史版本
            </summary>
            {skill && (
              <p className="form-help">
                恢复内容不会扩大当前范围；通用流程恢复后需要重新确认才能复用。
              </p>
            )}
            {versions?.map((v) => (
              <div className="version-row" key={v.id}>
                <span>
                  v{v.snapshot.version} · {fmt(v.createdAt)}
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await api("restore-version", { id: v.id });
                      onClose();
                      location.reload();
                    } catch (error) {
                      setError(error.message);
                    }
                  }}
                >
                  恢复此版本
                </button>
              </div>
            ))}
            {versions?.length === 0 && (
              <p className="form-help">还没有历史版本</p>
            )}
          </details>
        )}
        {error && <p className="form-error">{error}</p>}
        <div className="form-actions">
          {editing && (
            <Button
              danger
              secondary
              type="button"
              icon={Trash2}
              onClick={onDelete}
            >
              删除
            </Button>
          )}
          <span className="spacer" />
          <Button secondary type="button" onClick={onClose}>
            取消
          </Button>
          <Button type="submit">保存</Button>
        </div>
      </form>
    </Modal>
  );
}
function ScheduleForm({ value, initial, state, onClose, onSave }) {
  const submitting = useRef(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    name: "",
    prompt: "",
    conversationId: state.bots[0] ? `bot:${state.bots[0].id}` : "",
    kind: "daily",
    weekdays: value?.kind === "interval" ? value.weekdays : [1, 2, 3, 4, 5],
    at: new Date(Date.now() + 3600000).toISOString(),
    time: "09:00",
    minutes: 60,
    timeZone: "Asia/Shanghai",
    enabled: true,
    ...initial,
    ...value,
  });
  const [error, setError] = useState("");
  const set = (k, v) => setForm({ ...form, [k]: v });
  return (
    <Modal
      title={value?.id ? "编辑自动任务" : "创建自动任务"}
      subtitle="描述目标，Bot 会在指定时间自主规划和执行。"
      onClose={onClose}
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (submitting.current) return;
          submitting.current = true;
          setSaving(true);
          try {
            await onSave({
              ...form,
              botId: form.conversationId.startsWith("bot:")
                ? form.conversationId.slice(4)
                : null,
            });
          } catch (e) {
            setError(e.message);
          } finally {
            submitting.current = false;
            setSaving(false);
          }
        }}
      >
        <Field label="任务名称">
          <input
            required
            value={form.name}
            onChange={(e) => set("name", e.target.value)}
          />
        </Field>
        <Field label="交给谁执行">
          <select
            value={form.conversationId}
            onChange={(e) =>
              setForm({
                ...form,
                conversationId: e.target.value,
                siteOrigin: undefined,
              })
            }
          >
            {state.bots.map((b) => (
              <option key={b.id} value={`bot:${b.id}`}>
                {b.name}
              </option>
            ))}
            {state.groups.map((g) => (
              <option key={g.id} value={`group:${g.id}`}>
                {g.name} · 群组
              </option>
            ))}
          </select>
        </Field>
        <Field label="计划使用的网站（可选）">
          <input
            value={
              form.siteOrigin ??
              state.groups.find((g) => `group:${g.id}` === form.conversationId)
                ?.siteOrigin ??
              ""
            }
            onChange={(e) => set("siteOrigin", e.target.value)}
            placeholder="https://example.com"
          />
          <p className="form-help">
            每次执行创建独立任务，使用此网站的记忆，不自动带入上次执行的任务要求。
          </p>
        </Field>
        <Field label="任务目标">
          <textarea
            required
            rows={4}
            value={form.prompt}
            onChange={(e) => set("prompt", e.target.value)}
            placeholder="每天检查…，完成后把结果告诉我。"
          />
        </Field>
        <div className="form-grid">
          <Field label="执行频率">
            <select
              value={form.kind}
              onChange={(e) => set("kind", e.target.value)}
            >
              <option value="daily">每天</option>
              <option value="weekly">每周</option>
              <option value="once">仅一次</option>
              <option value="interval">固定间隔</option>
              <option value="webhook">收到事件（Webhook）</option>
            </select>
          </Field>
          {form.kind !== "webhook" && (
            <Field label={form.kind === "interval" ? "间隔分钟" : "执行时间"}>
              {form.kind === "once" ? (
                <input
                  type="datetime-local"
                  required
                  value={zonedInput(form.at, form.timeZone)}
                  onChange={(e) => {
                    try {
                      set("at", zonedTimestamp(e.target.value, form.timeZone));
                      setError("");
                    } catch (error) {
                      setError(error.message);
                    }
                  }}
                />
              ) : form.kind !== "interval" ? (
                <input
                  type="time"
                  required
                  value={form.time}
                  onChange={(e) => set("time", e.target.value)}
                />
              ) : (
                <input
                  type="number"
                  required
                  min={1}
                  value={form.minutes}
                  onChange={(e) => set("minutes", Number(e.target.value))}
                />
              )}
            </Field>
          )}
        </div>
        {form.kind === "interval" && (
          <div className="form-grid">
            <Field label="每天开始（可选）">
              <input
                type="time"
                value={form.windowStart || ""}
                onChange={(e) => set("windowStart", e.target.value)}
              />
            </Field>
            <Field label="每天结束（可选）">
              <input
                type="time"
                value={form.windowEnd || ""}
                onChange={(e) => set("windowEnd", e.target.value)}
              />
            </Field>
            <p className="form-help">
              例如每 60 分钟、09:05–21:05，从 09:05
              开始。时段外不执行，重启后也不在休息时段补跑。
            </p>
          </div>
        )}
        {(form.kind === "weekly" || form.kind === "interval") && (
          <fieldset className="weekday-picker">
            <legend>执行日</legend>
            {WEEKDAYS.map((label, day) => (
              <label key={day}>
                <input
                  type="checkbox"
                  checked={(form.weekdays || [0, 1, 2, 3, 4, 5, 6]).includes(
                    day,
                  )}
                  onChange={(e) =>
                    set(
                      "weekdays",
                      e.target.checked
                        ? [...(form.weekdays || [0, 1, 2, 3, 4, 5, 6]), day]
                        : (form.weekdays || [0, 1, 2, 3, 4, 5, 6]).filter(
                            (d) => d !== day,
                          ),
                    )
                  }
                />
                {label}
              </label>
            ))}
          </fieldset>
        )}
        {form.kind === "webhook" && (
          <p className="form-help">
            保存后点击“连接事件”生成专用触发地址和密钥。邮件、微信等须通过已接入的服务将事件发送到此入口；仅创建计划不会自动连接账号。本地模式只能由本机服务触发，外部事件需配置可达的云端执行器或可信转发服务。
          </p>
        )}
        <Field label="计划时区">
          <select
            value={form.timeZone}
            onChange={(e) => set("timeZone", e.target.value)}
          >
            {[
              ...new Set([
                form.timeZone,
                "Asia/Shanghai",
                "Asia/Hong_Kong",
                "Asia/Tokyo",
                "America/New_York",
                "America/Los_Angeles",
                "Europe/London",
                "UTC",
              ]),
            ].map((zone) => (
              <option key={zone}>{zone}</option>
            ))}
          </select>
        </Field>
        <p className="form-help">
          本地模式需执行器运行；关闭窗口后可驻留托盘，彻底退出后下次启动补跑最近一次。一次性计划触发后自动停用。
        </p>
        {error && <p className="form-error">{error}</p>}
        <div className="form-actions">
          <Button secondary type="button" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? "正在保存…" : "保存自动任务"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
function ScheduleWebhook({ value, onClose }) {
  const [connection, setConnection] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`连接事件 · ${value.name}`} onClose={onClose}>
      <p className="form-help">
        触发方发送 POST，使用请求头 X-Xiaoyi-Trigger-Key。每个事件提供唯一
        eventId，重试使用同一 ID；data 是 Bot
        要处理的内容。上一项工作未结束时返回 429，发送方应稍后重试。
      </p>
      <pre className="webhook-example">
        {
          '{"eventId":"mail-unique-id","data":{"subject":"邮件标题","text":"邮件内容"}}'
        }
      </pre>
      <p className="form-help">
        密钥只交给可信的事件服务，不发到 Bot
        聊天。生成新密钥后原密钥立即失效。邮件或微信需要实际配置事件服务，本地地址不会自动暴露到公网。
      </p>
      {connection && (
        <>
          <Field label="触发地址">
            <input
              readOnly
              value={connection.url}
              onFocus={(e) => e.target.select()}
            />
          </Field>
          <Field label="专用密钥（仅本次显示）">
            <input type="password" readOnly value={connection.key} />
            <Button
              secondary
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(connection.key);
                } catch {
                  setError("复制失败，请检查浏览器剪贴板权限。");
                }
              }}
            >
              复制密钥
            </Button>
          </Field>
        </>
      )}
      {error && <p className="form-error">{error}</p>}
      <div className="form-actions">
        <Button secondary onClick={onClose}>
          关闭
        </Button>
        <Button
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError("");
            try {
              setConnection(await api(`schedules/${value.id}/webhook-key`, {}));
            } catch (e) {
              setError(e.message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {value.webhookConfigured || connection
            ? "重置触发密钥"
            : "生成触发密钥"}
        </Button>
      </div>
    </Modal>
  );
}
function Settings({ state, mutate, onEditWorkspace, notify }) {
  const [testing, setTesting] = useState("");
  const [autoStart, setAutoStart] = useState(false);
  const [connection, setConnection] = useState({
    name: "",
    origin: "",
    secret: "",
    botIds: [],
    header: "Authorization",
    prefix: "Bearer ",
  });
  const [showConnection, setShowConnection] = useState(false);
  useEffect(() => {
    window.xiaoyiDesktop?.info().then((info) => setAutoStart(info.autoStart));
  }, []);
  return (
    <>
      <PageHeading
        eyebrow="YOUR WORKSPACE, YOUR RULES"
        title="设置与连接"
        detail="模型、工具和运行方式，由你掌握。"
      />
      <div id="shared-model-library">
        <AgentModelSettings
          state={state}
          mutate={mutate}
          notify={notify}
          Button={Button}
          Field={Field}
          Modal={Modal}
        />
      </div>
      <ExecutionSettings />
      <section className="settings-section">
        <h2>声音提醒</h2>
        <div className="setting-row">
          <div>
            <strong>任务完成提示音</strong>
            <small>
              交给 Bot
              的任务完成时响一声。成员交接不重复响；桌面版留在托盘时也会提醒。
            </small>
          </div>
          <input
            aria-label="任务完成提示音"
            type="checkbox"
            checked={state.settings.completionSound !== false}
            onChange={(e) =>
              mutate("settings", { completionSound: e.target.checked })
            }
          />
        </div>
        <Field label="提示音音量">
          <input
            aria-label="提示音音量"
            type="range"
            min="0"
            max="1"
            step="0.05"
            value={state.settings.completionVolume ?? 0.35}
            onChange={(e) =>
              mutate("settings", { completionVolume: Number(e.target.value) })
            }
          />
        </Field>
        <Button
          secondary
          onClick={() =>
            playCompletionSound(state.settings.completionVolume ?? 0.35).catch(
              (e) => notify(e.message),
            )
          }
        >
          试听提示音
        </Button>
        {!window.xiaoyiDesktop && (
          <p className="form-help">
            浏览器版需先点击页面启用声音，并保持页面打开。
          </p>
        )}
      </section>
      <WebsiteSettings state={state} mutate={mutate} />
      <section className="settings-section">
        <h2>操作授权</h2>
        <Field
          label="统一授权模式"
          hint="跨文件按跨工作区处理。一次授权只针对当前操作；修改模式也会影响正在准备但尚未提交的操作。"
        >
          <select
            value={state.settings.operationPolicy || ""}
            onChange={(e) =>
              mutate("settings", { operationPolicy: e.target.value })
            }
          >
            <option value="" disabled>
              尚未选择统一模式，沿用现有 Bot 权限
            </option>
            {OPERATION_POLICIES.map((policy) => (
              <option key={policy.id} value={policy.id}>
                {policy.label}
                {policy.id === "balanced" ? "（推荐）" : ""}
              </option>
            ))}
          </select>
        </Field>
        <p>
          {OPERATION_POLICIES.find(
            (p) => p.id === state.settings.operationPolicy,
          )?.description ||
            "选择一档后，对当前执行环境中的所有 Bot 和临时 Agent 生效。本地与云端分别保存。"}
        </p>
        <p className="form-help">
          Bot
          禁用的工具仍不可用。启用统一模式后，终端命令和电脑输入无法保证只影响工作区，始终单独授权；网站发布、媒体
          API 继续遵循各 Bot
          的工具权限与审核规则。文件工具不递归删除文件夹，应用数据库和凭据目录不向
          Bot 开放。
        </p>
      </section>
      {state.bots.some((b) => b.webProvider === "deepseek") && (
        <section className="settings-section">
          <h2>网页搜索连接</h2>
          <p>测试会向 DeepSeek 发起一次搜索请求，费用按服务商规则计算。</p>
          {state.bots
            .filter((b) => b.webProvider === "deepseek")
            .map((b) => (
              <div className="setting-row" key={b.id}>
                <strong>{b.name}</strong>
                <Button
                  secondary
                  disabled={Boolean(testing)}
                  onClick={async () => {
                    setTesting(b.id);
                    try {
                      notify((await mutate("web-test", { botId: b.id })).note);
                    } catch {
                    } finally {
                      setTesting("");
                    }
                  }}
                >
                  {testing === b.id ? "搜索测试中…" : "测试搜索"}
                </Button>
              </div>
            ))}
        </section>
      )}
      <StorageSettings Button={Button} Field={Field} />
      <McpSettings
        state={state}
        mutate={mutate}
        Button={Button}
        Field={Field}
        Modal={Modal}
        notify={notify}
      />
      <section className="settings-section">
        <h2>
          {state.runtime.executionMode === "cloud"
            ? "服务器运行环境"
            : "本地运行"}
        </h2>
        <div className="setting-row">
          <div>
            <strong>数据目录</strong>
            <small className="path-text">{state.runtime.dataDirectory}</small>
          </div>
        </div>
        <div className="setting-row">
          <div>
            <strong>Bot 工作目录</strong>
            <small className="path-text">{state.settings.workspace}</small>
          </div>
          <div className="workspace-setting-actions">
            {state.runtime.executionMode !== "cloud" &&
              window.xiaoyiDesktop?.openWorkspace && (
                <Button
                  secondary
                  onClick={async () => {
                    try {
                      await window.xiaoyiDesktop.openWorkspace();
                    } catch (error) {
                      notify(`打开文件夹失败：${error.message}`);
                    }
                  }}
                >
                  打开文件夹
                </Button>
              )}
            <Button secondary icon={FolderOpen} onClick={onEditWorkspace}>
              更改工作区域
            </Button>
          </div>
        </div>
        <div className="setting-row">
          <div>
            <strong>允许访问本地网络</strong>
            <small>允许 Bot 工具访问 localhost、局域网设备和本地服务。</small>
          </div>
          <input
            aria-label="允许访问本地网络"
            type="checkbox"
            checked={state.settings.allowLocalNetwork}
            onChange={(e) =>
              mutate("settings", { allowLocalNetwork: e.target.checked })
            }
          />
        </div>
        {window.xiaoyiDesktop && state.runtime.executionMode !== "cloud" ? (
          <div className="setting-row">
            <div>
              <strong>登录 Windows 时启动</strong>
              <small>关闭窗口后留在系统托盘；退出请使用托盘菜单。</small>
            </div>
            <input
              aria-label="登录时启动"
              type="checkbox"
              checked={autoStart}
              onChange={async (e) => {
                await window.xiaoyiDesktop.setAutoStart(e.target.checked);
                setAutoStart(e.target.checked);
              }}
            />
          </div>
        ) : (
          <div className="info-banner">
            <Clock3 size={18} />
            <span>
              {state.runtime.executionMode === "cloud"
                ? "任务在服务器上执行；本机退出不会关闭服务器。"
                : "当前为浏览器界面。桌面版提供托盘常驻和登录自启。"}
            </span>
          </div>
        )}
      </section>
      <section className="settings-section">
        <h2>本地 OCR</h2>
        <p>
          识别引擎和语言数据已随软件提供。上传扫描版 PDF、PNG、JPEG、WebP
          后自动识别文字，无需 API Key 或视觉模型。
        </p>
        <Field
          label="OCR 识别语言"
          hint="默认识别简体中文和英文。数字、表格和模糊文字请核对原图。"
        >
          <select
            value={state.settings.ocrLanguage || "zh-en"}
            onChange={(event) =>
              mutate("settings", { ocrLanguage: event.target.value })
            }
          >
            <option value="zh-en">简体中文 + English</option>
            <option value="zh-hant-en">繁體中文 + English</option>
            <option value="en">English</option>
          </select>
        </Field>
      </section>
      <MediaSettings
        state={state}
        mutate={mutate}
        notify={notify}
        Button={Button}
        Field={Field}
        Modal={Modal}
      />
      <section className="settings-section" id="application-connections">
        <div className="inline-heading">
          <h2>应用接口连接</h2>
          <Button secondary icon={Plus} onClick={() => setShowConnection(true)}>
            添加连接
          </Button>
        </div>
        <p>
          给指定 Bot 提供受域名限制的接口凭据，例如网站管理 API。浏览器登录由各
          Bot 的独立浏览器保存。
        </p>
        {state.connections.map((c) => (
          <div className="setting-row" key={c.id}>
            <div>
              <strong>{c.name}</strong>
              <small>
                {c.origin} · {c.botIds.length} 个 Bot 可用
              </small>
            </div>
            <ShieldCheck size={19} />
          </div>
        ))}
      </section>
      <p className="build-note">小易 Bot {state.version} · 本地智能体工作台</p>
      {showConnection && (
        <Modal title="添加应用连接" onClose={() => setShowConnection(false)}>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await mutate("connections", connection);
                setShowConnection(false);
                setConnection({
                  name: "",
                  origin: "",
                  secret: "",
                  botIds: [],
                  header: "Authorization",
                  prefix: "Bearer ",
                });
              } catch {}
            }}
          >
            <Field label="连接名称">
              <input
                required
                value={connection.name}
                onChange={(e) =>
                  setConnection({ ...connection, name: e.target.value })
                }
              />
            </Field>
            <Field label="目标站点 Origin">
              <input
                required
                type="url"
                placeholder="https://example.com"
                value={connection.origin}
                onChange={(e) =>
                  setConnection({ ...connection, origin: e.target.value })
                }
              />
            </Field>
            <Field label="密钥 / Token">
              <input
                required
                type="password"
                autoComplete="new-password"
                value={connection.secret}
                onChange={(e) =>
                  setConnection({ ...connection, secret: e.target.value })
                }
              />
            </Field>
            <div className="form-grid">
              <Field label="请求头名称">
                <input
                  value={connection.header}
                  onChange={(e) =>
                    setConnection({ ...connection, header: e.target.value })
                  }
                />
              </Field>
              <Field label="前缀（包含空格）">
                <input
                  value={connection.prefix}
                  onChange={(e) =>
                    setConnection({ ...connection, prefix: e.target.value })
                  }
                />
              </Field>
            </div>
            <Field label="授权给哪些 Bot">
              <div>
                {state.bots.map((b) => (
                  <label className="checkbox" key={b.id}>
                    <input
                      type="checkbox"
                      checked={connection.botIds.includes(b.id)}
                      onChange={(e) =>
                        setConnection({
                          ...connection,
                          botIds: e.target.checked
                            ? [...connection.botIds, b.id]
                            : connection.botIds.filter((id) => id !== b.id),
                        })
                      }
                    />
                    {b.name}
                  </label>
                ))}
              </div>
            </Field>
            <div className="form-actions">
              <Button type="submit">保存连接</Button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
function TaskDetail({
  detail,
  state,
  onClose,
  onRefresh,
  onAction,
  onReconcile,
}) {
  const { events } = detail;
  const liveTask = state.tasks.find((t) => t.id === detail.task.id);
  const task =
    liveTask && liveTask.updatedAt >= detail.task.updatedAt
      ? liveTask
      : detail.task;
  const deliveryFiles = new Map((detail.artifacts || []).map((a) => [a.id, a]));
  for (const artifact of state.artifacts.filter((a) => a.taskId === task.id))
    deliveryFiles.set(artifact.id, artifact);
  const [note, setNote] = useState("");
  return (
    <Modal
      title="任务详情"
      subtitle={`${actorFor(state, task.botId)?.name || task.agent?.name || "Bot"} · ${fmt(task.createdAt)}`}
      onClose={onClose}
      wide
    >
      <div className="task-detail-goal">
        <Status status={task.status} pauseReason={task.pauseReason} />
        <AgentBadge task={task} state={state} />
        <p>{task.goal}</p>
      </div>
      {task.agent && (
        <p className="form-help">
          由 {actorFor(state, task.agent.ownerBotId)?.name || "主 Bot"}{" "}
          临时创建，工具权限和可读记忆继承主 Bot。回收后保留任务日志与交付文件。
        </p>
      )}
      <AgentModel task={task} state={state} detail />
      {task.modelSelection && (
        <p className="form-help">
          本任务模型：{task.modelSelection.model} · {task.modelSelection.reason}
        </p>
      )}
      {task.knowledgeContext && (
        <p className="form-help">
          背景范围：
          {task.knowledgeContext.groupId
            ? state.groups.find((g) => g.id === task.knowledgeContext.groupId)
                ?.name || "来源群组"
            : "单聊"}{" "}
          · {task.knowledgeContext.siteOrigin || "未指定网站"} ·{" "}
          {task.knowledgeContext.linkedTaskIds?.length
            ? `沿用 ${task.knowledgeContext.linkedTaskIds.length} 项已完成任务`
            : "独立任务背景"}
        </p>
      )}
      {task.contextState && (
        <p className="form-help">
          最近请求文本 {task.contextState.requestCharacters?.toLocaleString()} /{" "}
          {task.contextState.budgetCharacters?.toLocaleString()} 字符； 已整理{" "}
          {task.contextState.compactions || 0} 次，
          {task.contextState.omittedMessages || 0} 条记录保存在本地供回读。
          {task.contextState.lastInputTokens != null &&
            ` 最近模型实际输入 ${task.contextState.lastInputTokens.toLocaleString()} Token。`}
          {task.contextState.lastOutputTokens != null &&
            ` 最近实际输出 ${task.contextState.lastOutputTokens.toLocaleString()} Token${task.contextState.lastOutputLimit === undefined ? "" : task.contextState.lastOutputLimit == null ? "（额度由服务商决定）" : ` / 输出上限 ${task.contextState.lastOutputLimit.toLocaleString()} Token`}。`}
          {task.contextState.images > 0 &&
            ` 另含 ${task.contextState.images} 张图片。`}
        </p>
      )}
      {task.stageDelivery && (
        <details className="stage-delivery">
          <summary>已交回阶段成果（尚非最终完成）</summary>
          <Markdown>{task.stageDelivery.content}</Markdown>
          <p className="form-help">
            原文引用：{task.stageDelivery.ref}
            {task.stageDelivery.truncated
              ? " · 此处为预览，Bot 可按引用回读完整内容。"
              : ""}
          </p>
        </details>
      )}
      <RuntimeIssueLog key={task.id} taskId={task.id} state={state} />
      {task.result && (
        <div className="agent-task-result">
          <h3>交付结果</h3>
          <Markdown>{task.result}</Markdown>
        </div>
      )}
      {Boolean(task.siteApprovals?.length) && (
        <div className="approval-site-scope">
          <strong>本任务已允许的网站页面操作</strong>
          {task.siteApprovals.map((grant) => (
            <p key={grant.origin}>{grant.origin}</p>
          ))}
          <Button secondary onClick={() => onAction("revoke_site_approvals")}>
            撤销网站授权
          </Button>
        </div>
      )}
      {task.error && <div className="info-banner warning">{task.error}</div>}
      {deliveryFiles.size > 0 && (
        <div className="task-deliveries">
          <h3>交付文件</h3>
          {[...deliveryFiles.values()].map((a) => (
            <Artifact key={a.id} artifact={a} />
          ))}
        </div>
      )}
      <div className="task-detail-actions">
        {ACTIVE.includes(task.status) && (
          <Button secondary icon={Pause} onClick={() => onAction("pause")}>
            暂停
          </Button>
        )}
        {["paused", "failed"].includes(task.status) && !task.attentionCall && (
          <Button
            secondary
            icon={Play}
            onClick={() =>
              onAction(task.status === "failed" ? "retry" : "resume")
            }
          >
            继续执行
          </Button>
        )}
        {!["completed", "failed", "cancelled"].includes(task.status) && (
          <Button secondary onClick={() => onAction("cancel")}>
            取消任务
          </Button>
        )}
        <Button secondary onClick={onRefresh}>
          刷新日志
        </Button>
      </div>
      {(task.status === "needs_attention" ||
        (["paused", "cancelled"].includes(task.status) &&
          task.attentionCall)) && (
        <div className="approval-card">
          <h3>核对上一次操作</h3>
          <p>操作可能已经完成。请查看实际文件或网站结果后，选择处理方式。</p>
          {["paused", "cancelled"].includes(task.status) && (
            <p>
              核对后保持{task.status === "paused" ? "暂停" : "取消"}
              ，不会自动重新执行任务。
            </p>
          )}
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="记录实际结果，例如：文章已发布，地址是…"
          />
          <footer>
            <Button secondary onClick={() => onReconcile({ retry: true })}>
              {task.status === "needs_attention"
                ? "确认未执行，重试"
                : "确认操作未执行"}
            </Button>
            <Button
              disabled={!note.trim()}
              onClick={() => onReconcile({ retry: false, result: note })}
            >
              {task.status === "needs_attention"
                ? "已核对，带结果继续"
                : "记录核对结果"}
            </Button>
          </footer>
        </div>
      )}
      <div className="event-list">
        {events.map((event) => (
          <div className="event-row" key={event.seq}>
            <i />
            <div>
              <div>
                <strong>
                  {{
                    queued: "任务已创建",
                    reconciled: "操作结果已核对",
                    model_start: "调用模型",
                    tool_start: "执行工具",
                    team_message_sent: "发送协作消息",
                    team_message_read: "已读取协作消息",
                    runtime_issue: "记录运行问题",
                    stage_delivery: "交回阶段成果",
                    delivery_retry: "要求整理交付",
                    tool_done: "工具返回",
                    tool_superseded: "旧操作已停止，按新信息重新规划",
                    delegated_task_control: "管理已委派任务",
                    tool_error: "工具出错",
                    completed: "任务完成",
                    agent_spawned: "创建临时 Agent",
                    agent_model_selected: "更新子 Agent 模型配置",
                    agent_auto_collect: "等待并收取子 Agent 结果",
                    agent_released: "临时 Agent 已回收",
                    agent_cleanup_error: "临时 Agent 回收待重试",
                    failed: "执行失败",
                    context_compacted: "整理上下文",
                    context_checkpoint: "保存工作进度笔记",
                    model_interrupted: "模型回复未完成，片段已保留",
                    output_recovery_scheduled: "自动恢复未完成的回复",
                    output_recovery_fallback: "恢复原输出预算，分步重试",
                    steering_read: "已读取补充要求",
                    retry_scheduled: "等待重试",
                  }[event.type] || event.type}
                </strong>
                <time>{fmt(event.createdAt)}</time>
              </div>
              {event.name && <code>{event.name}</code>}
              {event.model && <small>{event.model}</small>}
              {event.error && <p>{event.error}</p>}
              {(event.args || event.result) && (
                <details>
                  <summary>查看详情</summary>
                  <pre>
                    {event.args
                      ? JSON.stringify(event.args, null, 2)
                      : event.result}
                  </pre>
                </details>
              )}
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}

createRoot(document.getElementById("root")).render(<App />);
