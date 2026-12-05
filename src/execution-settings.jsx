import React, { useEffect, useState } from "react";
import { Cloud, Monitor, X, Loader2 } from "lucide-react";
import { executionApi } from "./api";

export function ExecutionSettings({ compact = false }) {
  const [open, setOpen] = useState(!compact);
  const [config, setConfig] = useState(null);
  const [name, setName] = useState("我的服务器");
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const load = async () => {
    const next = await executionApi();
    setConfig(next);
    setName(next.name);
    setUrl(next.url);
  };
  useEffect(() => {
    if (open) load().catch((e) => setNotice(e.message));
  }, [open]);
  const act = async (work) => {
    setBusy(true);
    setNotice("");
    try {
      await work();
    } catch (error) {
      setNotice(error.message);
    } finally {
      setBusy(false);
    }
  };
  const select = (mode) =>
    act(async () => {
      await executionApi("mode", { mode });
      location.reload();
    });
  const content = (
    <section
      className="settings-section execution-settings"
      aria-label="运行模式"
    >
      <h2>运行模式</h2>
      <p>
        本地和云端各自保存
        Bot、任务、文件与登录状态，不会自动迁移或同步。切换视图不停止另一端已有任务和计划。
      </p>
      <div className="execution-choices">
        <button
          className={`execution-choice ${config?.mode === "local" ? "selected" : ""}`}
          disabled={busy}
          onClick={() => select("local")}
        >
          <Monitor size={22} />
          <strong>本地运行</strong>
          <small>使用这台电脑，保留现有工作台</small>
          {config?.mode === "local" && <span>当前模式</span>}
        </button>
        <button
          className={`execution-choice ${config?.mode === "cloud" ? "selected" : ""}`}
          disabled={busy || !config?.url || !config?.hasKey}
          onClick={() => select("cloud")}
        >
          <Cloud size={22} />
          <strong>云端运行</strong>
          <small>任务在服务器执行，本机退出后仍可继续</small>
          <span>
            {config?.mode === "cloud"
              ? "当前模式"
              : config?.url && config.hasKey
                ? "连接并切换"
                : "服务器可稍后配置"}
          </span>
        </button>
      </div>
      <p className="workspace-help">
        {config?.mode === "cloud"
          ? "当前操作的是服务器上的文件和浏览器；云端不会操作你电脑的桌面。可随时切回本地，包括服务器断线时。"
          : "还没有服务器也可以正常使用。以后填写下面的连接信息即可启用云端。"}
      </p>
      {!!config?.localActive && (
        <p>本地仍有 {config.localActive} 项任务执行中。</p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          act(async () => {
            const next = await executionApi("profile", { name, url, key });
            setConfig(next);
            setKey("");
            setNotice("配置已保存。未切换运行环境，稍后可测试并连接。");
          });
        }}
      >
        <label>
          服务器名称
          <input
            value={name}
            maxLength={60}
            disabled={busy || config?.mode === "cloud"}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          服务器地址
          <input
            value={url}
            placeholder="https://bot.example.com（可以暂时留空）"
            disabled={busy || config?.mode === "cloud"}
            onChange={(e) => setUrl(e.target.value)}
            spellCheck={false}
          />
        </label>
        <label>
          服务器连接密钥
          <input
            type="password"
            autoComplete="new-password"
            value={key}
            placeholder={
              config?.hasKey
                ? "已加密保存，留空保留；更换地址须重新填写"
                : "以后由服务器初始化命令生成"
            }
            disabled={busy || config?.mode === "cloud"}
            onChange={(e) => setKey(e.target.value)}
          />
        </label>
        {config?.mode === "cloud" && <p>修改连接前先切回本地运行。</p>}
        <div className="form-actions">
          <button
            className="button secondary"
            type="button"
            disabled={busy || !config?.url || !config?.hasKey}
            onClick={() =>
              act(async () => {
                const result = await executionApi("test", {});
                setConfig(result);
                setNotice(result.note);
              })
            }
          >
            测试已保存的连接
          </button>
          <button
            className="button"
            disabled={busy || !config || config.mode === "cloud"}
            type="submit"
          >
            {busy && <Loader2 size={14} className="spin" />}保存服务器配置
          </button>
        </div>
      </form>
      {notice && (
        <p role="status" className="execution-notice">
          {notice}
        </p>
      )}
    </section>
  );
  if (!compact) return content;
  return (
    <>
      <button className="button secondary" onClick={() => setOpen(true)}>
        <Cloud size={16} />
        运行模式
      </button>
      {open && (
        <div className="modal-overlay">
          <section
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label="选择运行模式"
          >
            <div className="modal-heading">
              <h2>本地 / 云端</h2>
              <button
                className="icon-button"
                aria-label="关闭运行模式"
                onClick={() => setOpen(false)}
              >
                <X size={18} />
              </button>
            </div>
            {content}
          </section>
        </div>
      )}
    </>
  );
}
