import React, { useEffect, useState } from "react";
import { api } from "./api";
import { issueCategories } from "../shared/issue-categories.mjs";
import "./runtime-issues.css";

export function RuntimeIssueLog({ taskId, state }) {
  const [open, setOpen] = useState(false),
    [botId, setBotId] = useState("");
  const [category, setCategory] = useState(""),
    [exporting, setExporting] = useState(false),
    [exportError, setExportError] = useState("");
  const filters = new URLSearchParams({
    ...(taskId ? { taskId } : {}),
    botId,
    category,
  }).toString();
  const [page, setPage] = useState({ items: [], total: 0, nextOffset: null });
  const [offset, setOffset] = useState(0),
    [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setError("");
    api(`runtime-issues?${filters}&offset=${offset}&limit=20`)
      .then((value) => {
        if (active) setPage(value);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, filters, offset, revision]);
  const download = async () => {
    setExporting(true);
    setExportError("");
    try {
      const blob = await api(
        `runtime-issues/export?${filters}`,
        undefined,
        "GET",
        true,
        true,
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "bot-runtime-issues.json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setExportError(e.message);
    } finally {
      setExporting(false);
    }
  };
  return (
    <details
      className="runtime-issues"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>运行问题与改进建议</summary>
      <p className="form-help">
        记录执行器观察到的异常和 Bot 主动报告的建议。Bot
        的原因判断需核查；日志不会修改程序或扩大权限。
      </p>
      <div className="issue-actions">
        <select
          aria-label="问题日志负责人"
          disabled={exporting}
          value={botId}
          onChange={(e) => {
            setBotId(e.target.value);
            setOffset(0);
          }}
        >
          <option value="">全部 Bot（含临时 Agent）</option>
          {[...(state.bots || []), ...(state.agents || [])].map((bot) => (
            <option key={bot.id} value={bot.id}>
              {bot.name}
            </option>
          ))}
        </select>
        <select
          aria-label="问题类别"
          value={category}
          disabled={exporting}
          onChange={(e) => {
            setCategory(e.target.value);
            setOffset(0);
          }}
        >
          <option value="">全部类别</option>
          {Object.entries(issueCategories).map(([key, label]) => (
            <option value={key} key={key}>
              {label}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={loading}
          onClick={() => setRevision((v) => v + 1)}
        >
          刷新日志
        </button>
        <button
          type="button"
          disabled={loading || exporting || !page.total || Boolean(error)}
          onClick={download}
        >
          {exporting ? "正在导出…" : "导出全部筛选结果"}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {exportError && <p role="alert">导出失败 · {exportError}</p>}
      {loading ? (
        <p>正在读取…</p>
      ) : (
        !error && (
          <>
            {!page.items.length && (
              <p className="form-help">当前范围暂无问题记录。</p>
            )}
            {page.items.map((issue) => (
              <article
                key={issue.id}
                className="runtime-issue"
                data-issue-id={issue.id}
              >
                <strong>{issue.title}</strong>
                <small>
                  {issueCategories[issue.category] || issueCategories.unknown} ·{" "}
                  {issue.botName} ·{" "}
                  {issue.source === "runtime"
                    ? "执行器记录"
                    : "Bot 报告 · 待核查"}{" "}
                  · 出现 {issue.count} 次 ·{" "}
                  {new Date(issue.lastSeenAt).toLocaleString()}
                </small>
                <p>{issue.observed}</p>
                {issue.expected && <p>预期：{issue.expected}</p>}
                {issue.suggestion && <p>建议：{issue.suggestion}</p>}
                <details>
                  <summary>任务与证据引用</summary>
                  <code>{issue.taskId}</code>
                  {issue.evidenceRefs.map((ref) => (
                    <code key={ref}>{ref}</code>
                  ))}
                </details>
              </article>
            ))}
            <div className="issue-actions">
              <span>
                共 {page.total} 项 · 第 {Math.floor(offset / 20) + 1} 页
              </span>
              <button
                type="button"
                disabled={!offset}
                onClick={() => setOffset(Math.max(0, offset - 20))}
              >
                上一页
              </button>
              <button
                type="button"
                disabled={page.nextOffset === null}
                onClick={() => setOffset(page.nextOffset)}
              >
                下一页
              </button>
            </div>
          </>
        )
      )}
    </details>
  );
}
