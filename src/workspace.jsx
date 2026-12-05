import React, { useState } from "react";
import { FolderOpen, ArrowUpRight, Loader2 } from "lucide-react";

export function WorkspaceForm({
  state,
  initial = false,
  botWorkspace,
  onSave,
  onClose,
}) {
  const cloud = state.runtime.executionMode === "cloud";
  const [directory, setDirectory] = useState(
    botWorkspace
      ? botWorkspace.directory || botWorkspace.suggestedDirectory || ""
      : state.settings.workspace || "",
  );
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState(
    botWorkspace ? "" : state.runtime.workspaceError || "",
  );
  const pending =
    (!botWorkspace && state.runtime.active) ||
    state.tasks.some(
      (task) =>
        (!botWorkspace || task.botWorkspaceId === botWorkspace.id) &&
        !["completed", "failed", "cancelled"].includes(task.status),
    );
  const choose = async () => {
    setChoosing(true);
    setError("");
    try {
      const selected = await window.xiaoyiDesktop.chooseWorkspace(directory);
      if (selected) setDirectory(selected);
    } catch (failure) {
      setError(`无法打开文件夹选择器：${failure.message}`);
    } finally {
      setChoosing(false);
    }
  };
  return (
    <form
      className="workspace-form"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setError("");
        try {
          await onSave(directory);
        } catch (failure) {
          setError(failure.message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <label htmlFor="workspace-directory">
        {botWorkspace
          ? cloud
            ? "服务器工作目录"
            : "本地工作目录（文件夹）"
          : "未归属 Bot 的默认工作目录"}
      </label>
      <div className="workspace-path-control">
        <input
          id="workspace-directory"
          required
          autoFocus
          value={directory}
          disabled={busy || choosing}
          onChange={(event) => setDirectory(event.target.value)}
          placeholder={
            cloud ? "服务器上的绝对路径，例如 /workspace" : "例如 D:\小易工作区"
          }
          spellCheck={false}
        />
        {!cloud && window.xiaoyiDesktop?.chooseWorkspace && (
          <button
            className="button secondary"
            type="button"
            onClick={choose}
            disabled={busy || choosing}
          >
            {choosing ? (
              <Loader2 size={16} className="spin" />
            ) : (
              <FolderOpen size={16} />
            )}{" "}
            选择文件夹
          </button>
        )}
      </div>
      <p className="workspace-help">
        {botWorkspace &&
          "该主 Bot 和所属成员共用此目录。请选择独立文件夹，不能与其他工作区相同或互相包含。"}
        {cloud
          ? "输入服务器上的工作目录，不能使用本机文件夹选择器。"
          : window.xiaoyiDesktop?.chooseWorkspace
            ? "选择一个专用文件夹，也可以输入完整路径。"
            : "输入本机文件夹的完整路径。"}
        保存时会检查读写权限，并创建尚不存在的文件夹。
      </p>
      <div className="workspace-note">
        <FolderOpen size={21} />
        <div>
          <strong>
            {botWorkspace && !botWorkspace.configured
              ? "设置后，这个工作区才能开始执行任务"
              : initial
                ? "给工作成果一个固定的位置"
                : "切换后，新任务使用新目录"}
          </strong>
          <p>
            {initial
              ? "文章、下载的资料和生成的文件都保存在这里。以后可在“设置与连接”中更改。"
              : "已有文件留在原处，历史成果链接仍可打开。Bot、记忆、API 设置和浏览器登录资料继续保留。"}
          </p>
        </div>
      </div>
      {pending && (
        <p className="workspace-help">
          {botWorkspace
            ? "这个工作区还有未完成的任务，请先完成或取消后再更改目录。"
            : "还有未完成的任务。首次设置可确认原目录继续工作；切换到其他目录前，请先完成或取消这些任务。"}
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="form-actions">
        {!initial && (
          <button
            className="button secondary"
            type="button"
            onClick={onClose}
            disabled={busy}
          >
            取消
          </button>
        )}
        <button
          className="button"
          type="submit"
          disabled={busy || choosing || !directory.trim()}
        >
          {busy ? (
            <>
              <Loader2 size={15} className="spin" /> 正在保存…
            </>
          ) : (
            <>
              {initial
                ? "保存并进入工作台"
                : botWorkspace
                  ? "保存工作目录"
                  : "保存工作区域"}
              <ArrowUpRight size={15} />
            </>
          )}
        </button>
      </div>
    </form>
  );
}

export function WorkspaceOnboarding(props) {
  return (
    <main className="workspace-onboarding">
      <div className="workspace-welcome-brand">
        <img src="/robot-icon.png" alt="小易 Bot 机器人图标" />
        <span>
          小易 Bot<span>本地智能体工作台</span>
        </span>
      </div>
      <section
        className="workspace-welcome-card"
        aria-labelledby="workspace-welcome-title"
      >
        <span className="workspace-step">开始之前 · 选择工作区域</span>
        <h1 id="workspace-welcome-title">让 Bot 在这里开始工作</h1>
        <p className="workspace-welcome-description">
          先选择存放资料和成果的文件夹，完成设置后即可进入工作台。
        </p>
        <WorkspaceForm {...props} initial />
        {props.executionControl}
      </section>
      <p className="workspace-welcome-footer">
        工作区域保存在当前执行环境，下次启动无需重复设置。
      </p>
    </main>
  );
}
