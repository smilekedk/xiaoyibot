import React, { useId, useRef, useState } from "react";
import { Check, ChevronUp } from "lucide-react";
import { GroupAvatar } from "./group-icons";
import {
  AVATAR_STYLES,
  AVATAR_COLORS,
  DEFAULT_AVATAR_COLOR,
  avatarPreset,
} from "../shared/avatars.mjs";

export function Avatar({ bot, size = "", group = false, working = false }) {
  if (group)
    return (
      <GroupAvatar
        group={typeof group === "object" ? group : undefined}
        size={size}
      />
    );
  const preset = avatarPreset(bot?.avatarStyle);
  const color = bot?.color || DEFAULT_AVATAR_COLOR;
  return (
    <span
      className={`avatar ${size} ${working ? "avatar-working" : ""}`}
      style={group ? undefined : { "--avatar-color": color }}
      data-avatar-style={group ? undefined : preset.id}
      data-avatar-color={group ? undefined : color}
      aria-hidden="true"
    >
      {
        <svg viewBox="0 0 64 64" className="bot-avatar-art" focusable="false">
          <g
            transform={`translate(32 32) scale(.88) rotate(${preset.tilt || 0}) translate(-32 -32)`}
          >
            <path d={preset.path} fill="currentColor" />
            <g fill="#fff" className="bot-avatar-eyes">
              <rect
                x="22"
                y={preset.eyesY || 24}
                width="6"
                height="14"
                rx="3"
              />
              <rect
                x="37"
                y={preset.eyesY || 24}
                width="6"
                height="14"
                rx="3"
              />
            </g>
            {preset.smile && (
              <path
                d="M26 46Q32 50 38 46"
                stroke="#fff"
                strokeWidth="2.5"
                fill="none"
                strokeLinecap="round"
              />
            )}
          </g>
        </svg>
      }
    </span>
  );
}

export function AvatarPicker({ value, onChange, initiallyExpanded = false }) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [originalColor] = useState(value.color || DEFAULT_AVATAR_COLOR);
  const panelId = useId();
  const toggleRef = useRef(null);
  const preset = avatarPreset(value.avatarStyle);
  const color = value.color || DEFAULT_AVATAR_COLOR;
  // Keep an older/custom color available when editing an existing Bot.
  const palette = AVATAR_COLORS.some(
    (entry) => entry.value === originalColor.toLowerCase(),
  )
    ? AVATAR_COLORS
    : [...AVATAR_COLORS, { value: originalColor, label: "原有颜色" }];
  const colorLabel = palette.find(
    (entry) => entry.value.toLowerCase() === color.toLowerCase(),
  )?.label;
  return (
    <div className={`bot-avatar-editor ${expanded ? "expanded" : ""}`}>
      <button
        ref={toggleRef}
        className="avatar-picker-toggle"
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        aria-label={expanded ? "收起头像选择" : "选择头像"}
        onClick={() => setExpanded(!expanded)}
      >
        <Avatar bot={value} size="large" />
        <span>
          <strong>Bot 头像</strong>
          <small>
            {preset.label} · {colorLabel}
          </small>
        </span>
        <span className="avatar-picker-action">
          {expanded ? "收起" : "选择头像"}
        </span>
      </button>
      {expanded && (
        <div id={panelId} className="avatar-picker-panel">
          <div
            className="avatar-preview"
            role="img"
            aria-label={`${colorLabel} · ${preset.label}头像预览`}
          >
            <Avatar bot={value} size="preview" />
          </div>
          <div className="avatar-shapes" role="group" aria-label="头像造型">
            {AVATAR_STYLES.map((shape) => (
              <button
                key={shape.id}
                type="button"
                aria-label={`${shape.label}头像`}
                title={shape.label}
                aria-pressed={preset.id === shape.id}
                className={`avatar-shape-option ${preset.id === shape.id ? "chosen" : ""}`}
                onClick={() => onChange({ avatarStyle: shape.id })}
              >
                <Avatar bot={{ avatarStyle: shape.id, color }} size="option" />
              </button>
            ))}
          </div>
          <div
            className="avatar-color-picker"
            role="group"
            aria-label="头像颜色"
          >
            {palette.map((entry) => (
              <button
                key={entry.value}
                type="button"
                style={{ background: entry.value }}
                aria-label={`${entry.label}头像颜色`}
                title={entry.label}
                aria-pressed={color.toLowerCase() === entry.value.toLowerCase()}
                className={
                  color.toLowerCase() === entry.value.toLowerCase()
                    ? "chosen"
                    : ""
                }
                onClick={() => onChange({ color: entry.value })}
              >
                {color.toLowerCase() === entry.value.toLowerCase() && (
                  <Check size={16} strokeWidth={2.5} />
                )}
              </button>
            ))}
          </div>
          <button
            className="avatar-picker-done"
            type="button"
            onClick={() => {
              setExpanded(false);
              toggleRef.current?.focus();
            }}
          >
            完成选择 <ChevronUp size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
