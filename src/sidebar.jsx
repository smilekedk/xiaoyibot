import React, { useEffect, useRef, useState } from "react";
import {
  Bot,
  Brain,
  Clock3,
  Layers3,
  ListTodo,
  Plus,
  Search,
  Settings2,
  Users,
  ChartColumn,
  Trash2,
  X,
} from "lucide-react";
import { BotWorkspaceList } from "./bot-workspaces";
import { Avatar } from "./avatars";
import { GroupAvatar } from "./group-icons";
import { conversationTasks } from "../shared/collaboration.mjs";
import {
  botIsWorking,
  hasUnreadCompletion,
} from "../shared/conversation-activity.mjs";
import "./sidebar.css";
import { TaskActivity } from "./work-progress";

const navigation = [
  { id: "tasks", label: "任务中心", icon: ListTodo },
  { id: "memories", label: "记忆", icon: Brain },
  { id: "skills", label: "技能库", icon: Layers3 },
  { id: "schedules", label: "自动化", icon: Clock3 },
  { id: "usage", label: "模型用量", icon: ChartColumn },
];
const attentionStates = [
  "waiting_approval",
  "waiting_user",
  "needs_attention",
  "failed",
];

function plainPreview(value) {
  return String(value || "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function Sidebar({
  state,
  view,
  conversation,
  onConversation,
  onView,
  onCreate,
  onDelete,
  onDirectory,
  onHtmlPreview,
  onClone,
}) {
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [contextMenu, setContextMenu] = useState(null);
  const contextMenuRef = useRef(null);
  const contextTarget = useRef(null);
  const searchInput = useRef(null);
  const createMenu = useRef(null);
  const createButton = useRef(null);
  const searchButton = useRef(null);
  const list = useRef(null);
  const previews = state.conversationPreviews || {};
  const conversations = [
    ...state.bots.map((bot) => ({
      key: `bot:${bot.id}`,
      name: bot.name,
      fallback: bot.role || "通用助手",
      bot,
    })),
    ...state.groups.map((group) => ({
      key: `group:${group.id}`,
      name: group.name,
      fallback: group.archived
        ? "已撤销 · 仅查看历史"
        : `${group.members.length} 位成员`,
      group,
    })),
  ]
    .map((item) => ({ ...item, preview: previews[item.key] }))
    .sort((a, b) => (b.preview?.seq || 0) - (a.preview?.seq || 0));
  const needle = query.trim().toLocaleLowerCase();
  const visible = conversations.filter(
    (item) =>
      (!item.group?.archived || showArchived || item.key === conversation) &&
      `${item.name} ${item.fallback} ${item.preview?.text || ""}`
        .toLocaleLowerCase()
        .includes(needle),
  );
  const unfinished = state.tasks.filter(
    (task) => !["completed", "cancelled", "failed"].includes(task.status),
  ).length;
  const online =
    state.runtime.executionMode === "cloud"
      ? "云端执行器在线"
      : "本地执行器在线";

  useEffect(() => {
    if (searching) searchInput.current?.focus();
  }, [searching]);
  useEffect(() => {
    setCreating(false);
    setContextMenu(null);
    list.current
      ?.querySelector('[aria-current="page"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [conversation, view]);
  useEffect(() => {
    if (!contextMenu) return;
    contextMenuRef.current?.querySelector("button")?.focus();
    const close = (event) => {
      if (!contextMenuRef.current?.contains(event.target)) setContextMenu(null);
    };
    const key = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setContextMenu(null);
        contextTarget.current?.focus();
      } else if (event.key === "Tab") setContextMenu(null);
    };
    const changed = () => setContextMenu(null);
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", changed);
    window.addEventListener("scroll", changed, true);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", changed);
      window.removeEventListener("scroll", changed, true);
    };
  }, [contextMenu]);
  useEffect(() => {
    if (
      contextMenu &&
      !(contextMenu.type === "workspace"
        ? state.botWorkspaces?.some((space) => space.id === contextMenu.id)
        : conversations.some((item) => item.key === contextMenu.key))
    )
      setContextMenu(null);
  }, [state.bots, state.groups, state.botWorkspaces, contextMenu]);
  const openContextMenu = (event, item, keyboard = false) => {
    if (!onDelete) return;
    event.preventDefault();
    setCreating(false);
    contextTarget.current = event.currentTarget;
    const rect = event.currentTarget.getBoundingClientRect();
    setContextMenu({
      key: item.key,
      type: item.workspace ? "workspace" : item.bot ? "bot" : "group",
      id: item.workspace?.id || item.bot?.id || item.group.id,
      name: item.name,
      x: Math.max(
        8,
        Math.min(
          keyboard ? rect.left + 30 : event.clientX,
          window.innerWidth - 228,
        ),
      ),
      y: Math.max(
        8,
        Math.min(
          keyboard ? rect.bottom : event.clientY,
          window.innerHeight - 108,
        ),
      ),
    });
  };
  useEffect(() => {
    if (!creating) return;
    createMenu.current?.querySelector("button")?.focus();
    const outside = (event) => {
      if (
        !createMenu.current?.contains(event.target) &&
        !createButton.current?.contains(event.target)
      )
        setCreating(false);
    };
    const escape = (event) => {
      if (event.key === "Escape") {
        setCreating(false);
        createButton.current?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [creating]);

  const renderConversation = (item) => {
    const selected = view === "chat" && conversation === item.key;
    const tasks = conversationTasks(state.tasks, item.key);
    if (item.bot)
      tasks.push(
        ...state.tasks.filter(
          (task) =>
            task.botId === item.bot.id &&
            !["completed", "failed", "cancelled"].includes(task.status) &&
            !tasks.some((existing) => existing.id === task.id),
        ),
      );
    // A private conversation also contains delegated work. The Bot's row
    // describes its own work, matching its avatar, not a child's activity.
    const activityTasks = item.bot
      ? tasks.filter((task) => task.botId === item.bot.id)
      : tasks;
    const attention = activityTasks.some((task) =>
      attentionStates.includes(task.status),
    );
    const unread = hasUnreadCompletion(
      state.conversationCompletions?.[item.key],
    );
    const currentTask =
      activityTasks.find((t) => t.status === "running") ||
      activityTasks.find(
        (t) => !["completed", "cancelled", "failed"].includes(t.status),
      );
    return (
      <button
        key={item.key}
        className={`bot-nav conversation-row ${selected ? "selected" : ""}`}
        aria-current={selected ? "page" : undefined}
        title={item.name}
        onClick={() => onConversation(item.key)}
        onContextMenu={(event) => openContextMenu(event, item)}
        onKeyDown={(event) => {
          if (
            event.key === "ContextMenu" ||
            (event.shiftKey && event.key === "F10")
          )
            openContextMenu(event, item, true);
        }}
      >
        {item.group ? (
          <GroupAvatar group={item.group} />
        ) : (
          <Avatar
            bot={item.bot}
            working={botIsWorking(state.tasks, item.bot.id)}
          />
        )}
        <span className="conversation-copy">
          <strong>{item.name}</strong>
          <small>
            {currentTask ? (
              <TaskActivity task={currentTask} state={state} />
            ) : (
              plainPreview(item.preview?.text) ||
              (item.preview?.hasAttachments ? "[附件]" : item.fallback)
            )}
          </small>
        </span>
        {(attention || unread) && (
          <span className="conversation-indicators">
            {attention && (
              <span
                className="conversation-indicator attention"
                role="img"
                aria-label="需要你处理"
                title="需要你处理"
              />
            )}
            {unread && (
              <span
                className="conversation-indicator completed"
                role="img"
                aria-label="有已完成的任务未查看"
                title="有已完成的任务未查看"
              />
            )}
          </span>
        )}
      </button>
    );
  };
  return (
    <aside className="sidebar conversation-sidebar" aria-label="会话与工作台">
      <div className="conversation-toolbar">
        <div className="conversation-brand">
          <img src="/robot-icon.png" alt="" />
          <strong>小易 Bot</strong>
        </div>
        <div className="conversation-toolbar-actions">
          <button
            ref={searchButton}
            className="sidebar-round-button"
            aria-label="搜索会话"
            title="搜索会话"
            aria-expanded={searching}
            onClick={() => {
              setSearching(!searching);
              setQuery("");
              setCreating(false);
            }}
          >
            <Search size={18} strokeWidth={1.7} />
          </button>
          <button
            ref={createButton}
            className="sidebar-round-button"
            aria-label="新建"
            title="新建 Bot 或群组"
            aria-expanded={creating}
            aria-controls="conversation-create-menu"
            onClick={() => setCreating(!creating)}
          >
            <Plus size={21} strokeWidth={1.6} />
          </button>
        </div>
        {creating && (
          <div
            ref={createMenu}
            id="conversation-create-menu"
            className="conversation-create-menu"
            role="group"
            aria-label="新建会话"
          >
            <button
              onClick={() => {
                setCreating(false);
                setQuery("");
                onCreate("bot");
              }}
            >
              <Bot size={17} />
              创建 Bot
            </button>
            <button
              onClick={() => {
                setCreating(false);
                setQuery("");
                onCreate("group");
              }}
            >
              <Users size={17} />
              创建群组
            </button>
          </div>
        )}
      </div>
      {searching && (
        <div className="conversation-search">
          <Search size={16} aria-hidden="true" />
          <input
            ref={searchInput}
            aria-label="搜索 Bot、群组或最近消息"
            placeholder="搜索 Bot 或群组…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setSearching(false);
                setQuery("");
                searchButton.current?.focus();
              }
            }}
          />
          <button
            aria-label="关闭搜索"
            title="关闭搜索"
            onClick={() => {
              setSearching(false);
              setQuery("");
              searchButton.current?.focus();
            }}
          >
            <X size={15} />
          </button>
        </div>
      )}
      <nav
        ref={list}
        className="conversation-list bot-list"
        aria-label="Bot 和群组会话"
      >
        <BotWorkspaceList
          state={state}
          items={visible}
          renderItem={renderConversation}
          conversation={conversation}
          searching={Boolean(needle)}
          onConversation={onConversation}
          onDirectory={onDirectory}
          onMenu={openContextMenu}
          onMember={(spaceId) =>
            onCreate("bot", { botKind: "member", botWorkspaceId: spaceId })
          }
        />
        {!visible.length && (
          <div className="conversation-empty">
            {needle ? "没有找到匹配的会话" : "创建后，Bot 和工作区会显示在这里"}
          </div>
        )}
      </nav>
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="conversation-context-menu"
          role="menu"
          aria-label={`${contextMenu.name}的操作`}
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          <span className="context-menu-name">{contextMenu.name}</span>
          {contextMenu.type === "workspace" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onHtmlPreview(contextMenu.id);
                setContextMenu(null);
              }}
            >
              预览本地 HTML
            </button>
          )}
          {contextMenu.type === "bot" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const selected = contextMenu;
                setContextMenu(null);
                onClone(selected.id);
              }}
            >
              复制到工作区
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const selected = contextMenu;
              setContextMenu(null);
              onDelete(selected.type, selected.id);
            }}
          >
            <Trash2 size={16} />
            {contextMenu.type === "workspace"
              ? "删除工作区"
              : contextMenu.type === "bot"
                ? "删除 Bot"
                : "删除群组"}
          </button>
        </div>
      )}
      <div className="conversation-footer">
        {state.groups.some((group) => group.archived) && (
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(event) => setShowArchived(event.target.checked)}
            />
            显示已撤销群聊
          </label>
        )}
        <nav className="workspace-shortcuts" aria-label="工作台功能">
          {navigation.map((item) => (
            <button
              key={item.id}
              className={view === item.id ? "selected" : ""}
              aria-label={item.label}
              aria-current={view === item.id ? "page" : undefined}
              title={item.label}
              onClick={() => onView(item.id)}
            >
              <span className="workspace-shortcut-icon">
                <item.icon size={18} strokeWidth={1.65} />
                {item.id === "tasks" && unfinished > 0 && (
                  <span className="workspace-task-count">
                    {unfinished > 99 ? "99+" : unfinished}
                  </span>
                )}
              </span>
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
        <div className="conversation-footer-line">
          <button
            className={`sidebar-settings ${view === "settings" ? "selected" : ""}`}
            aria-label="设置与连接"
            title="设置与连接"
            onClick={() => onView("settings")}
          >
            <Settings2 size={17} strokeWidth={1.65} />
            <span>设置</span>
          </button>
          <span
            className="sidebar-connection"
            title={`${online} · ${state.runtime.active ? `${state.runtime.active} 项工作中` : "待命中"}`}
          >
            <i />
            {online}
          </span>
        </div>
      </div>
    </aside>
  );
}
