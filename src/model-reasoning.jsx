import React from "react";
import { reasoningOptions } from "../shared/model-options.mjs";
export function ModelReasoning({ value, onChange, Field }) {
  const info = reasoningOptions(value);
  const selected = value.reasoningEffort || "default";
  return (
    <div className="model-reasoning">
      <Field label="思考强度" hint={info.hint}>
        <select
          value={selected}
          onChange={(e) => onChange({ reasoningEffort: e.target.value })}
        >
          {!info.options.some((o) => o.id === selected) && (
            <option value={selected} disabled>
              原设置不适用于当前模型，请重选
            </option>
          )}
          {info.options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </Field>
      <details className="reasoning-advanced">
        <summary>兼容接口的思考参数</summary>
        <Field
          label="思考参数协议"
          hint="通常保持自动识别。仅在服务商明确支持相应参数时更改；切换协议会重置强度。"
        >
          <select
            value={value.reasoningProtocol || "auto"}
            onChange={(e) =>
              onChange({
                reasoningProtocol: e.target.value,
                reasoningEffort: "default",
              })
            }
          >
            <option value="auto">自动识别</option>
            <option value="deepseek">DeepSeek 思考与强度</option>
            <option value="glm-fixed">GLM 5.3（始终思考）</option>
            <option value="glm-effort">GLM 5.2</option>
            <option value="glm-toggle">GLM 思考开关</option>
            <option value="qwen-budget">Qwen 思考预算</option>
            <option value="effort">reasoning_effort 兼容（低／中／高）</option>
            <option value="none">不发送，由高级参数指定</option>
          </select>
        </Field>
      </details>
    </div>
  );
}
