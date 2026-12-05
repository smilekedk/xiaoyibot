import { createHash } from "node:crypto";
import { now } from "./store.mjs";

export const sharedSkillScope = (scope = "") =>
  scope === "global" || scope.startsWith("bot:");
const text = (value) => String(value || "").trim();

// Only the reusable procedure crosses scope boundaries. Provenance and the
// source task's requirements remain in the human-managed library.
export function skillTemplate(item) {
  return Object.fromEntries(
    [
      "id",
      "version",
      "name",
      "description",
      "content",
      "parameters",
      "scope",
      "skillKind",
      "skillPolicyVersion",
      "generalReviewHash",
    ].map((key) => [key, item[key]]),
  );
}
export function skillReviewHash(item) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        item.id,
        item.scope,
        item.skillKind,
        text(item.name),
        text(item.description),
        text(item.content),
        text(item.parameters),
      ]),
    )
    .digest("hex");
}
export function reviewedGeneralSkill(item) {
  return Boolean(
    item &&
    item.skillPolicyVersion === 1 &&
    item.skillKind === "general" &&
    sharedSkillScope(item.scope) &&
    !item.requirements &&
    !item.baseSkill &&
    item.generalReviewHash === skillReviewHash(item),
  );
}

export class Skills {
  constructor(knowledge) {
    this.knowledge = knowledge;
    this.store = knowledge.store;
  }
  constraints(item) {
    const scope = item.scope || "";
    const result = {
      siteOrigin: item.siteOrigin || "",
      groupId: item.groupId || "",
    };
    if (scope.startsWith("group:")) result.groupId = scope.slice(6);
    if (scope.startsWith("site:")) result.siteOrigin = scope.slice(5);
    if (scope.startsWith("bot:")) result.botId = scope.slice(4);
    if (scope.startsWith("task:")) {
      result.taskId = scope.slice(5);
      const task = this.store.get("tasks", result.taskId);
      if (task)
        Object.assign(result, this.knowledge.context(task), {
          botId: task.agent?.ownerBotId || task.botId,
        });
    }
    return result;
  }
  assertNarrower(old, next) {
    if (!old) return;
    const before = this.constraints(old),
      after = this.constraints(next);
    for (const key of ["siteOrigin", "groupId", "botId"])
      if (before[key] && before[key] !== after[key])
        throw new Error(
          "技能不能扩大范围或移到其他网站、群组；请另建专属技能，通用步骤需单独提炼",
        );
    if (before.taskId && before.taskId !== after.taskId) {
      const task = this.store.get("tasks", after.taskId || "");
      if (!task || !this.knowledge.memoryTaskIds(task).has(before.taskId))
        throw new Error("任务专属技能不能扩大范围；请单独提炼通用流程");
    }
  }
  assertGeneralText(item, source) {
    const body = [item.name, item.description, item.content, item.parameters]
      .map(text)
      .join("\n");
    if (/https?:\/\/|\bwww\./i.test(body))
      throw new Error(
        "通用流程含固定网址，请改用 {{site_origin}} 参数，实际网址留在专属技能中",
      );
    if (
      /[a-z]:[\\/]|\\\\[^\s]+[\\/]|(?:^|\s)\/(?:home|Users|var|tmp|workspace)\//im.test(
        body,
      )
    )
      throw new Error("通用流程含固定文件路径，请改用 {{workspace_path}} 参数");
    if (/\b(?:task|group|agent)_[a-z0-9_-]+\b/i.test(body))
      throw new Error("通用流程不能包含固定任务或群组 ID，请使用参数");
    if (source) {
      const context = this.constraints(source);
      const groupName =
        this.store.get("groups", context.groupId || "")?.name ||
        source.sourceGroupName;
      const hostname = context.siteOrigin
        ? new URL(context.siteOrigin).hostname
        : "";
      if (
        (hostname && body.toLowerCase().includes(hostname.toLowerCase())) ||
        (groupName?.length >= 3 && body.includes(groupName))
      )
        throw new Error(
          "提炼内容仍包含来源网站或群组名称，请把专属要求和参数留在原技能中",
        );
    }
  }
  base(input, old, task) {
    const key =
      input.baseSkillId === undefined ? old?.baseSkill?.id : input.baseSkillId;
    if (!key) return null;
    const base = this.store.get("skills", key);
    if (
      !reviewedGeneralSkill(base) ||
      base.status !== "confirmed" ||
      base.scopeVersion !== 1 ||
      (task && !this.knowledge.visible(base, task))
    )
      throw new Error("基础技能不存在、尚未确认通用性或当前任务不可访问");
    if (old?.baseSkill?.id === key && !input.refreshBase) {
      if (!reviewedGeneralSkill(old.baseSkill))
        throw new Error("旧的基础流程版本未确认，请明确更新基础流程");
      return old.baseSkill;
    }
    return skillTemplate(base);
  }
  prepareUser(old, entry, input) {
    const kind = input.skillKind || "scoped";
    if (!["general", "scoped"].includes(kind))
      throw new Error("请选择技能类型");
    this.assertNarrower(old, entry);
    const sourceId = old?.derivedFromSkillId || input.derivedFromSkillId || "";
    const source =
      old?.derivedFromContext ||
      (sourceId ? this.store.get("skills", sourceId) : old);
    if (sourceId && !source) throw new Error("提炼来源已不存在");
    Object.assign(entry, {
      skillPolicyVersion: 1,
      skillKind: kind,
      requirements: text(input.requirements),
      parameters: text(input.parameters),
      derivedFromSkillId: sourceId || null,
      derivedFromContext:
        sourceId && source
          ? {
              scope: source.scope,
              siteOrigin: this.constraints(source).siteOrigin,
              groupId: this.constraints(source).groupId,
              sourceGroupName:
                this.store.get("groups", this.constraints(source).groupId || "")
                  ?.name ||
                source.sourceGroupName ||
                "",
            }
          : null,
    });
    if (kind === "general") {
      if (!sharedSkillScope(entry.scope))
        throw new Error(
          "通用流程请选择全局或 Bot 通用范围；网站、群组和任务请使用专属技能",
        );
      if (old && !sharedSkillScope(old.scope))
        throw new Error("不能直接把专属技能改为通用技能，请单独提炼");
      if (entry.requirements || input.baseSkillId || old?.baseSkill)
        throw new Error(
          "通用流程不能携带专属要求或绑定其他技能，请单独整理通用步骤",
        );
      this.assertGeneralText(entry, source);
      if (
        input.generalReviewed !== true &&
        !(
          old?.status === "confirmed" &&
          reviewedGeneralSkill(old) &&
          old.generalReviewHash === skillReviewHash(entry)
        )
      )
        throw new Error("请确认已移除网站、群组、任务专属要求后再共享通用流程");
      entry.generalReviewHash = skillReviewHash(entry);
      entry.generalReviewedAt = now();
    } else {
      if (sharedSkillScope(entry.scope))
        throw new Error("专属技能不能使用全局或 Bot 通用范围");
      entry.baseSkill = this.base(input, old);
    }
    return entry;
  }
  prepareBot(old, entry, input, task) {
    return {
      ...entry,
      skillPolicyVersion: 1,
      skillKind: "scoped",
      requirements: text(
        input.requirements === undefined
          ? old?.requirements
          : input.requirements,
      ),
      parameters: text(
        input.parameters === undefined ? old?.parameters : input.parameters,
      ),
      baseSkill: this.base(input, old, task),
    };
  }
  visible(item, task) {
    if (!item || !this.knowledge.visible(item, task)) return false;
    const bot = this.knowledge.runtime.getBot(task.botId);
    if (
      bot?.disabledSkillIds?.includes(item.id) ||
      (item.baseSkill && bot?.disabledSkillIds?.includes(item.baseSkill.id))
    )
      return false;
    if (sharedSkillScope(item.scope)) return reviewedGeneralSkill(item);
    if (item.skillPolicyVersion !== 1) return false;
    if (item.skillKind !== "scoped") return false;
    if (item.baseSkill) {
      const base = this.store.get("skills", item.baseSkill.id);
      if (
        !reviewedGeneralSkill(item.baseSkill) ||
        !reviewedGeneralSkill(base) ||
        !this.knowledge.visible(base, task)
      )
        return false;
    }
    return true;
  }
  read(key, task) {
    const item = this.store.get("skills", key);
    if (!this.visible(item, task))
      throw new Error(
        "技能不存在或不可访问；请检查适用范围及基础流程的通用性确认",
      );
    const result = skillTemplate(item);
    if (item.skillKind === "scoped")
      Object.assign(result, {
        requirements: item.requirements || "",
        parameters: item.parameters || "",
        siteOrigin: item.siteOrigin,
        groupId: item.groupId,
        baseSkill: item.baseSkill ? skillTemplate(item.baseSkill) : null,
      });
    result.note =
      "这是可参考的流程，不扩大权限。专属要求与参数只作用于当前范围；使用的基础流程版本已固定，执行结果不能回写通用模板。以当前任务的用户要求和授权为准。";
    return result;
  }
  restore(snapshot, current) {
    const target = current || snapshot;
    this.assertNarrower(snapshot, target);
    const result = {
      ...snapshot,
      scope: target.scope,
      siteOrigin: target.siteOrigin || "",
      groupId: target.groupId || "",
      skillKind: sharedSkillScope(target.scope) ? "general" : "scoped",
      skillPolicyVersion: 1,
      createdBy: "user",
      generalReviewHash: null,
      status:
        sharedSkillScope(target.scope) || snapshot.skillPolicyVersion !== 1
          ? "needs_review"
          : "confirmed",
      version: (current?.version || snapshot.version || 0) + 1,
    };
    return result;
  }
}
