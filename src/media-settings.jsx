import React, { useState } from "react";
import { ImagePlus, Plus, Pencil, Trash2, Download } from "lucide-react";
import { api, artifactUrl } from "./api";
import {
  MEDIA_PROVIDERS,
  MEDIA_STATUS,
  MEDIA_ACTIVE,
} from "../shared/media.mjs";

export function MediaJobs({
  jobs = [],
  artifacts = [],
  mutate,
  compact = false,
}) {
  const [busy, setBusy] = useState("");
  const action = async (job, action) => {
    setBusy(job.id);
    try {
      await mutate("media-job-control", { id: job.id, action });
    } catch {
    } finally {
      setBusy("");
    }
  };
  return (
    <div className={`media-jobs ${compact ? "compact" : ""}`}>
      {jobs.slice(0, compact ? 8 : 20).map((job) => (
        <article className="media-job" key={job.id}>
          <div className="media-job-heading">
            <strong>
              {job.connectionName}
              {job.stage === "refine" ? " · 纹理" : ""}
            </strong>
            <span>
              {MEDIA_STATUS[job.status] || job.status}
              {job.progress != null && job.status !== "completed"
                ? ` ${job.progress}%`
                : ""}
            </span>
          </div>
          <p className="media-prompt" title={job.prompt}>
            {job.prompt}
          </p>
          {job.error && <p className="media-error">{job.error}</p>}
          {(job.artifactIds || []).map((id) => {
            const artifact = artifacts.find((item) => item.id === id);
            if (!artifact) return null;
            return (
              <div className="media-result" key={id}>
                {job.kind === "image" && (
                  <img
                    src={artifactUrl(id, true)}
                    alt={artifact.name}
                    loading="lazy"
                  />
                )}
                {job.kind === "video" && (
                  <video
                    src={artifactUrl(id, true)}
                    controls
                    preload="metadata"
                  />
                )}
                <a href={artifactUrl(id)} target="_blank" rel="noreferrer">
                  <Download size={14} /> {artifact.name}
                </a>
              </div>
            );
          })}
          {job.status !== "completed" && (
            <div className="media-job-actions">
              {job.canCheck && (
                <button
                  className="button secondary"
                  disabled={Boolean(busy)}
                  onClick={() => action(job, "check")}
                >
                  查询 / 重试保存
                </button>
              )}
              {[
                ...MEDIA_ACTIVE,
                "download_error",
                "paused",
                "unknown",
              ].includes(job.status) && (
                <button
                  className="button secondary"
                  disabled={Boolean(busy)}
                  onClick={() => action(job, "stop")}
                >
                  停止本地跟进
                </button>
              )}
            </div>
          )}
        </article>
      ))}
    </div>
  );
}

export function MediaSettings({ state, mutate, notify, Button, Field, Modal }) {
  const [form, setForm] = useState(null);
  const [parameters, setParameters] = useState("");
  const [saving, setSaving] = useState(false);
  const open = (value) => {
    const provider = MEDIA_PROVIDERS["ark-image"];
    const draft = value || {
      provider: "ark-image",
      name: "火山方舟图片",
      baseUrl: provider.baseUrl,
      model: provider.model,
      defaults: provider.defaults,
      allBots: true,
      botIds: [],
      confirm: false,
    };
    setForm({ ...draft, apiKey: "" });
    setParameters(JSON.stringify(draft.defaults, null, 2));
  };
  const remove = async (connection) => {
    try {
      await api(`media-connections/${connection.id}`, undefined, "DELETE");
      notify("媒体连接已移除，已有成果仍保留。");
    } catch (error) {
      notify(error.message);
    }
  };
  return (
    <>
      <section className="settings-section">
        <div className="inline-heading">
          <h2>媒体生成 API</h2>
          <Button secondary icon={Plus} onClick={() => open()}>
            添加媒体 API
          </Button>
        </div>
        <p>
          连接图片、视频和 3D 生成服务。配置后直接在聊天中布置任务，Bot
          会调用接口并把结果保存到工作区域。
        </p>
        <p className="form-help">
          生成描述和所选参考图片会发送给对应服务，并按服务商规则计费。密钥由本地程序保管，不交给
          Bot。
        </p>
        {!(state.mediaConnections || []).length && (
          <div className="media-empty">
            <ImagePlus size={22} />
            <span>
              尚未连接生成服务，可选择火山方舟 Seedream、Seedance 或 Meshy。
            </span>
          </div>
        )}
        {(state.mediaConnections || []).map((connection) => (
          <div className="setting-row" key={connection.id}>
            <div>
              <strong>{connection.name}</strong>
              <small>
                {MEDIA_PROVIDERS[connection.provider]?.name} ·{" "}
                {connection.model}
              </small>
              <small>
                {connection.allBots
                  ? "所有 Bot 可用"
                  : `${connection.botIds.length} 个 Bot 可用`}{" "}
                · {connection.hasKey ? "已保存密钥" : "本地免密服务"} ·{" "}
                {connection.confirm ? "调用前确认" : "可自动调用"}
              </small>
            </div>
            <div className="media-job-actions">
              <button
                className="icon-button"
                aria-label={`编辑媒体 API ${connection.name}`}
                onClick={() => open(connection)}
              >
                <Pencil size={17} />
              </button>
              <button
                className="icon-button"
                aria-label={`移除媒体 API ${connection.name}`}
                onClick={() => remove(connection)}
              >
                <Trash2 size={17} />
              </button>
            </div>
          </div>
        ))}
      </section>
      {(state.mediaJobs || []).length > 0 && (
        <section className="settings-section">
          <h2>媒体生成进度</h2>
          <p className="form-help">
            已提交的远程任务在软件重启后继续查询。停止本地跟进不会保证终止服务商的生成或计费。
          </p>
          <MediaJobs
            jobs={state.mediaJobs}
            artifacts={state.artifacts}
            mutate={mutate}
          />
        </section>
      )}
      {form && (
        <Modal
          title={form.id ? "编辑媒体 API" : "添加媒体 API"}
          subtitle="保存连接后，直接向 Bot 描述想生成的内容。"
          onClose={() => !saving && setForm(null)}
          wide
        >
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              setSaving(true);
              try {
                let defaults;
                try {
                  defaults = JSON.parse(parameters);
                } catch {
                  throw new Error("高级默认参数不是有效 JSON。");
                }
                await mutate("media-connections", { ...form, defaults });
                setForm(null);
                notify("媒体 API 已保存，可以在聊天中调用。");
              } catch (error) {
                notify(error.message);
              } finally {
                setSaving(false);
              }
            }}
          >
            <Field
              label="媒体服务类型"
              hint={MEDIA_PROVIDERS[form.provider].help}
            >
              <select
                value={form.provider}
                disabled={saving}
                onChange={(event) => {
                  const provider = MEDIA_PROVIDERS[event.target.value];
                  setForm({
                    ...form,
                    provider: event.target.value,
                    name: provider.name,
                    baseUrl: provider.baseUrl,
                    model: provider.model,
                    apiKey: "",
                    hasKey: false,
                  });
                  setParameters(JSON.stringify(provider.defaults, null, 2));
                }}
              >
                {Object.entries(MEDIA_PROVIDERS).map(([key, value]) => (
                  <option value={key} key={key}>
                    {value.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="媒体连接名称">
              <input
                required
                value={form.name}
                onChange={(event) =>
                  setForm({ ...form, name: event.target.value })
                }
              />
            </Field>
            <Field
              label="API 基础地址"
              hint="填写 API 前缀；程序会添加图片或视频生成接口路径。"
            >
              <input
                required
                type="url"
                value={form.baseUrl}
                placeholder="https://ark.cn-beijing.volces.com/api/v3"
                onChange={(event) =>
                  setForm({ ...form, baseUrl: event.target.value })
                }
              />
            </Field>
            <Field label="生成模型 / 接入点 ID">
              <input
                required
                value={form.model}
                placeholder={
                  form.provider === "ark-video"
                    ? "填入已开通的 Seedance 模型或接入点 ID"
                    : "模型 ID"
                }
                onChange={(event) =>
                  setForm({ ...form, model: event.target.value })
                }
              />
            </Field>
            <Field
              label="媒体 API Key"
              hint={
                form.hasKey
                  ? "已保存，留空保留。更换服务地址时请填写对应的新 Key。"
                  : "Key 会在本机加密保存。"
              }
            >
              <input
                type="password"
                autoComplete="new-password"
                value={form.apiKey}
                onChange={(event) =>
                  setForm({ ...form, apiKey: event.target.value })
                }
              />
            </Field>
            <label className="media-checkbox">
              <input
                type="checkbox"
                checked={form.allBots}
                onChange={(event) =>
                  setForm({ ...form, allBots: event.target.checked })
                }
              />
              所有 Bot 可用（包含以后新建的 Bot）
            </label>
            {!form.allBots && (
              <div className="media-bot-picker">
                {state.bots.map((bot) => (
                  <label className="media-checkbox" key={bot.id}>
                    <input
                      type="checkbox"
                      checked={form.botIds.includes(bot.id)}
                      onChange={(event) =>
                        setForm({
                          ...form,
                          botIds: event.target.checked
                            ? [...form.botIds, bot.id]
                            : form.botIds.filter((id) => id !== bot.id),
                        })
                      }
                    />
                    {bot.name}
                  </label>
                ))}
              </div>
            )}
            <label className="media-checkbox">
              <input
                type="checkbox"
                checked={form.confirm}
                onChange={(event) =>
                  setForm({ ...form, confirm: event.target.checked })
                }
              />
              每次提交生成前向我确认
            </label>
            <details className="media-advanced">
              <summary>高级默认参数（可选）</summary>
              <Field
                label="生成默认参数 JSON"
                hint="已填写常用参数，可保持默认。模型支持的尺寸、时长以服务商文档为准。"
              >
                <textarea
                  rows={7}
                  value={parameters}
                  onChange={(event) => setParameters(event.target.value)}
                />
              </Field>
            </details>
            <div className="form-actions">
              <Button
                secondary
                type="button"
                disabled={saving}
                onClick={() => setForm(null)}
              >
                取消
              </Button>
              <Button type="submit" disabled={saving}>
                {saving ? "保存中…" : "保存媒体 API"}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
