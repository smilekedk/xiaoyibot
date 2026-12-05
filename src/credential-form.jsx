import React, { useState } from "react";
import { ShieldCheck, X } from "lucide-react";

export function CredentialForm({ request, botName, onClose, onSubmit }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (cancelled = false) => {
    setBusy(true);
    setError("");
    try {
      await onSubmit({
        id: request.id,
        cancelled,
        ...(!cancelled && { values: { username, password } }),
      });
    } catch (e) {
      setError(e.message);
    } finally {
      setPassword("");
      setUsername("");
      setBusy(false);
    }
  };
  return (
    <div className="modal-overlay">
      <section
        className="modal credential-form"
        role="dialog"
        aria-modal="true"
        aria-label="安全输入登录信息"
      >
        <div className="modal-heading">
          <div>
            <h2>
              <ShieldCheck size={22} />
              安全输入登录信息
            </h2>
            <p>{botName} 需要你协助登录</p>
          </div>
          <button
            className="icon-button"
            type="button"
            aria-label="稍后填写"
            disabled={busy}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>
        <div className="credential-destination">
          <span>仅填写到此网站</span>
          <strong>{request.origin}</strong>
          <small>{request.url}</small>
        </div>
        <p className="credential-reason">{request.reason}</p>
        <form
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          {request.usernameRequired && (
            <div className="field">
              <label htmlFor="secure-username">登录账号</label>
              <input
                id="secure-username"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                autoComplete="off"
                maxLength={1000}
                required
                disabled={busy}
              />
            </div>
          )}
          <div className="field">
            <label htmlFor="secure-password">登录密码</label>
            <input
              id="secure-password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="new-password"
              maxLength={4096}
              required
              disabled={busy}
            />
          </div>
          <p className="credential-help">
            账号和密码由本地程序直接填入网页，不发给模型，不保存到聊天、记忆或工作记录。此操作不会自动点击登录。
          </p>
          <p className="credential-help">
            安全输入开启后，本次运行会暂停图像读取和截图，Bot
            可继续使用脱敏后的网页文字。
          </p>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <button
              className="button secondary"
              type="button"
              disabled={busy}
              onClick={() => submit(true)}
            >
              取消请求
            </button>
            <button className="button" type="submit" disabled={busy}>
              {busy ? "正在安全填写…" : "安全填写到网页"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
