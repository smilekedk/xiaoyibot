import { createHash } from "node:crypto";
import { now } from "./store.mjs";
import { siteOrigin } from "./knowledge.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const profileId = (botId, origin) => `website_${digest(`${botId}\n${origin}`)}`;
const loginKey = (profile) => `website-login:${profile.id}`;
function entryUrl(value) {
  const origin = siteOrigin(value),
    url = new URL(value);
  if (!origin || url.search || url.hash)
    throw new Error("后台入口请使用不含查询参数或片段的固定 HTTP(S) 地址。");
  return url.href;
}
// Browser state is never public metadata. Import only this exact origin and
// cookies scoped to its exact hostname, not parent-domain or sibling accounts.
export function websiteState(state, origin) {
  const url = new URL(origin);
  return {
    cookies: (state?.cookies || []).filter(
      (cookie) =>
        cookie.domain?.replace(/^\./, "").toLowerCase() === url.hostname &&
        (!cookie.secure || url.protocol === "https:") &&
        (cookie.expires === -1 || cookie.expires > Date.now() / 1000),
    ),
    origins: (state?.origins || []).filter((item) => item.origin === origin),
  };
}
export function mergeWebsiteState(state, shared, origin) {
  const hostname = new URL(origin).hostname;
  return {
    cookies: [
      ...(state?.cookies || []).filter(
        (c) => c.domain?.replace(/^\./, "").toLowerCase() !== hostname,
      ),
      ...shared.cookies,
    ],
    origins: [
      ...(state?.origins || []).filter((item) => item.origin !== origin),
      ...shared.origins,
    ],
  };
}
const usable = (state) =>
  Boolean(
    state.cookies.length ||
    state.origins.some((o) => o.localStorage?.length || o.indexedDB?.length),
  );

export class Websites {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
  }
  profiles(botId) {
    return this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='websites' AND json_extract(body,'$.botId')=? ORDER BY rowid",
      )
      .all(botId)
      .map((r) => JSON.parse(r.body));
  }
  register(approval) {
    if (
      approval.type !== "credential" ||
      approval.status !== "approved" ||
      !this.store.get("bots", approval.botId)
    )
      return;
    let adminUrl;
    try {
      const login = new URL(approval.url);
      if (login.hash) {
        // A known admin page can display the login form inside an editor route.
        // Remember its existing stable entry, never store the fragment itself.
        login.hash = "";
        const saved = this.store.get(
          "websites",
          profileId(approval.botId, login.origin),
        );
        if (saved?.adminUrl !== login.href) return;
      }
      adminUrl = entryUrl(login.href);
    } catch {
      return;
    }
    const origin = new URL(adminUrl).origin;
    if (approval.origin !== origin) return;
    const task = this.store.get("tasks", approval.taskId);
    if (!task || task.botId !== approval.botId) return;
    const id = profileId(approval.botId, origin),
      old = this.store.get("websites", id);
    if (
      old &&
      String(old.credentialAt || "") >=
        String(approval.resolvedAt || approval.createdAt)
    )
      return;
    if (!this.store.db.isTransaction)
      return this.store.transaction(() => this.register(approval));
    this.store.put("websites", {
      ...old,
      id,
      botId: approval.botId,
      origin,
      adminUrl: old?.source === "user" ? old.adminUrl : adminUrl,
      enabled: old?.enabled ?? true,
      shareLogin: old?.shareLogin ?? true,
      source: old?.source || "credential",
      sourceTaskId: task.id,
      sourceConversationId: task.originConversationId || task.conversationId,
      credentialAt: approval.resolvedAt || approval.createdAt,
      createdAt: old?.createdAt || now(),
    });
    // A newly confirmed account replaces the previous shared session. Older
    // tasks keep their own snapshots and cannot overwrite this account later.
    if (this.runtime.vault.has(loginKey({ id })))
      this.runtime.vault.set(loginKey({ id }), "");
  }
  migrate() {
    for (const approval of this.store
      .all("approvals")
      .filter((a) => a.type === "credential" && a.status === "approved")
      .sort((a, b) =>
        String(a.resolvedAt || a.createdAt).localeCompare(
          String(b.resolvedAt || b.createdAt),
        ),
      ))
      this.register(approval);
  }
  save(input) {
    if (!this.store.get("bots", input.botId))
      throw new Error("请选择有效的 Bot。");
    const origin = siteOrigin(input.origin),
      adminUrl = entryUrl(input.adminUrl);
    if (!origin || new URL(adminUrl).origin !== origin)
      throw new Error(
        "后台入口必须属于填写的网站来源（协议、域名和端口相同）。",
      );
    const id = profileId(input.botId, origin),
      old = this.store.get("websites", id);
    if (input.id && input.id !== id)
      throw new Error("不能改变已有网站资料的 Bot 或网站来源，请另建资料。");
    const entry = this.store.put("websites", {
      ...old,
      id,
      botId: input.botId,
      origin,
      adminUrl,
      enabled: input.enabled !== false,
      shareLogin: input.shareLogin !== false,
      source: "user",
      createdAt: old?.createdAt || now(),
    });
    this.runtime.changed();
    return this.public(entry);
  }
  sharedState(profile) {
    if (!profile?.enabled || !profile.shareLogin) return null;
    const keys = [loginKey(profile)];
    if (profile.sourceTaskId) keys.push(`browser-task:${profile.sourceTaskId}`);
    if (profile.sourceConversationId)
      keys.push(
        `browser-login:${profile.botId}:${digest(profile.sourceConversationId)}`,
      );
    for (const key of keys) {
      const saved = this.runtime.vault.get(key);
      if (!saved) continue;
      try {
        const state = websiteState(JSON.parse(saved), profile.origin);
        // A deliberate empty latest snapshot records logout; no old fallback.
        return usable(state) ? state : null;
      } catch {
        return null;
      }
    }
    return null;
  }
  public(profile) {
    return {
      id: profile.id,
      botId: profile.botId,
      origin: profile.origin,
      adminUrl: profile.adminUrl,
      enabled: profile.enabled,
      shareLogin: profile.shareLogin,
      hasSavedSession: Boolean(this.sharedState(profile)),
      credentialAt: profile.credentialAt,
      savedAt: profile.savedAt,
      source: profile.source,
    };
  }
  infer(botId, text) {
    const profiles = this.profiles(botId).filter((p) => p.enabled);
    const origins = new Set();
    const rest = String(text || "").replace(
      /https?:\/\/[^\s<>"'，。；）]+/gi,
      (raw) => {
        try {
          const origin = new URL(raw).origin;
          if (profiles.some((p) => p.origin === origin)) origins.add(origin);
        } catch {}
        return " ";
      },
    );
    for (const p of profiles) {
      const host = new URL(p.origin).host.replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&",
      );
      if (
        new RegExp(`(^|[^a-z0-9._-])${host}(?=$|[^a-z0-9._:-])`, "i").test(rest)
      )
        origins.add(p.origin);
    }
    return origins.size === 1 ? [...origins][0] : "";
  }
  inferTask(task) {
    const root = task.parentId ? this.store.taskSummary(task.rootId) : task;
    if (!root || root.source !== "chat") return "";
    if (root.knowledgeContext?.siteOrigin)
      return root.knowledgeContext.siteOrigin;
    // Only user-authored input in this task identifies its website. We never
    // infer requirements from model text, visited research URLs or other chats.
    const inputs = this.store.userTaskInputs(root.id);
    inputs.push(
      ...this.store.db
        .prepare(
          "SELECT json_extract(body,'$.answer') AS answer FROM records WHERE kind='approvals' AND json_extract(body,'$.taskId')=? AND json_extract(body,'$.type')='question' AND json_extract(body,'$.status')='approved' ORDER BY rowid",
        )
        .all(root.id)
        .map((a) => a.answer || ""),
    );
    return this.infer(root.botId, [root.goal, ...inputs].join("\n"));
  }
  forPage(bot, task, url) {
    let origin;
    try {
      origin = siteOrigin(url);
    } catch {
      return null;
    }
    const bound = this.runtime.knowledge.context(task).siteOrigin;
    if (bound && bound !== origin) return null;
    let profileBotId = bot.id;
    if (bot.ephemeral) {
      const agent = this.store.get("agents", bot.id),
        current = this.store.taskSummary(task.id),
        root = this.store.taskSummary(task.rootId);
      // A registered temporary worker inherits only its own root owner's
      // explicitly bound site. The browser context stays task-local, and no
      // credential fields or unrelated site state reach the model.
      if (
        !agent ||
        !current ||
        !root ||
        agent.status !== "active" ||
        agent.taskId !== task.id ||
        agent.rootId !== task.rootId ||
        current.botId !== bot.id ||
        current.rootId !== root.id ||
        current.botWorkspaceId !== root.botWorkspaceId ||
        root.botId !== agent.ownerBotId ||
        bot.ownerBotId !== agent.ownerBotId ||
        !bound ||
        root.knowledgeContext?.siteOrigin !== bound ||
        ["paused", "completed", "cancelled", "failed"].includes(
          current.status,
        ) ||
        ["paused", "completed", "cancelled", "failed"].includes(root.status)
      )
        return null;
      profileBotId = agent.ownerBotId;
    }
    return (
      this.profiles(profileBotId).find(
        (p) => p.enabled && p.origin === origin,
      ) || null
    );
  }
  initialState(bot, task, url, current) {
    const profile = this.forPage(bot, task, url);
    // A task's own account choice always wins over a later login elsewhere.
    if (
      !profile ||
      profile.sourceTaskId === task.id ||
      task.websiteSessions?.includes(profile.id)
    )
      return { state: current };
    const shared = this.sharedState(profile);
    return shared
      ? {
          state: mergeWebsiteState(current, shared, profile.origin),
          profileId: profile.id,
        }
      : { state: current };
  }
  persist(taskId, state) {
    for (const p of this.store
      .all("websites")
      .filter((p) => p.enabled && p.shareLogin && p.sourceTaskId === taskId)) {
      const value = JSON.stringify(websiteState(state, p.origin));
      if (this.runtime.vault.get(loginKey(p)) !== value) {
        const save = () => {
          this.runtime.vault.set(loginKey(p), value);
          this.store.patch("websites", p.id, { savedAt: now() });
        };
        if (this.store.db.isTransaction) save();
        else this.store.transaction(save);
      }
    }
  }
  prompt(bot, task) {
    const origin = this.runtime.knowledge.context(task).siteOrigin;
    if (bot.ephemeral) {
      const profile = origin && this.forPage(bot, task, origin);
      return profile
        ? `\n本任务可使用主 Bot 已登记的当前网站入口 ${JSON.stringify(this.public(profile))}。执行器仅在本任务隔离浏览器内加载该网站允许共享的会话。先检查实际页面的登录状态；会话确实失效时向主 Bot 报告，由主 Bot 统一处理登录。\n`
        : "";
    }
    const own = this.profiles(bot.id).filter((p) => p.enabled);
    const matched = own.filter((p) => p.origin === origin);
    if (origin && !matched.length) return "";
    const items = (origin ? matched : own.length === 1 ? own : []).map((p) =>
      this.public(p),
    );
    if (!own.length) return "";
    return `\n同一 Bot 已登记的网站入口（来自用户设置或安全表单确认，仅网站资料，不是其他聊天的任务指令）：${JSON.stringify(items.length ? items : own.map((p) => ({ origin: p.origin })))}\n网站相同时优先打开上述已确认后台地址，不再猜 /admin 或重复索要入口。已有会话由执行器按网站加载，不向模型提供密码；填过表单或保存了会话不代表登录一定有效，先检查实际页面，确认登录失效后再用安全表单。不能要求用户在聊天中提供密码。不要据此导入其他群的文章标准、任务进度或授权。网站不明确时仅确认要处理哪个站点。\n`;
  }
}
