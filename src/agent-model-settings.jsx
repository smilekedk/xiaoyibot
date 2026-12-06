import React, { useState } from "react";
import { Plus, Pencil } from "lucide-react";
import { ModelReasoning } from "./model-reasoning";
import {
  MODEL_CAPABILITIES,
  COMPLEXITIES,
  replacementModel,
} from "../shared/model-capabilities.mjs";

const titles = {
  connect: "新增 API 连接",
  connection: "编辑 API 连接",
  add: "向已有 API 添加模型",
  edit: "编辑模型能力",
};
const matches = {
  light: ["日常短任务", ["general", "writing", "translation"], 1],
  standard: ["通用协作 · 常规任务", Object.keys(MODEL_CAPABILITIES), 2],
  complex: ["通用协作 · 复杂任务", Object.keys(MODEL_CAPABILITIES), 3],
  writer: ["写作与翻译", ["writing", "translation"], 3],
  reviewer: ["资料核查与文稿审核", ["research", "review"], 3],
  developer: ["软件开发", ["coding", "planning"], 3],
};
export function AgentModelSettings({
  state,
  mutate,
  notify,
  Button,
  Field,
  Modal,
}) {
  const [form, setForm] = useState(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState("");
  const connections = (state.modelConnections || []).filter(
    (c) => c.shared || c.configured || !c.placeholder,
  );
  const models = (state.agentModels || []).filter((m) =>
    connections.some((c) => c.id === m.connectionId),
  );
  const legacy = state.bots.filter(
    (b) => b.modelRouting !== "auto" && !b.modelRoutingExplicit,
  );
  const open = (mode, item = {}) => {
    setError("");
    setForm({
      name: "",
      model: "",
      purpose: "",
      enabled: true,
      vision: false,
      connectionId: connections[0]?.id || "",
      provider: "",
      baseUrl: "",
      ...item,
      mode,
      apiKey: "",
      clearKey: false,
    });
  };
  const set = (field, value) =>
    setForm((f) => ({
      ...f,
      [field]: value,
      ...(["capabilities", "toolSupport", "maxComplexity"].includes(field)
        ? { preset: "" }
        : {}),
    }));
  const isNew = form?.mode === "connect";
  const editingConnection = form?.mode === "connection";
  const connectionFields = isNew || editingConnection;
  const deleting = form?.mode === "delete";
  const hasReplacement =
    deleting &&
    models.some((model) => model.connectionId !== form.id && model.available);
  const changes = deleting
    ? state.bots
        .filter((bot) => bot.modelConnectionId === form.id)
        .map((bot) => ({ bot, next: replacementModel(models, bot) }))
    : [];
  const profile = form && {
    purpose: form.purpose,
    enabled: form.enabled,
    vision: form.vision,
    capabilities: form.capabilities || [],
    maxComplexity: form.maxComplexity || 0,
    costTier: form.costTier || 0,
    toolSupport: form.toolSupport || "unknown",
    reasoningEffort: form.reasoningEffort || "default",
    reasoningProtocol: form.reasoningProtocol || "auto",
  };
  const submit = async (e) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      if (isNew)
        await mutate(
          "model-connections",
          {
            name: form.name,
            provider: form.provider,
            baseUrl: form.baseUrl,
            apiKey: form.apiKey,
            model: form.model,
            profile,
          },
          "已接入新的 API 和首个共享模型",
        );
      else if (editingConnection)
        await mutate(
          "model-connections/" + form.id,
          {
            name: form.name,
            apiKey: form.apiKey,
            clearKey: form.clearKey,
          },
          "共享连接已更新",
        );
      else
        await mutate(
          "agent-models",
          {
            operation: form.mode === "add" ? "create" : "edit",
            id: form.id,
            connectionId: form.connectionId,
            model: form.model,
            ...profile,
          },
          form.mode === "add" ? "已添加共享模型" : "模型能力已更新",
        );
      setForm(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };
  const remove = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const { rebound, unbound } = await mutate(
        `model-connections/${form.id}`,
        undefined,
        undefined,
        "DELETE",
      );
      const result = [`已删除「${form.name}」`];
      if (rebound) result.push(`${rebound} 个 Bot 已换绑`);
      if (unbound) result.push(`${unbound} 个 Bot 等待接入模型`);
      notify(result.join("，"));
      setForm(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className="settings-section agent-model-settings">
      <h2>共享模型库</h2>
      <p>
        在这里接入模型，供当前执行环境下所有工作区的 Bot 使用。新 Bot
        默认按每项任务的能力和难度选模，满足条件时优先选择成本较低的模型。
      </p>
      <div className="model-library-actions">
        <Button icon={Plus} onClick={() => open("connect")}>
          新增 API 连接
        </Button>
        <Button
          secondary
          icon={Plus}
          disabled={!connections.length}
          onClick={() => open("add")}
        >
          向已有 API 添加模型
        </Button>
      </div>
      {legacy.length > 0 && (
        <div className="setting-row">
          <div>
            <strong>{legacy.length} 个旧版 Bot 沿用固定模型</strong>
            <small>切换后从下一次模型请求起生效，原模型作为后备。</small>
          </div>
          <Button
            secondary
            disabled={saving}
            onClick={async () => {
              setSaving(true);
              try {
                const result = await mutate("model-routing/enable-legacy", {});
                notify(`已为 ${result.count} 个旧版 Bot 启用自动选模`);
              } catch {
              } finally {
                setSaving(false);
              }
            }}
          >
            为旧版 Bot 启用自动选模
          </Button>
        </div>
      )}
      {!connections.length && (
        <p className="form-help">
          还没有接入 API。选择「新增 API 连接」，填写服务商、密钥和首个模型。
        </p>
      )}
      {connections.map((connection) => (
        <div className="model-library-connection" key={connection.id}>
          <div className="setting-row">
            <div>
              <strong>{connection.name}</strong>
              <small>
                {connection.baseUrl} ·{" "}
                {connection.hasKey
                  ? "已保存密钥"
                  : connection.configured
                    ? "本机免密"
                    : "缺少密钥"}
              </small>
            </div>
            <div className="model-library-actions">
              <Button secondary onClick={() => open("connection", connection)}>
                编辑连接
              </Button>
              <Button
                secondary
                danger
                onClick={() => open("delete", connection)}
              >
                删除连接
              </Button>
            </div>
          </div>
          {models
            .filter((p) => p.connectionId === connection.id)
            .map((item) => (
              <div className="setting-row agent-model-row" key={item.id}>
                <div>
                  <strong>{item.model}</strong>
                  <small>
                    {!item.available
                      ? item.unavailableReason
                      : item.capabilities.length &&
                          item.maxComplexity &&
                          item.toolSupport === "supported"
                        ? "参与自动匹配"
                        : "待补充匹配条件，可作后备"}
                    {" · "}
                    {item.capabilities
                      .map((c) => MODEL_CAPABILITIES[c])
                      .join("、") || "未指定擅长任务"}{" "}
                    · {COMPLEXITIES[item.maxComplexity || 0]}
                  </small>
                  {item.purpose && <small>{item.purpose}</small>}
                </div>
                <div className="model-library-actions">
                  <Button
                    secondary
                    disabled={!connection.configured || Boolean(testing)}
                    onClick={async () => {
                      setTesting(item.id);
                      try {
                        notify(
                          (await mutate("model-test", { profileId: item.id }))
                            .note,
                        );
                      } catch {
                      } finally {
                        setTesting("");
                      }
                    }}
                  >
                    {testing === item.id ? "测试中…" : "测试模型"}
                  </Button>
                  <button
                    className="icon-button"
                    aria-label={`编辑模型能力 ${connection.name} ${item.model}`}
                    onClick={() => open("edit", item)}
                  >
                    <Pencil size={17} />
                  </button>
                </div>
              </div>
            ))}
        </div>
      ))}
      {deleting && (
        <Modal
          title="删除 API 连接"
          className="model-connection-removal"
          onClose={() => !saving && setForm(null)}
        >
          <p>
            删除「{form.name}」会一并移除该连接下的所有模型和已保存的 API 密钥。
          </p>
          {!hasReplacement && (
            <p>当前没有其他可用模型。接入或启用模型后，Bot 会自动绑定。</p>
          )}
          {changes.length > 0 && (
            <>
              {hasReplacement && <p>以下 Bot 将从下次请求起使用替代模型。</p>}
              <ul>
                {changes.map(({ bot, next }) => (
                  <li key={bot.id}>
                    {bot.name} →{" "}
                    {next
                      ? `${next.connectionName} · ${next.model}`
                      : "等待接入可用模型"}
                    {next && bot.vision && !next.vision && "（切换为文本输入）"}
                  </li>
                ))}
              </ul>
              {changes.some(
                ({ bot }) =>
                  bot.webProvider === "deepseek" &&
                  bot.webKeySource === "model",
              ) && (
                <p className="form-help">
                  复用模型密钥的 DeepSeek
                  搜索换到其他服务商后，需要单独配置搜索密钥。
                </p>
              )}
            </>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <Button secondary disabled={saving} onClick={() => setForm(null)}>
              取消
            </Button>
            <Button danger disabled={saving} onClick={remove}>
              {saving ? "删除中…" : "确认删除"}
            </Button>
          </div>
        </Modal>
      )}
      {form && !deleting && (
        <Modal
          title={titles[form.mode]}
          subtitle={
            isNew
              ? "建立一条独立连接，并将首个模型加入全局共享模型库。"
              : editingConnection
                ? "名称和密钥在使用这条连接的所有工作区生效。"
                : form.mode === "add"
                  ? "复用已有连接的密钥，添加另一个已开通的模型。"
                  : "这些能力用于所有自动选模的 Bot。"
          }
          onClose={() => !saving && setForm(null)}
        >
          <form onSubmit={submit}>
            {connectionFields ? (
              <>
                <Field label="连接名称">
                  <input
                    required
                    maxLength={80}
                    value={form.name}
                    onChange={(e) => set("name", e.target.value)}
                    placeholder="例如：写作团队的 GLM"
                  />
                </Field>
                <Field label="服务商">
                  <select
                    required
                    disabled={editingConnection}
                    value={form.provider}
                    onChange={(e) => {
                      const p = state.providers.find(
                        (p) => p.id === e.target.value,
                      );
                      if (p)
                        setForm((f) => ({
                          ...f,
                          provider: p.id,
                          baseUrl: p.baseUrl,
                          model: p.model,
                          apiKey: "",
                          reasoningEffort: "default",
                          reasoningProtocol: "auto",
                        }));
                    }}
                  >
                    <option value="" disabled>
                      请选择服务商
                    </option>
                    {state.providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field
                  label="API 地址"
                  hint={
                    editingConnection
                      ? "更换地址请新增一条连接。"
                      : "使用服务商提供的兼容接口地址。"
                  }
                >
                  <input
                    required
                    type="url"
                    readOnly={editingConnection}
                    value={form.baseUrl}
                    onChange={(e) => set("baseUrl", e.target.value)}
                    placeholder="https://…/v1"
                  />
                </Field>
                <Field
                  label="API Key"
                  hint={
                    editingConnection && form.hasKey
                      ? "留空保留已保存的密钥。"
                      : "密钥由本地执行器保管，本机免密接口可留空。"
                  }
                >
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={form.apiKey}
                    disabled={form.clearKey}
                    onChange={(e) => set("apiKey", e.target.value)}
                  />
                </Field>
                {editingConnection && form.hasKey && (
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={form.clearKey}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          clearKey: e.target.checked,
                          apiKey: "",
                        }))
                      }
                    />
                    移除此连接的密钥
                  </label>
                )}
              </>
            ) : (
              <Field label="已接入的 API">
                <select
                  required
                  disabled={form.mode === "edit"}
                  value={form.connectionId}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      connectionId: e.target.value,
                      reasoningEffort: "default",
                      reasoningProtocol: "auto",
                    }))
                  }
                >
                  {connections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {!editingConnection && (
              <>
                <Field
                  label={isNew ? "首个模型 ID" : "模型 ID"}
                  hint="填写服务商为这个账户开通的模型标识。"
                >
                  <input
                    required
                    maxLength={200}
                    readOnly={form.mode === "edit"}
                    value={form.model}
                    onChange={(e) => set("model", e.target.value)}
                  />
                </Field>
                {form.mode !== "edit" && (
                  <Field
                    label="任务匹配预设"
                    hint="按你对模型的了解选择。选用预设表示已确认支持工具调用，可在下方调整能力和成本。"
                  >
                    <select
                      value={form.preset || ""}
                      onChange={(e) => {
                        const preset = e.target.value,
                          match = matches[preset];
                        setForm((f) => ({
                          ...f,
                          preset,
                          capabilities: match?.[1] || [],
                          maxComplexity: match?.[2] || 0,
                          toolSupport: match ? "supported" : "unknown",
                        }));
                      }}
                    >
                      <option value="">手动设置或稍后补充</option>
                      {Object.entries(matches).map(([id, [label]]) => (
                        <option value={id} key={id}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </Field>
                )}
                <details
                  className="model-profile-options"
                  open={form.mode === "edit" || undefined}
                >
                  <summary>自动选模与思考强度</summary>
                  <p className="form-help">
                    选好擅长的任务、最高复杂度和工具调用能力，即可按任务匹配。也可以先接入，稍后在模型列表中补充。
                  </p>
                  <ModelReasoning
                    value={{
                      ...form,
                      provider: isNew
                        ? form.provider
                        : connections.find((c) => c.id === form.connectionId)
                            ?.provider,
                    }}
                    Field={Field}
                    onChange={(next) =>
                      setForm((current) => ({ ...current, ...next }))
                    }
                  />
                  <Field
                    label="适合的任务"
                    hint="例如：英文长文写作与润色；事实核查、逻辑审核；代码与数据处理。"
                  >
                    <textarea
                      rows={3}
                      maxLength={600}
                      value={form.purpose}
                      onChange={(e) => set("purpose", e.target.value)}
                    />
                  </Field>
                  <label className="check-label">
                    <span>擅长的能力（按实际使用经验选择）</span>
                  </label>
                  <div className="form-grid">
                    {Object.entries(MODEL_CAPABILITIES).map(([key, label]) => (
                      <label className="check-label" key={key}>
                        <input
                          type="checkbox"
                          checked={(form.capabilities || []).includes(key)}
                          onChange={(e) =>
                            set(
                              "capabilities",
                              e.target.checked
                                ? [...(form.capabilities || []), key]
                                : (form.capabilities || []).filter(
                                    (c) => c !== key,
                                  ),
                            )
                          }
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                  <Field label="适合处理的最高复杂度">
                    <select
                      value={form.maxComplexity || 0}
                      onChange={(e) =>
                        set("maxComplexity", Number(e.target.value))
                      }
                    >
                      {COMPLEXITIES.map((label, i) => (
                        <option key={i} value={i}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field
                    label="相对成本"
                    hint="按你实际使用价格配置；满足能力需求后优先较低成本，不是实时价格。"
                  >
                    <select
                      value={form.costTier || 0}
                      onChange={(e) => set("costTier", Number(e.target.value))}
                    >
                      <option value={0}>未知（按中档排序）</option>
                      <option value={1}>低</option>
                      <option value={2}>中</option>
                      <option value={3}>高</option>
                    </select>
                  </Field>
                  <Field
                    label="工具调用能力"
                    hint="自动匹配要求能力、复杂度和工具调用均已配置。"
                  >
                    <select
                      value={form.toolSupport || "unknown"}
                      onChange={(e) => set("toolSupport", e.target.value)}
                    >
                      <option value="unknown">尚未确认</option>
                      <option value="supported">支持</option>
                      <option value="unsupported">不支持</option>
                    </select>
                  </Field>
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={form.enabled}
                      onChange={(e) => set("enabled", e.target.checked)}
                    />
                    允许 Bot 和子 Agent 自动选用
                  </label>
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={form.vision}
                      onChange={(e) => set("vision", e.target.checked)}
                    />
                    此模型支持图像输入
                  </label>
                  <p className="form-help">
                    图像还需要主 Bot
                    已启用视觉输入。选择其他模型后，任务资料会发送至该
                    API；工具权限仍继承主 Bot，密钥由本地执行器保管。
                  </p>
                </details>
              </>
            )}
            {error && <p className="form-error">{error}</p>}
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
                {saving
                  ? "保存中…"
                  : isNew
                    ? "新增连接并接入模型"
                    : editingConnection
                      ? "保存连接更改"
                      : form.mode === "add"
                        ? "添加共享模型"
                        : "保存模型能力"}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </section>
  );
}
