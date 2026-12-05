import React, { useEffect, useRef, useState } from "react";
import {
  FolderOpen,
  Plus,
  Minus,
  UserPlus,
  MoreHorizontal,
} from "lucide-react";
import { hasUnreadCompletion } from "../shared/conversation-activity.mjs";
import "./bot-workspaces.css";

export function BotWorkspaceList({
  state,
  items,
  renderItem,
  conversation,
  searching,
  onConversation,
  onDirectory,
  onMember,
  onMenu,
}) {
  const [folded, setFolded] = useState(() => {
    try {
      return JSON.parse(
        localStorage.getItem("xiaoyi.bot-workspace-folded") || "{}",
      );
    } catch {
      return {};
    }
  });
  const toggle = (id, value) =>
    setFolded((old) => {
      const next = { ...old, [id]: value ?? !old[id] };
      try {
        localStorage.setItem(
          "xiaoyi.bot-workspace-folded",
          JSON.stringify(next),
        );
      } catch {}
      return next;
    });
  const previousConversation = useRef(conversation);
  useEffect(() => {
    if (previousConversation.current === conversation) return;
    previousConversation.current = conversation;
    const bot = state.bots.find((b) => `bot:${b.id}` === conversation);
    if (bot?.botWorkspaceId) toggle(bot.botWorkspaceId, false);
  }, [conversation]);
  const spaces = state.botWorkspaces || [];
  const unassigned = items.filter(
    (item) => item.bot && !spaces.some((s) => s.id === item.bot.botWorkspaceId),
  );
  const groups = items.filter((item) => item.group);
  return (
    <>
      {spaces.map((space) => {
        const members = items
          .filter((item) => item.bot?.botWorkspaceId === space.id)
          .sort(
            (a, b) =>
              Number(b.bot.id === space.ownerBotId) -
              Number(a.bot.id === space.ownerBotId),
          );
        if (searching && !members.length) return null;
        const allMembers = state.bots.filter(
          (b) => b.botWorkspaceId === space.id,
        );
        const taskList = state.tasks.filter(
          (t) => t.botWorkspaceId === space.id,
        );
        const running = taskList.filter((t) =>
          [
            "queued",
            "running",
            "waiting_children",
            "waiting_media",
            "waiting_lock",
          ].includes(t.status),
        ).length;
        const unread = allMembers.some((b) =>
          hasUnreadCompletion(state.conversationCompletions?.[`bot:${b.id}`]),
        );
        const attention = taskList.some((t) =>
          [
            "waiting_approval",
            "waiting_user",
            "needs_attention",
            "failed",
          ].includes(t.status),
        );
        const collapsed = folded[space.id] && !searching;
        const label =
          state.bots.find((b) => b.id === space.ownerBotId)?.name || space.name;
        const menu = (event, keyboard = false) =>
          onMenu?.(
            event,
            {
              key: `workspace:${space.id}`,
              name: space.name,
              workspace: space,
            },
            keyboard,
          );
        return (
          <section
            className="bot-workspace"
            key={space.id}
            aria-label={`${label}的工作区`}
          >
            <div
              className="bot-workspace-heading"
              onContextMenu={(event) => menu(event)}
            >
              <button
                className="bot-workspace-toggle"
                aria-label={`${collapsed ? "展开" : "收起"}${label}的工作区`}
                aria-expanded={!collapsed}
                aria-controls={`members-${space.id}`}
                onClick={() => toggle(space.id)}
              >
                {collapsed ? <Plus size={17} /> : <Minus size={17} />}
              </button>
              <button
                className="bot-workspace-title"
                onClick={() => onConversation(`bot:${space.ownerBotId}`)}
                title={space.directory || "尚未设置本地工作目录"}
                onKeyDown={(event) => {
                  if (
                    event.key === "ContextMenu" ||
                    (event.shiftKey && event.key === "F10")
                  )
                    menu(event, true);
                }}
              >
                <strong>{label}</strong>
                <small>
                  {space.error
                    ? "待设置工作目录"
                    : running
                      ? `${running} 项进行中`
                      : `${allMembers.length} 位 Bot · 空闲`}
                </small>
              </button>
              {attention && (
                <span
                  className="conversation-indicator attention"
                  role="img"
                  aria-label="工作区需要你处理"
                />
              )}
              {unread && (
                <span
                  className="conversation-indicator completed"
                  role="img"
                  aria-label="工作区有已完成的任务未查看"
                />
              )}
              <button
                className="bot-workspace-action"
                title={`设置${label}的工作目录`}
                aria-label={`设置${label}的工作目录`}
                onClick={() => onDirectory(space.id)}
              >
                <FolderOpen size={16} />
              </button>
              <button
                className="bot-workspace-action"
                title={`给${label}添加成员`}
                aria-label={`给${label}添加成员`}
                onClick={() => onMember(space.id)}
              >
                <UserPlus size={16} />
              </button>
              <button
                className="bot-workspace-action bot-workspace-more"
                title={`管理${label}的工作区`}
                aria-label={`管理${label}的工作区`}
                aria-haspopup="menu"
                onClick={(event) => menu(event, true)}
              >
                <MoreHorizontal size={16} />
              </button>
            </div>
            {!collapsed && (
              <div id={`members-${space.id}`} className="bot-workspace-members">
                {members.map(renderItem)}
              </div>
            )}
          </section>
        );
      })}
      {unassigned.length > 0 && (
        <>
          <div className="bot-workspace-label">未归属 Bot</div>
          {unassigned.map(renderItem)}
        </>
      )}
      {groups.length > 0 && (
        <>
          <div className="bot-workspace-label">群聊</div>
          {groups.map(renderItem)}
        </>
      )}
    </>
  );
}

export function CloneBotForm({ bot, state, onSave, onClose }) {
  const [name, setName] = useState(`${bot.name}副本`);
  const [spaceId, setSpaceId] = useState(
    (state.botWorkspaces || []).find((s) => s.id !== bot.botWorkspaceId)?.id ||
      state.botWorkspaces?.[0]?.id ||
      "",
  );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <form
      className="workspace-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError("");
        try {
          await onSave({ sourceBotId: bot.id, botWorkspaceId: spaceId, name });
        } catch (e) {
          setError(e.message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <label>
        新 Bot 名称
        <input
          aria-label="新 Bot 名称"
          required
          maxLength={60}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label>
        目标 Bot 工作区
        <select
          aria-label="目标 Bot 工作区"
          required
          value={spaceId}
          onChange={(e) => setSpaceId(e.target.value)}
        >
          <option value="">请选择工作区</option>
          {(state.botWorkspaces || []).map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <p className="workspace-help">
        复制角色、工作指令、关键词和模型配置。新 Bot 使用目标主 Bot
        的权限；记忆、聊天、任务、成果和网站登录不会复制。
      </p>
      {!state.botWorkspaces?.length && (
        <p>请先新建一个主 Bot，建立目标工作区。</p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="form-actions">
        <button type="button" className="button secondary" onClick={onClose}>
          取消
        </button>
        <button className="button" disabled={busy || !spaceId}>
          {busy ? "正在复制…" : "复制到工作区"}
        </button>
      </div>
    </form>
  );
}
