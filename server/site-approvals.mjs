import { hash, TERMINAL } from "./runtime.mjs";
import { now } from "./store.mjs";

// Explicit user grants cover only page actions in one task and one origin.
// Uploads, terminal commands and HTTP writes keep their own authorization.
export class SiteApprovals {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
  }
  policy(task) {
    const bot = this.runtime.getBot(task.botId);
    return hash({
      botId: task.botId,
      permissions: bot?.permissions,
      domains: bot?.allowedDomains,
      group: this.runtime.group(task),
      reviewer: this.runtime.reviewerFor(task, bot),
      accessMode: this.runtime.accessMode(bot, task),
      operationPolicy: this.store.get("settings", "global")?.operationPolicy,
      workspace: task.workspace || this.runtime.workspace,
      revision: task.siteApprovalRevision || 0,
    });
  }
  eligible(task, args) {
    return (
      task &&
      !TERMINAL.includes(task.status) &&
      this.store.get("settings", "global")?.operationPolicy !== "ask_all" &&
      Array.isArray(args?.actions) &&
      args.actions.length &&
      args.actions.every((a) =>
        ["click", "check", "uncheck", "fill", "press", "select"].includes(
          a.kind,
        ),
      )
    );
  }
  offer(approval) {
    const task = this.store.get("tasks", approval.taskId);
    if (
      approval.name !== "browser_action" ||
      approval.type !== "action" ||
      !this.eligible(task, approval.args)
    )
      return null;
    try {
      return { origin: new URL(approval.context.targetUrl).origin };
    } catch {
      return null;
    }
  }
  activate(approval, ctx) {
    if (approval.scope !== "task_site") return;
    const task = this.store.get("tasks", ctx.task.id),
      offer = this.offer(approval);
    if (!offer || approval.scopePolicy !== this.policy(task))
      throw Object.assign(
        new Error("网站授权范围或权限配置已变化，请重新授权。"),
        { noEffect: true },
      );
    const grants = (task.siteApprovals || []).filter(
      (g) => g.origin !== offer.origin,
    );
    this.store.patch("tasks", task.id, {
      siteApprovals: [
        ...grants,
        {
          origin: offer.origin,
          botId: task.botId,
          policy: approval.scopePolicy,
          approvalId: approval.id,
          createdAt: now(),
        },
      ].slice(-20),
    });
  }
  allows(args, ctx, url) {
    const task = this.store.get("tasks", ctx.task.id);
    if (!this.eligible(task, args)) return false;
    return (task.siteApprovals || []).some(
      (g) =>
        g.botId === ctx.bot.id &&
        g.origin === new URL(url).origin &&
        g.policy === this.policy(task),
    );
  }
  start(task, { origin, generatedUploads = false }) {
    const bot = this.runtime.getBot(task.botId);
    const normalized = new URL(origin);
    if (
      normalized.origin !== origin ||
      !["http:", "https:"].includes(normalized.protocol) ||
      task.parentId ||
      task.steps ||
      task.status !== "queued" ||
      this.runtime.knowledge.context(task).siteOrigin !== origin ||
      this.store.get("settings", "global")?.operationPolicy === "ask_all" ||
      bot.permissions.browser === "deny" ||
      this.runtime.accessMode(bot, task) === "read_only"
    )
      throw new Error(
        "启动授权仅用于新任务的明确网站；全部询问、只读或禁用浏览器时不可使用。",
      );
    const grant = {
      origin,
      botId: bot.id,
      policy: this.policy(task),
      generatedUploads: Boolean(generatedUploads),
      source: "user_task_start",
      createdAt: now(),
    };
    this.store.patch("tasks", task.id, { siteApprovals: [grant] });
    this.runtime.record("task_site_authorized", task.id, {
      origin,
      generatedUploads: grant.generatedUploads,
      name: "用户授权本任务操作指定网站",
      note: "只限当前主任务；上传只涵盖本任务生成的图片，不包含任意本地文件。",
    });
    return this.store.get("tasks", task.id);
  }
  allowsGeneratedUpload(ctx, origin, sha256) {
    const task = this.store.get("tasks", ctx.task.id);
    if (
      !task ||
      TERMINAL.includes(task.status) ||
      this.store.get("settings", "global")?.operationPolicy === "ask_all"
    )
      return false;
    if (
      !(task.siteApprovals || []).some(
        (g) =>
          g.botId === ctx.bot.id &&
          g.origin === origin &&
          g.generatedUploads &&
          g.policy === this.policy(task),
      )
    )
      return false;
    return this.store.all("artifacts").some((a) => {
      const owner = this.store.get("tasks", a.taskId),
        job = this.store.get("mediaJobs", a.mediaJobId || "");
      return (
        a.sha256 === sha256 &&
        a.mediaKind === "image" &&
        job?.status === "completed" &&
        job.artifactIds.includes(a.id) &&
        owner?.rootId === task.rootId
      );
    });
  }
}
