import React, { useState } from "react";
import { api } from "./api";
const size = (n) =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(1)} MB`
    : n >= 1000
      ? `${(n / 1000).toFixed(1)} KB`
      : `${n} B`;
export function StorageSettings({ Button, Field }) {
  const [days, setDays] = useState(30),
    [backups, setBackups] = useState(false),
    [plan, setPlan] = useState(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [result, setResult] = useState(null);
  const run = async (cleanup) => {
    setBusy(true);
    setError("");
    setResult(null);
    try {
      if (cleanup) {
        setResult(await api("storage/cleanup", { token: plan.token }));
        setPlan(null);
      } else setPlan(await api("storage/preview", { days, backups }));
    } catch (e) {
      setError(e.message);
      if (cleanup) setPlan(null);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="settings-section">
      <h2>缓存与备份</h2>
      <p>
        先查看可清理内容，再确认清理。工作文件、聊天、任务、Bot
        记忆和登录配置会保留。
      </p>
      <Field label="保留最近使用的数据">
        <select
          disabled={busy}
          value={days}
          onChange={(e) => {
            setDays(Number(e.target.value));
            setPlan(null);
          }}
        >
          {[7, 30, 90].map((n) => (
            <option key={n} value={n}>
              {n} 天
            </option>
          ))}
        </select>
      </Field>
      <label className="check-label">
        <input
          type="checkbox"
          disabled={busy}
          checked={backups}
          onChange={(e) => {
            setBackups(e.target.checked);
            setPlan(null);
          }}
        />
        同时清理旧清理备份（始终保留最新 3 份；删除后不能用这些旧备份恢复）
      </label>
      <div className="form-actions">
        <Button secondary disabled={busy} onClick={() => run(false)}>
          {busy ? "正在处理…" : "查看可清理内容"}
        </Button>
      </div>
      {plan && (
        <>
          <p className="form-help">{plan.note}</p>
          <table className="storage-table">
            <thead>
              <tr>
                <th>类型</th>
                <th>总大小</th>
                <th>可清理</th>
              </tr>
            </thead>
            <tbody>
              {plan.groups.map((g) => (
                <tr key={g.category}>
                  <td>{g.label}</td>
                  <td>{size(g.bytes)}</td>
                  <td>
                    {g.eligibleCount} 项 · {size(g.eligibleBytes)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="form-help">
            预计删除文件 {size(plan.filesBytes)}；数据库内可复用{" "}
            {size(plan.databaseReusableBytes)}。正在使用的成果快照不会被清理。
          </p>
          <Button
            disabled={busy || !plan.groups.some((g) => g.eligibleCount)}
            onClick={() => run(true)}
          >
            确认清理以上 {plan.groups.reduce((n, g) => n + g.eligibleCount, 0)}{" "}
            项
          </Button>
        </>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {result && (
        <p role="status">
          已删除 {result.deletedFiles} 个缓存或归档文件（
          {size(result.freedBytes)}），清理 {result.deletedDocumentCaches}{" "}
          项解析缓存。
          {result.failures.length > 0
            ? `${result.failures.length} 项未能清理，已保留，请重新预览。`
            : ""}
        </p>
      )}
    </section>
  );
}
