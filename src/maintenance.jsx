import React, { useEffect, useState } from "react";
import { api } from "./api";
import "./maintenance.css";

export function MaintenanceDialog({
  action,
  targetId,
  Modal,
  Button,
  onClose,
  onDone,
}) {
  const [plan, setPlan] = useState(null),
    [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const clear = action === "clear_tasks";
  const workspace = action === "delete_workspace";
  const loadPlan = () =>
    api(
      `maintenance/preview?action=${action}&targetId=${encodeURIComponent(targetId || "")}`,
    );
  useEffect(() => {
    let live = true;
    setPlan(null);
    setConfirmation("");
    setError("");
    api(
      `maintenance/preview?action=${action}&targetId=${encodeURIComponent(targetId || "")}`,
    )
      .then((value) => {
        if (live) setPlan(value);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [action, targetId]);
  return (
    <Modal
      title={
        clear
          ? "清空全部任务"
          : workspace
            ? "删除工作区"
            : action === "delete_bot"
              ? "删除 Bot"
              : "删除群组"
      }
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      {plan && (
        <form
          className="maintenance-form"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError("");
            try {
              const result = await api("maintenance", {
                action,
                targetId,
                confirmation: clear ? confirmation : plan.confirmation,
                ...(workspace ? { previewToken: plan.previewToken } : {}),
              });
              await onDone(result);
            } catch (e) {
              setError(e.message);
              if (workspace) {
                try {
                  setPlan(await loadPlan());
                } catch {
                  setPlan(null);
                }
              }
            } finally {
              setBusy(false);
            }
          }}
        >
          <p>
            {clear
              ? "停止全部工作，清空任务、聊天和执行记录。"
              : `确定删除「${plan.name}」？相关工作链会先停止，防止继续执行或向已删除的对象发消息。`}
          </p>
          <div className="maintenance-summary">
            {workspace && (
              <span>
                删除 Bot <strong>{plan.botCount}</strong>
              </span>
            )}
            <span>
              涉及任务 <strong>{plan.taskCount}</strong>
            </span>
            <span>
              尚未结束 <strong>{plan.activeCount}</strong>
            </span>
            <span>
              {workspace ? "删除计划" : "暂停计划"}{" "}
              <strong>{plan.scheduleCount}</strong>
            </span>
          </div>
          {clear ? (
            <p>
              保留
              Bot、群组、API、网站配置与登录、长期记忆、技能和本地稿件。所有定时计划会暂停，可在自动化页面重新启用。
            </p>
          ) : workspace ? (
            <>
              <p>
                将删除本工作区、主 Bot 及其成员，清理该区 {plan.purgeTaskCount}{" "}
                项任务、聊天和执行记录、专属记忆、技能与网站登录。
                同时删除仅含本区成员的 {plan.groupCount} 个群组；涉及其他 Bot 的{" "}
                {plan.mixedGroupCount} 个旧群组只移除本区成员。
              </p>
              {plan.externalTaskCount > 0 && (
                <p className="form-error">
                  另有 {plan.externalTaskCount} 项其他 Bot
                  的旧接力任务与本区关联，将一起停止，但保留它们的记录。
                </p>
              )}
              <p>
                本地文件夹不会删除，稿件、附件、成果索引和用量统计保留。共享
                API、明确共享的通用记忆和技能、其他工作区的数据保留。
              </p>
              <p className="form-help">
                保留的本地目录：{plan.directory || "尚未设置"}
              </p>
            </>
          ) : action === "delete_bot" ? (
            <p>
              会从 {plan.groupCount} 个群组移除，并清除该 Bot
              的专属登录和个人记忆。共享 API 连接、其他 Bot
              和已生成文件保留。空群组保留，可以重新添加成员。
            </p>
          ) : (
            <p>
              群成员
              Bot、共享连接和已生成文件保留。该群的专属记忆与技能将移除，历史任务保留为已停止记录。
            </p>
          )}
          <p className="form-help">
            执行前自动保存本地数据库备份。已经发布的网站内容或已提交的远程生成任务不会撤回。
          </p>
          {clear && (
            <label>
              输入「{plan.confirmation}」确认
              <input
                value={confirmation}
                onChange={(e) => setConfirmation(e.target.value)}
                disabled={busy}
                autoComplete="off"
              />
            </label>
          )}
          {error && <p className="form-error">{error}</p>}
          <div className="form-actions">
            <Button secondary type="button" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button
              type="submit"
              disabled={busy || (clear && confirmation !== plan.confirmation)}
            >
              {busy ? "正在停止并备份…" : clear ? "确认清空" : "确认删除"}
            </Button>
          </div>
        </form>
      )}
      {!plan && <p>{error || "正在检查影响范围…"}</p>}
    </Modal>
  );
}
