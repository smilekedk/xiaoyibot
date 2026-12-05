import React, { useId, useState } from "react";
import { workKinds } from "../shared/work-contract.mjs";
import "./work-capabilities.css";

export function WorkCapabilitiesEditor({ value, onChange }) {
  const id = useId();
  const [languages, setLanguages] = useState(
    (value?.languages || []).join(", "),
  );
  const [pairs, setPairs] = useState(
    (value?.translationPairs || [])
      .map((p) => `${p.from} → ${p.to}`)
      .join("\n"),
  );
  const kinds = value?.kinds || [];
  const update = (change) =>
    onChange({
      kinds,
      languages: value?.languages || [],
      translationPairs: value?.translationPairs || [],
      ...change,
    });
  return (
    <fieldset className="work-capabilities">
      <legend>可承接的工作</legend>
      <p className="hint">
        用于自动派活，角色名称和关键词仅供介绍。未配置的成员仍可手动派活；自动翻译只选择语言方向匹配的成员。
      </p>
      <div className="work-capabilities-options">
        {Object.entries(workKinds).map(([id, label]) => (
          <label key={id}>
            <input
              type="checkbox"
              checked={kinds.includes(id)}
              onChange={(e) =>
                update({
                  kinds: e.target.checked
                    ? [...kinds, id]
                    : kinds.filter((k) => k !== id),
                })
              }
            />
            {label}
          </label>
        ))}
      </div>
      {kinds.some((k) => ["writing", "review"].includes(k)) && (
        <label>
          工作语言
          <input
            aria-label="工作语言"
            value={languages}
            placeholder="例如 zh-Hans, en, ja"
            onChange={(e) => {
              setLanguages(e.target.value);
              update({
                languages: e.target.value.split(/[,，\s]+/).filter(Boolean),
              });
            }}
          />
        </label>
      )}
      {kinds.includes("translation") && (
        <label>
          <span id={id + "-pairs"}>翻译方向（每行一组）</span>
          <textarea
            aria-labelledby={id + "-pairs"}
            rows={3}
            value={pairs}
            placeholder={"zh-Hans → en\nen → ja"}
            onChange={(e) => {
              setPairs(e.target.value);
              update({
                translationPairs: e.target.value
                  .split(/\n/)
                  .filter((v) => v.trim())
                  .map((v) => {
                    const [from, to = ""] = v.split(/\s*(?:→|->|>)\s*/);
                    return { from: from.trim(), to: to.trim() };
                  }),
              });
            }}
          />
        </label>
      )}
    </fieldset>
  );
}
