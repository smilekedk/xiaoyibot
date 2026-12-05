import React, { useEffect, useRef, useState } from "react";
import { api } from "./api";
import "./bot-library.css";

const labels = {
  running: "执行中",
  queued: "排队中",
  completed: "已完成",
  paused: "已暂停",
  failed: "失败",
  cancelled: "已取消",
  waiting_approval: "等待授权",
  waiting_user: "等待补充",
  waiting_children: "等待协作",
  waiting_lock: "等待交接",
  needs_attention: "等待核对",
};
export function BotLibraryPanel({ state, fixedBotId, compact = false }) {
  const [selected, setSelected] = useState(state.bots[0]?.id || "");
  const botId =
    fixedBotId ||
    (state.bots.some((b) => b.id === selected) ? selected : state.bots[0]?.id);
  const [query, setQuery] = useState(""),
    [search, setSearch] = useState("");
  const [loadedPage, setPage] = useState(null),
    [loadedDetail, setDetail] = useState(null);
  const scopeKey = JSON.stringify([botId, search]);
  const page = loadedPage?._scopeKey === scopeKey ? loadedPage : null;
  const detail = loadedDetail?._scopeKey === scopeKey ? loadedDetail : null;
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const summary = state.botLibraries?.find((b) => b.botId === botId);
  const load = async (args = {}, append = false) => {
    const version = ++revision.current;
    setBusy(true);
    setError("");
    try {
      const response = await api(
        `bot-library?${new URLSearchParams({ botId, query: search, ...args })}`,
      );
      if (version !== revision.current) return;
      const value = { ...response, _scopeKey: scopeKey };
      if (args.taskId || args.memoryId)
        setDetail((old) =>
          append &&
          old?._scopeKey === scopeKey &&
          old?.taskId === value.taskId &&
          old?.memoryId === value.memoryId
            ? { ...value, content: old.content + value.content }
            : value,
        );
      else
        setPage((old) =>
          append && old?._scopeKey === scopeKey
            ? {
                ...value,
                items: [...old.items, ...value.items],
                memories: [...old.memories, ...value.memories],
              }
            : value,
        );
    } catch (e) {
      if (version === revision.current) setError(e.message);
    } finally {
      if (version === revision.current) setBusy(false);
    }
  };
  useEffect(() => {
    setPage(null);
    setDetail(null);
    if (botId) load();
    return () => {
      revision.current++;
    };
  }, [botId, search, summary?.taskCount, summary?.memoryCount]);
  return (
    <section
      className={`bot-library ${compact ? "compact" : ""}`}
      aria-label="Bot 个人档案"
    >
      <header>
        <h2>Bot 个人档案</h2>
        <p>
          每个 Bot 拥有自己的记录。群聊和单聊都能回忆，来源和适用范围会保留。
        </p>
      </header>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setDetail(null);
          setPage(null);
          if (query === search) load();
          else setSearch(query);
        }}
      >
        {!fixedBotId && (
          <select
            aria-label="选择档案 Bot"
            value={botId || ""}
            onChange={(e) => {
              setSelected(e.target.value);
              setQuery("");
              setSearch("");
            }}
          >
            {state.bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        )}
        <input
          aria-label="搜索个人档案"
          placeholder="搜索说过的话、网站或成果"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button className="button" disabled={busy || !botId}>
          搜索
        </button>
      </form>
      {summary && (
        <p className="form-help">
          档案已建立 · {summary.taskCount} 项工作记录 · {summary.memoryCount}{" "}
          条记忆
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {detail ? (
        <div className="bot-library-detail">
          <button
            className="button"
            onClick={() => {
              revision.current++;
              setDetail(null);
              setBusy(false);
            }}
          >
            返回记录列表
          </button>
          <h3>{detail.goal}</h3>
          <p>
            {detail.conversation} · {detail.siteOrigin || "未绑定网站"} ·
            交流对象：{detail.interlocutor?.name}
          </p>
          <pre>{detail.content}</pre>
          {detail.nextOffset !== null && (
            <button
              className="button"
              disabled={busy}
              onClick={() =>
                load(
                  {
                    ...(detail.memoryId
                      ? { memoryId: detail.memoryId }
                      : { taskId: detail.taskId }),
                    offset: detail.nextOffset,
                  },
                  true,
                )
              }
            >
              继续读取原文
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="bot-library-list">
            {page?.items.map((item) => (
              <article key={item.taskId}>
                <div>
                  <strong>{item.goal}</strong>
                  <small>
                    {item.conversation} · {item.siteOrigin || "未绑定网站"} ·{" "}
                    {labels[item.status] || item.status} · 交流对象：
                    {item.interlocutor?.name}
                  </small>
                </div>
                <button
                  className="button"
                  disabled={busy}
                  onClick={() => load({ taskId: item.taskId })}
                >
                  查看原文
                </button>
              </article>
            ))}
          </div>
          {page?.memories.map((m) => (
            <details key={m.id}>
              <summary>{m.title} · 记忆</summary>
              <p>{m.content}</p>
              <button
                className="button"
                disabled={busy}
                onClick={() => load({ memoryId: m.id })}
              >
                查看完整记忆
              </button>
              <small>
                {m.siteOrigin || "未绑定网站"} · {m.scope}
              </small>
            </details>
          ))}
          {page && !page.total && !page.memoryTotal && (
            <p className="form-help">
              {search
                ? "没有找到匹配记录。"
                : "档案已准备好，开始对话后会自动保留记录。"}
            </p>
          )}
          {page &&
            (page.nextOffset !== null || page.nextMemoryOffset !== null) && (
              <button
                className="button"
                disabled={busy}
                onClick={() =>
                  load(
                    { offset: page.nextOffset ?? page.nextMemoryOffset },
                    true,
                  )
                }
              >
                加载更多档案
              </button>
            )}
        </>
      )}
      {busy && <p role="status">正在读取档案…</p>}
    </section>
  );
}
