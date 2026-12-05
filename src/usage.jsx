import React, { useState, useEffect } from "react";
import { api } from "./api";
const number = (value) => (value || 0).toLocaleString();
const today = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
export function UsagePage({ state }) {
  const [filter, setFilter] = useState({
    from: today().slice(0, 8) + "01",
    to: today(),
    botId: "",
    model: "",
  });
  const [data, setData] = useState(null),
    [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    api(`usage?${new URLSearchParams(filter)}`)
      .then((result) => {
        if (current) {
          setData(result);
          setError("");
        }
      })
      .catch((e) => {
        if (current) setError(e.message);
      });
    return () => {
      current = false;
    };
  }, [filter, state.tasks]);
  const change = (key, value) => setFilter((old) => ({ ...old, [key]: value }));
  const colors = [
    "#3288ea",
    "#12b9a0",
    "#f58027",
    "#9259e8",
    "#ed5e7a",
    "#b3905f",
  ];
  const peak = Math.max(
    1,
    ...(data?.days || []).map((d) => d.input + d.output),
  );
  return (
    <section className="usage-page">
      <h1>模型用量</h1>
      <p>
        按时间、Bot 和模型查看服务商返回的 Token 用量。临时 Agent 计入主
        Bot，模型按实际调用记录。
      </p>
      <div className="usage-filters">
        <label>
          开始日期
          <input
            type="date"
            value={filter.from}
            onChange={(e) => change("from", e.target.value)}
          />
        </label>
        <label>
          结束日期
          <input
            type="date"
            value={filter.to}
            onChange={(e) => change("to", e.target.value)}
          />
        </label>
        <label>
          Bot
          <select
            value={filter.botId}
            onChange={(e) => change("botId", e.target.value)}
          >
            <option value="">全部 Bot</option>
            {data?.options.bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          模型
          <select
            value={filter.model}
            onChange={(e) => change("model", e.target.value)}
          >
            <option value="">全部模型</option>
            {data?.options.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && <p role="alert">{error}</p>}
      {data && (
        <>
          <div className="usage-totals">
            {[
              ["输入 Token", data.total.input],
              ["输出 Token", data.total.output],
              ["缓存命中", data.total.cached],
              ["已记录请求", data.total.requests],
            ].map(([label, value]) => (
              <div key={label}>
                <small>{label}</small>
                <strong>{number(value)}</strong>
              </div>
            ))}
          </div>
          <div className="usage-chart" aria-label="每日 Token 用量">
            {data.days.map((d) => (
              <div
                key={d.day}
                title={`${d.day}：${number(d.input + d.output)} Token`}
              >
                <div className="usage-stack">
                  {data.byBot.map((b, i) => (
                    <span
                      key={b.id}
                      style={{
                        height: `${((d.bots[b.id] || 0) / peak) * 150}px`,
                        background: colors[i % colors.length],
                      }}
                    />
                  ))}
                </div>
                <small>{d.day.slice(5)}</small>
              </div>
            ))}
          </div>
          {!data.days.length && <p>此日期范围暂无服务商用量记录。</p>}
          <div className="usage-legend">
            {data.byBot.map((b, i) => (
              <span key={b.id}>
                <i style={{ background: colors[i % colors.length] }} />
                {b.name}
              </span>
            ))}
          </div>
          {[
            ["按 Bot", data.byBot],
            ["按模型", data.byModel],
          ].map(([title, rows]) => (
            <div className="usage-table" key={title}>
              <h2>{title}</h2>
              <table>
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>输入</th>
                    <th>输出</th>
                    <th>总 Token</th>
                    <th>请求</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id}>
                      <td>
                        {r.name}
                        {r.provider && <small>{r.provider}</small>}
                      </td>
                      <td>{number(r.input)}</td>
                      <td>{number(r.output)}</td>
                      <td>{number(r.input + r.output)}</td>
                      <td>{number(r.requests)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
          <p className="form-help">
            日期按 Asia/Shanghai 统计。缓存命中已包含在输入中；思考 Token
            如服务商有返回则包含在输出中。未返回用量的请求不估算费用或
            Token。旧版记录只保留原总量，日期取任务最后更新时间，无法还原每次调用的模型。
          </p>
        </>
      )}
    </section>
  );
}
