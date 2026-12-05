import React from "react";
import { Check } from "lucide-react";
import { GROUP_ICONS, groupIconPreset } from "../shared/group-icons.mjs";
import "./group-icons.css";

export function GroupAvatar({ group, size = "" }) {
  const icon = groupIconPreset(group?.iconId);
  return (
    <span
      className={`avatar group-art ${size}`}
      data-group-icon={icon.id}
      aria-hidden="true"
    >
      <img src={icon.src} alt="" draggable={false} />
    </span>
  );
}

export function GroupIconPicker({ value, onChange }) {
  const icon = groupIconPreset(value.iconId);
  return (
    <section className="group-icon-editor">
      <div className="group-icon-current">
        <GroupAvatar group={value} size="large" />
        <span>
          <strong>群组图标</strong>
          <small>{icon.label} · 使用独立的群组徽章</small>
        </span>
      </div>
      <div
        className="group-icon-options"
        role="group"
        aria-label="选择群组图标"
      >
        {GROUP_ICONS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            aria-label={`${entry.label}群组图标`}
            aria-pressed={icon.id === entry.id}
            className={icon.id === entry.id ? "chosen" : ""}
            onClick={() => onChange(entry.id)}
          >
            <GroupAvatar group={{ iconId: entry.id }} size="large" />
            <span>{entry.label}</span>
            {icon.id === entry.id && (
              <Check className="group-icon-check" size={14} />
            )}
          </button>
        ))}
      </div>
    </section>
  );
}
