import React from "react";
import {
  ArrowRight,
  FilePenLine,
  FolderOpen,
  Globe2,
  Layers3,
  Sparkles,
} from "lucide-react";
import { Avatar } from "./avatars";
import { DEFAULT_AVATAR_COLOR } from "../shared/avatars.mjs";
import "./bot-welcome.css";

const starters = [
  {
    id: "writer-zh",
    title: "写作助手",
    detail: "查资料、写文章，打磨每一份稿件。",
    Icon: FilePenLine,
    color: "#8d55f5",
    style: "circle",
  },
  {
    id: "webmaster",
    title: "网站运营",
    detail: "管理内容与发布，跟进网站日常工作。",
    Icon: Globe2,
    color: "#16b4a6",
    style: "robot",
  },
  {
    id: "general",
    title: "日常助理",
    detail: "整理文件和信息，处理手边的事务。",
    Icon: Sparkles,
    color: DEFAULT_AVATAR_COLOR,
    style: "robot",
  },
];

export function BotWelcome({ hasBots, hasModels, onCreate, onModels }) {
  return (
    <section className="bot-welcome" aria-labelledby="bot-welcome-title">
      <div className="bot-welcome-content">
        <div className="bot-welcome-art" aria-hidden="true">
          <span className="welcome-companion welcome-companion-left">
            <Avatar
              bot={{ avatarStyle: "circle", color: "#8b5cf6" }}
              size="large"
            />
          </span>
          <span className="welcome-mascot">
            <img src="/robot-icon.png" alt="" />
          </span>
          <span className="welcome-companion welcome-companion-right">
            <Avatar
              bot={{ avatarStyle: "robot", color: "#169c8b" }}
              size="large"
            />
          </span>
        </div>
        <p className="bot-welcome-eyebrow">你的智能工作空间</p>
        <h1 id="bot-welcome-title">
          {hasBots ? "开始一份新的工作" : "从你的第一个 Bot 开始"}
        </h1>
        <p className="bot-welcome-description">
          给它一个名字，选择擅长的工作。
          <br />
          接下来，把想完成的事告诉它。
        </p>
        <button
          type="button"
          className="bot-welcome-create"
          onClick={() => onCreate()}
        >
          {hasBots ? "创建 Bot" : "创建第一个 Bot"}
          <ArrowRight size={17} aria-hidden="true" />
        </button>
        <div className="bot-welcome-starters">
          <div className="bot-welcome-starters-heading">
            <span>也可以从熟悉的工作开始</span>
            <span>已内置工作指令</span>
          </div>
          <div className="bot-welcome-roles">
            {starters.map(({ id, title, detail, Icon, color, style }) => (
              <button
                key={id}
                type="button"
                className="bot-welcome-role"
                onClick={() =>
                  onCreate({
                    presetId: id,
                    name: title,
                    color,
                    avatarStyle: style,
                  })
                }
              >
                <span className={`welcome-role-icon role-${id}`}>
                  <Icon size={21} strokeWidth={1.6} aria-hidden="true" />
                </span>
                <strong>
                  {title}
                  <ArrowRight size={15} aria-hidden="true" />
                </strong>
                <span>{detail}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="bot-welcome-footer">
          <p>
            <FolderOpen size={15} aria-hidden="true" />
            每个主 Bot 拥有独立工作区，创建后选择本地文件夹。
          </p>
          <button type="button" onClick={onModels}>
            <Layers3 size={14} aria-hidden="true" />
            {hasModels ? "管理共享模型" : "还没接入模型？前往共享模型库"}
            <ArrowRight size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
    </section>
  );
}
