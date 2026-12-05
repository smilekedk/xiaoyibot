import React from "react";
import { describeApproval } from "../shared/approval-description.mjs";

export function ApprovalExplanation({ approval, state, siteScopeOrigin }) {
  const view = describeApproval(approval, state);
  return (
    <section className="approval-explanation" aria-label="操作说明">
      <h3>{view.title}</h3>
      <p className="approval-description">{view.description}</p>
      {view.purpose && (
        <p className="approval-purpose">
          <strong>
            {view.unverified
              ? "Bot 自述用途（未经系统验证）："
              : "Bot 提供的用途："}
          </strong>
          {view.purpose}
        </p>
      )}
      {view.warnings.length > 0 && (
        <div className="approval-notices" role="note">
          {view.warnings.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
        </div>
      )}
      {view.fields.length > 0 && (
        <dl className="approval-facts">
          {view.fields.map(({ label, values }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                {values.map((value, index) => (
                  <div key={index}>{value}</div>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {view.steps.length > 0 && (
        <div className="approval-steps">
          <strong>准备执行</strong>
          <ol>
            {view.steps.map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ol>
        </div>
      )}
      <p className="approval-impact">
        <strong>可能的影响：</strong>
        {view.impact}
      </p>
      {view.goal && (
        <details className="approval-task">
          <summary>
            对应任务：
            {view.goal.length > 90 ? `${view.goal.slice(0, 90)}…` : view.goal}
          </summary>
          <p>{view.goal}</p>
        </details>
      )}
      <details
        className="approval-technical"
        open={view.expandDetails || undefined}
      >
        <summary>
          {approval.name === "terminal_run"
            ? "查看命令与完整参数"
            : "查看完整参数"}
        </summary>
        <p>
          工具：<code>{approval.name}</code>
        </p>
        {view.policyReason && <p>为什么需要确认：{view.policyReason}</p>}
        <pre>{JSON.stringify(approval.args || {}, null, 2)}</pre>
      </details>
      <p className="approval-once">
        {siteScopeOrigin
          ? `本次确认还会允许此 Bot 在当前任务内继续操作 ${siteScopeOrigin} 的页面；任务详情里可撤销。`
          : "仅允许这一次操作，后续操作仍按你的权限设置处理。"}
      </p>
    </section>
  );
}
