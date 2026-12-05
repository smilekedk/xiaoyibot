import React, { useState } from "react";

export function WebsiteSettings({ state, mutate }) {
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const profiles = state.websites || [];
  const save = async (value) => {
    setBusy(true);
    setError("");
    try {
      await mutate("websites", value, "网站资料已保存");
      setEditing(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      className="settings-section website-settings"
      aria-label="网站资料与登录复用"
    >
      <h2>网站资料与登录复用</h2>
      <p>
        同一 Bot
        在私聊和群聊处理同一网站时，复用已确认的后台入口与登录会话。密码不写入记忆，群组规则和任务记录分别保留。
      </p>
      {profiles.map((profile) => (
        <div className="model-row" key={profile.id}>
          <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            <strong>
              {state.bots.find((bot) => bot.id === profile.botId)?.name} ·{" "}
              {profile.origin}
            </strong>
            <small>{profile.adminUrl}</small>
            <small>
              {!profile.enabled
                ? "跨会话复用已关闭"
                : profile.hasSavedSession
                  ? "已有会话快照，使用时核对登录状态"
                  : profile.credentialAt
                    ? "曾填写安全表单，尚无可复用会话"
                    : "已登记入口，尚无可复用会话"}
            </small>
          </div>
          <button
            type="button"
            className="subtle-button"
            disabled={busy}
            onClick={() => {
              setEditing({ ...profile });
              setError("");
            }}
          >
            编辑网站资料
          </button>
        </div>
      ))}
      {!editing && (
        <button
          type="button"
          className="subtle-button"
          onClick={() => {
            setEditing({
              botId: state.bots[0]?.id || "",
              origin: "",
              adminUrl: "",
              enabled: true,
              shareLogin: true,
            });
            setError("");
          }}
        >
          添加网站资料
        </button>
      )}
      {editing && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save(editing);
          }}
        >
          <div className="form-grid">
            <label className="field">
              所属 Bot
              <select
                aria-label="网站资料所属 Bot"
                disabled={Boolean(editing.id) || busy}
                value={editing.botId}
                onChange={(e) =>
                  setEditing({ ...editing, botId: e.target.value })
                }
              >
                {state.bots.map((bot) => (
                  <option key={bot.id} value={bot.id}>
                    {bot.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              网站来源
              <input
                aria-label="网站资料的网站来源"
                type="url"
                required
                disabled={Boolean(editing.id) || busy}
                placeholder="https://example.com"
                value={editing.origin}
                onChange={(e) =>
                  setEditing({ ...editing, origin: e.target.value })
                }
              />
            </label>
          </div>
          <label className="field">
            后台固定入口
            <input
              aria-label="网站资料的后台入口"
              type="url"
              required
              disabled={busy}
              placeholder="https://example.com/studio/"
              value={editing.adminUrl}
              onChange={(e) =>
                setEditing({ ...editing, adminUrl: e.target.value })
              }
            />
          </label>
          <label className="check">
            <input
              type="checkbox"
              disabled={busy}
              checked={editing.enabled}
              onChange={(e) =>
                setEditing({ ...editing, enabled: e.target.checked })
              }
            />
            在此 Bot 的私聊与群聊间复用网站入口
          </label>
          <label className="check">
            <input
              type="checkbox"
              disabled={busy}
              checked={editing.shareLogin}
              onChange={(e) =>
                setEditing({ ...editing, shareLogin: e.target.checked })
              }
            />
            复用已保存的登录会话
          </label>
          <p className="form-help">
            仅限同一
            Bot、同一网站，不新增发布或修改权限。关闭后影响后续会话载入，不退出已经打开的页面。网站要求仍在记忆页按网站范围设置。
          </p>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="subtle-button"
              disabled={busy}
              onClick={() => setEditing(null)}
            >
              取消编辑
            </button>
            <button className="subtle-button" type="submit" disabled={busy}>
              {busy ? "保存中…" : "保存网站资料"}
            </button>
          </div>
        </form>
      )}
      <p className="form-help">
        安全表单确认过的固定入口会自动登记。会话过期时，Bot
        先核对页面，再请你通过安全表单重新登录。
      </p>
    </section>
  );
}
