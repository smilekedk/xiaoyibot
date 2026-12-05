import React, { useEffect, useState } from "react";
import { Globe2, Maximize2, Minimize2, X } from "lucide-react";
import { api } from "./api";
import "./browser-panel.css";

export function BrowserPanel({ tabs, tasks, bots, agents, blocked, onClose }) {
  const [chosen, setChosen] = useState("");
  const [frame, setFrame] = useState(null);
  const [error, setError] = useState("");
  const [large, setLarge] = useState(false);
  const selected = tabs.find((tab) => tab.id === chosen) || tabs.at(-1);
  const pageId = selected?.id,
    taskId = selected?.taskId;
  const task = tasks.find((item) => item.id === taskId);
  const owner = [...bots, ...(agents || [])].find(
    (bot) => bot.id === selected?.botId,
  );
  useEffect(() => {
    let active = true,
      timer;
    setFrame(null);
    setError("");
    if (!pageId || blocked) return;
    const poll = async () => {
      if (!active) return;
      if (!document.hidden) {
        try {
          const next = await api(
            `browser/preview/${encodeURIComponent(pageId)}?task=${encodeURIComponent(taskId)}`,
          );
          if (active) {
            setFrame(next);
            setError("");
          }
        } catch (e) {
          if (active) {
            setFrame(null);
            setError(e.message);
          }
        }
      }
      if (active) timer = setTimeout(poll, 1500);
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [pageId, taskId, blocked]);
  const visibleFrame =
    !blocked && frame?.pageId === pageId && frame?.taskId === taskId
      ? frame
      : null;
  return (
    <section
      className={`browser-panel ${large ? "expanded" : ""}`}
      aria-label="Bot 浏览器"
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <header className="browser-panel-heading">
        <Globe2 size={17} />
        <strong>Bot 浏览器</strong>
        <span>后台运行</span>
        <button
          className="icon-button"
          aria-label={large ? "缩小浏览器预览" : "放大浏览器预览"}
          onClick={() => setLarge(!large)}
        >
          {large ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>
        <button
          className="icon-button"
          aria-label="收起浏览器"
          onClick={onClose}
        >
          <X size={18} />
        </button>
      </header>
      {!selected ? (
        <div className="browser-panel-empty">
          <Globe2 size={30} />
          <strong>暂时没有打开的网页</strong>
          <p>Bot 打开网页后会显示在这里，不再弹出独立窗口。</p>
        </div>
      ) : (
        <>
          <label className="browser-page-picker">
            网页
            <select
              aria-label="选择浏览器网页"
              value={pageId}
              onChange={(event) => setChosen(event.target.value)}
            >
              {tabs.map((tab) => {
                const bot = [...bots, ...(agents || [])].find(
                  (item) => item.id === tab.botId,
                );
                const job = tasks.find((item) => item.id === tab.taskId);
                return (
                  <option key={tab.id} value={tab.id}>
                    {bot?.name || "Bot"} · {job?.goal?.slice(0, 35) || "任务"} ·{" "}
                    {tab.url}
                  </option>
                );
              })}
            </select>
          </label>
          <div className="browser-page-owner">
            <strong>{owner?.name || "Bot"}</strong>
            <span title={task?.goal}>{task?.goal || "所属任务"}</span>
          </div>
          <div
            className="browser-page-url"
            title={visibleFrame?.url || selected.url}
          >
            {visibleFrame?.url || selected.url}
          </div>
          <div className="browser-page-viewport">
            {visibleFrame ? (
              <img
                src={visibleFrame.image}
                alt={`网页实时预览：${visibleFrame.title || visibleFrame.url}`}
                draggable={false}
              />
            ) : (
              <p role="status">
                {blocked
                  ? "正在安全输入登录信息，预览暂时隐藏。"
                  : error || "正在获取网页画面…"}
              </p>
            )}
          </div>
          <footer>
            <span>
              {visibleFrame
                ? `更新于 ${new Date(visibleFrame.capturedAt).toLocaleTimeString()}`
                : "实时预览"}
            </span>
            <span>由 Bot 操作 · 登录使用安全表单</span>
          </footer>
        </>
      )}
      <div className="browser-panel-hint">收起预览后，Bot 继续在后台工作。</div>
    </section>
  );
}
