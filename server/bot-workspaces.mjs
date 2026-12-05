import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { realpathSync, statSync } from "node:fs";
import { id, now } from "./store.mjs";
import {
  prepareWorkspace,
  sameDirectory,
  assertWorkspaceScope,
  canonicalWorkspacePath,
  workspacePathsOverlap,
} from "./workspace.mjs";

const ended = (task) =>
  ["completed", "failed", "cancelled"].includes(task.status);

export class BotWorkspaces {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
    this.local = new AsyncLocalStorage();
    this.changing = new Set();
  }
  forBot(botId) {
    const bot =
      this.store.get("bots", botId) || this.store.get("agents", botId);
    const owner = bot?.ownerBotId
      ? this.store.get("bots", bot.ownerBotId)
      : bot;
    return owner?.botWorkspaceId
      ? this.store.get("botWorkspaces", owner.botWorkspaceId)
      : null;
  }
  forConversation(conversationId) {
    return this.forBot(
      conversationId?.startsWith("group:")
        ? this.store.get("groups", conversationId.slice(6))?.leaderId
        : String(conversationId || "").slice(4),
    );
  }
  prepare(input, value, existing) {
    if (existing?.botWorkspaceId) {
      if (
        (input.botWorkspaceId &&
          input.botWorkspaceId !== existing.botWorkspaceId) ||
        (input.botKind && input.botKind !== existing.botKind)
      )
        throw new Error(
          "已有 Bot 的工作区归属不能直接更换，请复制到目标工作区。",
        );
      value.botWorkspaceId = existing.botWorkspaceId;
      value.botKind = existing.botKind;
      if (value.botKind === "member") value.teamManagement = "disabled";
      return null;
    }
    if (!input.botKind) return null; // Existing internal/legacy records remain unassigned.
    if (!["main", "member"].includes(input.botKind))
      throw new Error("请选择主 Bot 或工作区成员。");
    value.botKind = input.botKind;
    if (input.botKind === "member") {
      if (existing)
        throw new Error(
          "旧 Bot 请通过复制加入工作区，保留原有记忆和任务归属。",
        );
      const space = this.store.get("botWorkspaces", input.botWorkspaceId);
      if (!space || !this.store.get("bots", space.ownerBotId))
        throw new Error("请选择有效的 Bot 工作区。");
      value.botWorkspaceId = space.id;
      value.teamManagement = "disabled";
      return null;
    }
    const space = {
      id: id("botspace_"),
      ownerBotId: value.id,
      name: `${value.name}的工作区`,
      directory: "",
      configured: false,
      createdAt: now(),
    };
    value.botWorkspaceId = space.id;
    value.teamManagement = "enabled";
    return space;
  }
  migrate(hadBots) {
    if (this.store.get("settings", "global")?.botWorkspacesVersion) return;
    let legacyDirectory = this.runtime._workspace;
    try {
      legacyDirectory = realpathSync(legacyDirectory);
    } catch {}
    this.store.transaction(() => {
      // Freeze old paths before introducing per-owner roots; never move files.
      for (const task of this.store.all("tasks"))
        if (!task.workspace)
          this.store.patch("tasks", task.id, {
            workspace: legacyDirectory,
            botWorkspaceId: null,
          });
      for (const item of this.store.all("artifacts"))
        if (!item.workspace)
          this.store.patch("artifacts", item.id, {
            workspace:
              this.store.get("tasks", item.taskId)?.workspace ||
              legacyDirectory,
          });
      if (hadBots) {
        const bots = this.store.all("bots"),
          byId = new Map(bots.map((b) => [b.id, b]));
        const rootFor = (bot) => {
          const seen = new Set();
          while (bot?.createdByBotId) {
            if (seen.has(bot.id)) return null;
            seen.add(bot.id);
            bot = byId.get(bot.createdByBotId);
          }
          return bot;
        };
        const owners = new Map();
        for (const bot of bots) {
          const root = rootFor(bot);
          if (root && (bot.createdByBotId || root.teamManagement === "enabled"))
            owners.set(root.id, root);
        }
        for (const owner of owners.values()) {
          if (owner.botWorkspaceId) continue;
          const space = this.store.put("botWorkspaces", {
            id: id("botspace_"),
            ownerBotId: owner.id,
            name: `${owner.name}的工作区`,
            directory: "",
            configured: false,
            migrated: true,
            createdAt: now(),
          });
          this.store.patch("bots", owner.id, {
            botWorkspaceId: space.id,
            botKind: "main",
          });
          for (const member of bots)
            if (
              member.id !== owner.id &&
              rootFor(member)?.id === owner.id &&
              member.createdByBotId
            )
              this.store.patch("bots", member.id, {
                botWorkspaceId: space.id,
                botKind: "member",
                teamManagement: "disabled",
              });
        }
      }
      this.store.patch("settings", "global", { botWorkspacesVersion: 1 });
    });
  }
  directoryError(space) {
    if (!space?.configured || !space.directory)
      return "请先为这个 Bot 工作区设置本地工作目录。";
    try {
      if (
        !statSync(space.directory).isDirectory() ||
        !sameDirectory(realpathSync(space.directory), space.directory)
      )
        throw Error();
      assertWorkspaceScope(
        realpathSync(space.directory),
        realpathSync(this.store.directory),
      );
      return "";
    } catch {
      return "这个工作区的目录暂时不可用或实际位置已改变，请重新确认目录。";
    }
  }
  list() {
    return this.store.all("botWorkspaces").map((space) => ({
      ...space,
      error: this.directoryError(space),
      suggestedDirectory: path.join(
        path.dirname(this.runtime._workspace),
        `${path.basename(this.runtime._workspace)}-Bot工作区`,
        `${String(this.store.get("bots", space.ownerBotId)?.name || "主Bot")
          .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
          .slice(0, 40)}-${space.ownerBotId.slice(-8)}`,
      ),
    }));
  }
  assertSame(senderId, receiverId) {
    const a = this.forBot(senderId)?.id || null,
      b = this.forBot(receiverId)?.id || null;
    if (a !== b)
      throw new Error(
        "不能跨 Bot 工作区派活、审核或使用成员；请先复制这个 Bot 到自己的工作区。",
      );
  }
  assertTaskReceiver(task, receiverId) {
    this.assertSame(task.botId, receiverId);
    if ((task.botWorkspaceId || null) !== (this.forBot(receiverId)?.id || null))
      throw new Error(
        "历史任务的工作区与成员当前归属不同，请在设置目录后发起新任务。",
      );
  }
  binding(botId, parent) {
    const space = this.forBot(botId);
    if (parent) {
      this.assertTaskReceiver(parent, botId);
      return {
        botWorkspaceId: parent.botWorkspaceId || null,
        workspace: parent.workspace || this.runtime._workspace,
      };
    }
    if (!space) {
      if (!this.runtime._workspaceReady || this.runtime._workspaceChanging)
        throw new Error("请先设置可用的 Bot 工作区域");
      // Freeze the real directory when the task is created. An old default
      // folder may be a junction; its later retargeting must not redirect work.
      const directory = realpathSync(this.runtime._workspace);
      assertWorkspaceScope(directory, realpathSync(this.store.directory));
      return { botWorkspaceId: null, workspace: directory };
    }
    const error = this.directoryError(space);
    if (error) throw new Error(error);
    if (this.changing.has(space.id))
      throw new Error("正在设置这个工作区的目录，请稍后重试。");
    return { botWorkspaceId: space.id, workspace: space.directory };
  }
  taskScope(task) {
    const directory = task.workspace || this.runtime._workspace;
    const space =
      task.botWorkspaceId &&
      this.store.get("botWorkspaces", task.botWorkspaceId);
    if (
      task.botWorkspaceId &&
      (!space ||
        this.directoryError(space) ||
        !sameDirectory(space.directory, directory) ||
        this.changing.has(space.id))
    )
      throw new Error("任务绑定的工作区目录不可用，请先在工作区设置中确认。");
    if (
      !statSync(directory).isDirectory() ||
      !sameDirectory(realpathSync(directory), directory)
    )
      throw new Error("任务的本地工作目录已改变，请先确认实际位置。");
    assertWorkspaceScope(
      realpathSync(directory),
      realpathSync(this.store.directory),
    );
    return {
      taskId: task.id,
      botWorkspaceId: task.botWorkspaceId || null,
      directory,
    };
  }
  runTask(task, fn) {
    return this.local.run(this.taskScope(task), fn);
  }
  canRun(task) {
    try {
      this.taskScope(task);
      return true;
    } catch {
      return false;
    }
  }
  runConversation(key, fn) {
    const space = this.forConversation(key);
    const binding = space ? this.binding(space.ownerBotId) : this.binding(null);
    return this.local.run(
      {
        conversationId: key,
        directory: binding.workspace,
        botWorkspaceId: binding.botWorkspaceId,
      },
      fn,
    );
  }
  conversationDirectory(key) {
    const space = this.forConversation(key);
    return space?.directory || (space ? "" : this.runtime._workspace);
  }
  async setDirectory(spaceId, value) {
    if (
      this.runtime.maintenanceBusy ||
      this.changing.size ||
      this.runtime._workspaceChanging
    )
      throw new Error("正在更新工作目录或清理，请稍后重试。");
    let space = this.store.get("botWorkspaces", spaceId);
    if (!space) throw new Error("Bot 工作区不存在。");
    this.changing.add(spaceId);
    try {
      const idle = () => {
        if (
          this.store
            .all("tasks")
            .some((t) => t.botWorkspaceId === spaceId && !ended(t)) ||
          [...this.runtime.uploads.busy].some(
            (key) => this.forConversation(key)?.id === spaceId,
          ) ||
          this.runtime.media
            .busyJobs()
            .some(
              (job) =>
                this.store.get("tasks", job.taskId)?.botWorkspaceId === spaceId,
            )
        )
          throw new Error(
            "这个工作区还有未完成任务或文件处理，请先完成或取消后再更改目录。",
          );
      };
      idle();
      const check = (directory) => {
        const roots = this.store
          .all("botWorkspaces")
          .filter((s) => s.id !== spaceId && s.configured)
          .map((s) => s.directory);
        roots.push(this.runtime._workspace); // Preserve the old unassigned Bot boundary.
        for (const root of roots) {
          if (workspacePathsOverlap(directory, canonicalWorkspacePath(root)))
            throw new Error(
              "目录与其他 Bot 工作区或原有默认目录相同或互为父子目录，请选择独立文件夹。",
            );
        }
      };
      if (typeof value === "string" && path.isAbsolute(value.trim()))
        check(canonicalWorkspacePath(value.trim()));
      const directory = await prepareWorkspace(value, this.store.directory);
      idle();
      check(directory);
      space = this.store.patch("botWorkspaces", spaceId, {
        directory,
        configured: true,
      });
      this.runtime.changed();
      return space;
    } finally {
      this.changing.delete(spaceId);
    }
  }
  clone(sourceId, spaceId, name, cloneId) {
    const source = this.store.get("bots", sourceId),
      space = this.store.get("botWorkspaces", spaceId);
    const owner = space && this.store.get("bots", space.ownerBotId);
    if (!source || !owner) throw new Error("请选择有效的源 Bot 和目标工作区。");
    if (cloneId && this.store.get("bots", cloneId)) {
      const existing = this.store.get("bots", cloneId);
      if (
        existing.botWorkspaceId !== spaceId ||
        existing.clonedFromBotId !== sourceId
      )
        throw new Error("复制请求归属不匹配。");
      return this.runtime.publicBot(existing);
    }
    const allowed = [
      "role",
      "instructions",
      "keywords",
      "workCapabilities",
      "color",
      "avatarStyle",
      "modelConnectionId",
      "model",
      "modelRouting",
      "reasoningEffort",
      "reasoningProtocol",
      "outputMode",
      "maxOutputTokens",
      "contextBudget",
      "contextMode",
      "vision",
    ];
    const config = Object.fromEntries(
      allowed.filter((k) => source[k] !== undefined).map((k) => [k, source[k]]),
    );
    config.instructions = this.runtime.vault.redact(config.instructions || "");
    const bot = this.runtime.saveBot({
      ...config,
      id: cloneId,
      name: name || `${source.name}副本`,
      botKind: "member",
      botWorkspaceId: spaceId,
      permissions: { ...owner.permissions },
      accessMode: owner.accessMode,
      allowedDomains: owner.allowedDomains,
      mcpServerIds: owner.mcpServerIds,
      disabledSkillIds: owner.disabledSkillIds,
      webProvider: "builtin",
      webKeySource: "separate",
    });
    this.store.patch("bots", bot.id, {
      clonedFromBotId: sourceId,
      createdByBotId: owner.id,
    });
    this.runtime.changed();
    return this.runtime.publicBot(this.store.get("bots", bot.id));
  }
}
