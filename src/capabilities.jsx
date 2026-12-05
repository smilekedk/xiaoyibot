import React, { useState } from "react";
import { api } from "./api";
import { ACCESS_MODES } from "../shared/access.mjs";
export function AccessControl({ value, onChange, Field, group = false }) {
  const mode = value.accessMode || (group ? "inherit" : "full");
  return (
    <div className="access-control">
      <Field
        label={group ? "群组统一权限" : "访问范围"}
        hint={
          group
            ? "群规则只会收紧权限，并作用于本群任务及其委派链；不会扩大成员已有工具权限。"
            : "危险操作仍按设置中的授权模式执行，禁用的工具始终不可用。"
        }
      >
        <select
          value={mode}
          onChange={(e) => onChange({ accessMode: e.target.value })}
        >
          {group && <option value="inherit">成员各自设置</option>}
          {ACCESS_MODES.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </Field>
      {mode !== "inherit" && (
        <p className="form-help">
          {ACCESS_MODES.find((o) => o.id === mode)?.hint}
        </p>
      )}
    </div>
  );
}
export function BotCapabilities({ value, state, onChange }) {
  const servers = state.mcpServers || [];
  const skills = state.skills.filter(
    (s) =>
      s.skillKind === "general" &&
      s.status === "confirmed" &&
      (s.scope === "global" || s.scope === `bot:${value.id}`),
  );
  const toggle = (field, key, checked, negative = false) => {
    const items = value[field] || [];
    onChange({
      [field]: (negative ? !checked : checked)
        ? [...new Set([...items, key])]
        : items.filter((id) => id !== key),
    });
  };
  return (
    <div className="bot-capabilities">
      <h3>使用共享能力</h3>
      <p className="form-help">
        服务与通用技能配置一次，可分配给多个
        Bot。网站、群组和任务的专属技能仍按原范围隔离。
      </p>
      <h4>MCP 服务</h4>
      {servers.length ? (
        servers.map((s) => (
          <label className="check-label" key={s.id}>
            <input
              type="checkbox"
              checked={(value.mcpServerIds || []).includes(s.id)}
              onChange={(e) => toggle("mcpServerIds", s.id, e.target.checked)}
            />
            {s.name}
            <small>
              {s.enabled && s.testedAt
                ? `${s.tools.length} 个工具`
                : "待启用或连接测试"}
            </small>
          </label>
        ))
      ) : (
        <p className="form-help">在“设置与连接 → MCP 服务”中添加。</p>
      )}
      <h4>通用技能</h4>
      {skills.length ? (
        skills.map((s) => (
          <label className="check-label" key={s.id}>
            <input
              type="checkbox"
              checked={!(value.disabledSkillIds || []).includes(s.id)}
              onChange={(e) =>
                toggle("disabledSkillIds", s.id, e.target.checked, true)
              }
            />
            {s.name}
          </label>
        ))
      ) : (
        <p className="form-help">技能库中确认可共享的通用技能会在这里显示。</p>
      )}
    </div>
  );
}
export function McpSettings({ state, mutate, Button, Field, Modal, notify }) {
  const [form, setForm] = useState(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const open = (item) => {
    setError("");
    setForm({
      ...{
        name: "",
        transport: "http",
        url: "",
        command: "node",
        enabled: true,
      },
      ...item,
      argsText: JSON.stringify(item?.args || [], null, 2),
      secretsText: "",
    });
  };
  const set = (key, value) => setForm((old) => ({ ...old, [key]: value }));
  return (
    <section className="settings-section">
      <div className="inline-heading">
        <h2>MCP 服务</h2>
        <Button secondary onClick={() => open()}>
          添加 MCP 服务
        </Button>
      </div>
      <p>
        连接远程服务或本地 MCP 程序，然后在各 Bot
        设置中选择使用。调用前会显示工具与参数，等待你授权。
      </p>
      {(state.mcpServers || []).map((s) => (
        <div className="setting-row" key={s.id}>
          <div>
            <strong>{s.name}</strong>
            <small>
              {s.transport === "stdio" ? "本地程序" : "Streamable HTTP"} ·{" "}
              {s.enabled ? `${s.tools.length} 个已发现工具` : "已停用"}
              {s.testedAt ? " · 已连接" : " · 待测试"}
            </small>
          </div>
          <div className="mcp-actions">
            <Button
              secondary
              disabled={busy || !s.enabled}
              onClick={async () => {
                setBusy(true);
                try {
                  const result = await mutate("mcp-test", { id: s.id });
                  notify(`已连接，发现 ${result.toolCount} 个工具`);
                } catch (e) {
                  notify(e.message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              授权连接并读取工具
            </Button>
            <Button secondary onClick={() => open(s)}>
              设置
            </Button>
          </div>
        </div>
      ))}
      {form && (
        <Modal
          title={form.id ? "MCP 服务设置" : "添加 MCP 服务"}
          onClose={() => !busy && setForm(null)}
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setError("");
              setBusy(true);
              try {
                await mutate("mcp", {
                  id: form.id,
                  name: form.name,
                  transport: form.transport,
                  url: form.url,
                  command: form.command,
                  args: JSON.parse(form.argsText),
                  enabled: form.enabled,
                  clearSecret: form.clearSecret,
                  ...(form.secretsText
                    ? { secrets: JSON.parse(form.secretsText) }
                    : {}),
                });
                setForm(null);
              } catch (e) {
                setError(e.message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <Field label="MCP 服务名称">
              <input
                required
                value={form.name}
                onChange={(e) => set("name", e.target.value)}
              />
            </Field>
            <Field label="连接方式">
              <select
                value={form.transport}
                onChange={(e) => set("transport", e.target.value)}
              >
                <option value="http">远程或本机 Streamable HTTP</option>
                <option value="stdio">本地 stdio 程序</option>
              </select>
            </Field>
            {form.transport === "http" ? (
              <Field
                label="MCP 地址"
                hint="例如 https://example.com/mcp；本机可使用 HTTP。"
              >
                <input
                  required
                  value={form.url}
                  onChange={(e) => set("url", e.target.value)}
                />
              </Field>
            ) : (
              <>
                <Field
                  label="启动程序"
                  hint="node 使用软件内置运行时；也可填写 .exe 的绝对路径。"
                >
                  <input
                    required
                    value={form.command}
                    onChange={(e) => set("command", e.target.value)}
                  />
                </Field>
                <Field
                  label="启动参数（JSON 数组）"
                  hint='例如 ["G:/tools/my-mcp-server.mjs"]；密钥请放在下面的环境变量中。'
                >
                  <textarea
                    value={form.argsText}
                    rows={3}
                    onChange={(e) => set("argsText", e.target.value)}
                  />
                </Field>
                <p className="form-help">
                  连接测试和获准调用会启动此程序。工作目录是当前工作区；本地 MCP
                  程序以你的系统账号运行，其访问范围由程序本身决定。
                </p>
              </>
            )}
            <Field
              label={
                form.transport === "http"
                  ? "认证请求头（JSON，留空保留）"
                  : "环境变量凭据（JSON，留空保留）"
              }
              hint={
                form.hasSecret
                  ? `已加密保存：${(form.secretNames || []).join("、")}`
                  : form.transport === "http"
                    ? '例如 {"Authorization":"Bearer ..."}'
                    : '例如 {"SERVICE_API_KEY":"..."}'
              }
            >
              <input
                type="password"
                autoComplete="new-password"
                value={form.secretsText}
                onChange={(e) => set("secretsText", e.target.value)}
              />
            </Field>
            {form.hasSecret && (
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={Boolean(form.clearSecret)}
                  onChange={(e) => set("clearSecret", e.target.checked)}
                />
                清除此服务已保存的凭据
              </label>
            )}
            <label className="check-label">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => set("enabled", e.target.checked)}
              />
              启用服务
            </label>
            <p className="form-help">
              保存后点击“授权连接并读取工具”；参数或凭据改变后需重新测试。服务端返回的指令不会改变
              Bot 权限。
            </p>
            {error && (
              <p role="alert" className="form-error">
                {error}
              </p>
            )}
            <div className="form-actions">
              <Button
                secondary
                type="button"
                disabled={busy}
                onClick={() => setForm(null)}
              >
                取消
              </Button>
              <Button disabled={busy} type="submit">
                保存 MCP 服务
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </section>
  );
}
