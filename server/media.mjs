import path from "node:path";
import { promises as fs } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { id, now } from "./store.mjs";
import { imageMime, imageMetadata } from "./image-format.mjs";
import { MEDIA_PROVIDERS, MEDIA_ACTIVE } from "../shared/media.mjs";
import { imageRequestSize } from "../shared/image-size.mjs";
import { singleArticleCover } from "./work-instructions.mjs";
import { sameDirectory } from "./workspace.mjs";

const digest = (value) =>
  createHash("sha256")
    .update(Buffer.isBuffer(value) ? value : JSON.stringify(value))
    .digest("hex");
const active = (job) =>
  MEDIA_ACTIVE.includes(job.status) || job.status === "download_error";
const noEffect = (message) =>
  Object.assign(new Error(message), { noEffect: true });
const validateImageResponseFormat = (defaults = {}) => {
  if (
    Object.hasOwn(defaults, "response_format") &&
    !["url", "b64_json"].includes(defaults.response_format)
  )
    throw noEffect("图片返回格式仅支持 url 或 b64_json。");
};
const bounded = async (response, limit) => {
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error("服务响应超过大小限制。");
  }
  let size = 0;
  const chunks = [];
  try {
    for await (const chunk of response.body || []) {
      size += chunk.length;
      if (size > limit) throw new Error("服务响应超过大小限制。");
      chunks.push(chunk);
    }
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    throw error;
  }
  return Buffer.concat(chunks);
};

export class MediaService {
  constructor(runtime, { checkUrl, workspacePath }) {
    this.runtime = runtime;
    this.store = runtime.store;
    this.vault = runtime.vault;
    this.checkUrl = checkUrl;
    this.workspacePath = workspacePath;
    this.shutdown = new AbortController();
    this.inflight = new Map();
    for (const job of this.store.all("mediaJobs")) {
      if (job.status === "submitting")
        this.patch(job.id, {
          status: "unknown",
          error:
            "服务重启时提交尚未确认，请到服务商控制台核对；不会自动重新计费提交。",
        });
    }
  }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 10_000);
    this.timer.unref?.();
    this.tick();
  }
  patch(key, value) {
    const job = this.store.patch("mediaJobs", key, value);
    this.runtime.changed();
    return job;
  }
  connections(bot) {
    return this.store
      .all("mediaConnections")
      .filter(
        (item) =>
          !bot ||
          item.allBots ||
          item.botIds.includes(bot.ownerBotId || bot.id),
      )
      .map((item) => ({ ...item, hasKey: this.vault.has(`media:${item.id}`) }));
  }
  publicJob(job) {
    if (!job) return null;
    const {
      id,
      taskId,
      botId,
      connectionId,
      connectionName,
      kind,
      stage,
      prompt,
      status,
      progress,
      remoteId,
      artifactIds,
      error,
      createdAt,
      updatedAt,
    } = job;
    return {
      id,
      taskId,
      botId,
      connectionId,
      connectionName,
      kind,
      stage,
      prompt,
      status:
        active(job) && this.store.get("tasks", taskId)?.status === "paused"
          ? "paused"
          : status,
      progress,
      remoteId,
      artifactIds,
      error,
      createdAt,
      updatedAt,
      canCheck: Boolean(job.remoteId || job.outputs?.length),
      ...(status === "completed"
        ? {
            artifacts: (artifactIds || [])
              .map((id) => this.store.get("artifacts", id))
              .filter(Boolean)
              .map((artifact) => this.runtime.artifactInfo(artifact)),
          }
        : {}),
    };
  }
  jobs(taskIds = new Set()) {
    const all = this.store.all("mediaJobs");
    return all
      .filter(
        (job, index) =>
          index >= all.length - 100 ||
          active(job) ||
          job.status === "paused" ||
          taskIds.has(job.taskId),
      )
      .reverse()
      .map((job) => this.publicJob(job));
  }
  busyJobs() {
    return this.store
      .all("mediaJobs")
      .filter((job) => active(job) || job.status === "paused");
  }
  save(input) {
    const old = input.id ? this.store.get("mediaConnections", input.id) : null;
    if (input.id && !old) throw new Error("媒体连接不存在。");
    if (old && this.busyJobs().some((job) => job.connectionId === old.id))
      throw new Error("此连接还有生成任务，请完成或停止本地跟进后再修改。");
    const provider = MEDIA_PROVIDERS[input.provider];
    if (!provider) throw new Error("请选择支持的媒体接口类型。");
    const name = String(input.name || provider.name)
      .trim()
      .slice(0, 80);
    const model = String(input.model || "")
      .trim()
      .slice(0, 160);
    if (!model) throw new Error("请填写模型或接入点 ID。");
    const url = new URL(String(input.baseUrl || provider.baseUrl).trim());
    const suffix = this.endpoint(input.provider);
    if (url.pathname.replace(/\/$/, "").endsWith(suffix))
      url.pathname = url.pathname.replace(/\/$/, "").slice(0, -suffix.length);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error(
        "服务地址应为不含密钥、查询参数的 HTTP/HTTPS API 基础地址。",
      );
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !local)
      throw new Error("远程媒体 API 必须使用 HTTPS。");
    if (typeof input.apiKey !== "string" && input.apiKey !== undefined)
      throw new Error("API Key 格式无效。");
    if (input.apiKey && /[\r\n]/.test(input.apiKey))
      throw new Error("API Key 不能包含换行。");
    const defaults = input.defaults ?? provider.defaults;
    if (
      !defaults ||
      typeof defaults !== "object" ||
      Array.isArray(defaults) ||
      JSON.stringify(defaults).length > 4000
    )
      throw new Error("默认参数应为不超过 4 KB 的 JSON 对象。");
    const permitted =
      input.provider === "meshy-3d"
        ? [
            "target_formats",
            "target_polycount",
            "should_remesh",
            "topology",
            "geometry_resolution",
            "enable_pbr",
          ]
        : input.provider === "ark-video"
          ? [
              "duration",
              "ratio",
              "resolution",
              "watermark",
              "generate_audio",
              "seed",
            ]
          : [
              "size",
              "watermark",
              "quality",
              "response_format",
              "seed",
              "output_format",
            ];
    if (Object.keys(defaults).some((key) => !permitted.includes(key)))
      throw new Error(`默认参数仅支持：${permitted.join("、")}`);
    if (provider.kind === "image") validateImageResponseFormat(defaults);
    if (
      defaults.target_formats &&
      (!Array.isArray(defaults.target_formats) ||
        defaults.target_formats.some(
          (v) => !["glb", "obj", "fbx", "stl", "usdz", "3mf"].includes(v),
        ))
    )
      throw new Error("3D 输出格式无效。");
    const botIds = Array.isArray(input.botIds)
      ? [...new Set(input.botIds)]
      : [];
    if (botIds.some((key) => !this.store.get("bots", key)))
      throw new Error("选择的 Bot 不存在。");
    if (!input.allBots && !botIds.length)
      throw new Error("请选择至少一个可使用此连接的 Bot。");
    const key = old?.id || id("media_connection_");
    const changedService =
      old &&
      (new URL(old.baseUrl).origin !== url.origin ||
        old.provider !== input.provider);
    if (changedService && !input.apiKey?.trim() && !local)
      throw new Error(
        "更换服务商或 API 来源时，请填写对应服务的新 Key，原密钥不会自动转发。",
      );
    const connection = this.store.transaction(() => {
      if (input.apiKey?.trim() || changedService)
        this.vault.set(`media:${key}`, input.apiKey?.trim() || "");
      if (!this.vault.has(`media:${key}`) && !local)
        throw new Error("请填写此媒体服务的 API Key。");
      return this.store.put("mediaConnections", {
        id: key,
        name,
        provider: input.provider,
        kind: provider.kind,
        model,
        baseUrl: url.href.replace(/\/$/, ""),
        defaults,
        allBots: input.allBots === true,
        botIds,
        confirm: input.confirm === true,
        createdAt: old?.createdAt || now(),
      });
    });
    this.runtime.changed();
    return { ...connection, hasKey: this.vault.has(`media:${key}`) };
  }
  remove(key) {
    if (this.busyJobs().some((job) => job.connectionId === key))
      throw new Error("请先完成或停止此连接的生成任务。");
    this.store.transaction(() => {
      this.store.delete("mediaConnections", key);
      this.vault.set(`media:${key}`, "");
    });
    this.runtime.changed();
  }
  connection(key, bot) {
    if (!bot) throw noEffect("此 Bot 已不存在。");
    const connection = this.store.get("mediaConnections", key);
    if (
      !connection ||
      (!connection.allBots &&
        !connection.botIds.includes(bot.ownerBotId || bot.id))
    )
      throw noEffect("此 Bot 未绑定该媒体 API。");
    if (!bot.permissions.files || !bot.permissions.network)
      throw noEffect("媒体生成需要此 Bot 的网络和文件权限。");
    return connection;
  }
  async authorize(args, ctx, refining = false) {
    const source = refining ? this.store.get("mediaJobs", args.jobId) : null;
    if (
      refining &&
      (!source ||
        source.botId !== ctx.bot.id ||
        source.taskId !== ctx.task.id ||
        source.provider !== "meshy-3d" ||
        source.status !== "completed" ||
        source.stage !== "preview")
    )
      throw noEffect("请选择当前任务已完成的 Meshy 几何模型进行纹理细化。");
    const connection = this.connection(
      source?.connectionId || args.connectionId,
      ctx.bot,
    );
    if (source && source.baseUrl !== connection.baseUrl)
      throw noEffect("模型来源与当前 API 地址不一致，请恢复原连接后再细化。");
    await this.checkUrl(connection.baseUrl, ctx);
    return connection;
  }
  async request(connection, endpoint, ctx, body) {
    const url = await this.checkUrl(`${connection.baseUrl}${endpoint}`, ctx);
    const current = this.connection(
      connection.id,
      this.runtime.getBot(ctx.bot.id),
    );
    ctx.verifyMediaConnection?.(current);
    if (
      current.baseUrl !== connection.baseUrl ||
      current.provider !== connection.provider
    )
      throw noEffect("媒体 API 连接已更改，请重新发起任务。");
    if (
      ctx.mediaJobId &&
      this.store.get("mediaJobs", ctx.mediaJobId)?.status === "stopped"
    )
      throw noEffect("已停止此生成任务的本地跟进。");
    ctx.checkpoint?.(true);
    ctx.signal.throwIfAborted();
    if (body?.image || body?.content?.some((item) => item.type === "image_url"))
      this.runtime.assertImagesAllowed();
    const secret = this.vault.get(`media:${connection.id}`);
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.any([
        ctx.signal,
        this.shutdown.signal,
        // Image generation is synchronous at these providers. Keep one
        // request alive while writing/translation continue, rather than
        // abandoning it after three minutes and losing an eventual result.
        // Task cancellation, executor shutdown and acceptance deadlines
        // still abort the request through the other signals above.
        AbortSignal.timeout(
          body ? (connection.kind === "image" ? 360_000 : 180_000) : 30_000,
        ),
      ]),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw noEffect("媒体 API 返回重定向，已阻止转发密钥。请更正服务地址。");
    }
    const bytes = await bounded(response, 30_000_000);
    let data;
    try {
      data = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new Error("媒体服务未返回有效 JSON，请核对 API 地址。");
    }
    if (!response.ok) {
      const message = String(
        data.error?.message || data.message || data.detail || "请求失败",
      ).slice(0, 500);
      const error = new Error(
        `媒体服务 HTTP ${response.status}：${this.vault.redact(message)}`,
      );
      if (response.status < 500) error.noEffect = true;
      throw error;
    }
    return data;
  }
  endpoint(provider) {
    return provider === "ark-video"
      ? "/contents/generations/tasks"
      : provider === "meshy-3d"
        ? "/text-to-3d"
        : "/images/generations";
  }
  async create(args, ctx, refining = false) {
    const connection = await this.authorize(args, ctx, refining);
    ctx.verifyMediaConnection?.(connection);
    if (connection.kind === "image")
      validateImageResponseFormat(connection.defaults);
    const source = refining ? this.store.get("mediaJobs", args.jobId) : null;
    const prompt = String(args.prompt || (source ? source.prompt : "")).trim();
    if (!prompt || prompt.length > (connection.kind === "model3d" ? 800 : 6000))
      throw noEffect(
        "请提供长度合适的生成描述（3D 最多 800 字符，其余最多 6000 字符）。",
      );
    if (
      (args.referencePaths?.length || 0) >
      (connection.kind === "video" ? 1 : connection.kind === "model3d" ? 0 : 4)
    )
      throw noEffect("此接口的参考图片数量超出支持范围。");
    const requestHash = digest({
      task: ctx.task.id,
      connectionId: connection.id,
      source: source?.id,
      prompt,
      size: args.size,
      duration: args.duration,
      ratio: args.ratio,
      references: args.referencePaths || [],
    });
    const existing = this.store
      .all("mediaJobs")
      .find(
        (job) => job.callId === ctx.callId || job.requestHash === requestHash,
      );
    if (existing) return this.publicJob(existing);
    const images = [];
    for (const relative of args.referencePaths || []) {
      this.runtime.assertImagesAllowed();
      const file = await this.workspacePath(this.runtime.workspace, relative);
      if ((await fs.stat(file)).size > 5_000_000)
        throw noEffect("参考图片不能超过 5 MB。");
      const bytes = await fs.readFile(file);
      const approvedFile = ctx.approvalReferences?.find(
        (entry) => entry.input === relative,
      );
      if (
        approvedFile &&
        (approvedFile.path !== file || approvedFile.sha256 !== digest(bytes))
      )
        throw noEffect("授权后参考图片的实际路径或内容已变化，请重新核对。");
      this.runtime.validateDeliveryBytes(ctx.task, relative, file, bytes);
      const mime = imageMime(bytes);
      if (!mime) throw noEffect("参考图片需要是 PNG、JPEG 或 WebP。");
      images.push(`data:${mime};base64,${bytes.toString("base64")}`);
    }
    let body;
    if (connection.provider === "ark-video") {
      body = {
        ...connection.defaults,
        model: connection.model,
        content: [
          { type: "text", text: prompt },
          ...images.map((url) => ({
            type: "image_url",
            image_url: { url },
            role: "first_frame",
          })),
        ],
      };
      if (args.duration) body.duration = args.duration;
      if (args.ratio) body.ratio = args.ratio;
    } else if (connection.provider === "meshy-3d") {
      body = source
        ? {
            mode: "refine",
            preview_task_id: source.remoteId,
            texture_prompt: prompt,
            enable_pbr: connection.defaults.enable_pbr ?? true,
          }
        : {
            ...connection.defaults,
            model_type: "standard",
            mode: "preview",
            prompt,
            ai_model: connection.model,
          };
      if (!source) delete body.enable_pbr;
    } else {
      body = {
        ...connection.defaults,
        model: connection.model,
        prompt,
        ...(connection.provider === "ark-image"
          ? {
              stream: false,
              response_format:
                connection.defaults.response_format ?? "b64_json",
            }
          : {}),
      };
      try {
        const size = imageRequestSize(connection, args);
        if (size) body.size = size;
      } catch (error) {
        throw noEffect(error.message);
      }
      if (images.length) body.image = images.length === 1 ? images[0] : images;
    }
    ctx.checkpoint?.(true);
    ctx.signal.throwIfAborted();
    if (this.runtime.closed) throw noEffect("执行器正在退出。");
    if (images.length) this.runtime.assertImagesAllowed();
    // Recheck immediately before inserting the request: both direct callers
    // and image helpers share one paid cover intent, even with new prompts or
    // connections. No await between this check and insertion, so concurrent
    // tasks cannot both submit. Unknown is not a failed/no-effect response.
    const articleRoot = this.store.get("tasks", ctx.task.rootId);
    if (
      !refining &&
      connection.kind === "image" &&
      singleArticleCover(articleRoot)
    ) {
      const reserved = this.store.all("agents").find((agent) => {
        const child = this.store.taskSummary(agent.taskId);
        return (
          agent.taskType === "image_generation" &&
          agent.taskId !== ctx.task.id &&
          child?.rootId === articleRoot.id &&
          child.botWorkspaceId === ctx.task.botWorkspaceId &&
          child.knowledgeContext?.siteOrigin ===
            ctx.task.knowledgeContext?.siteOrigin &&
          ["queued", "running", "waiting_media"].includes(child.status)
        );
      });
      if (reserved)
        return {
          notCreated: true,
          existingTaskId: reserved.taskId,
          ownerTaskId: reserved.parentTaskId,
          status: this.store.taskSummary(reserved.taskId).status,
          note: "本篇配图已交给图片助手，未直接重复提交。继续正文或翻译，由原助手返回图片；不能因等待改走直接生成入口。",
        };
      const cover = this.store.all("mediaJobs").find((j) => {
        const owner = this.store.taskSummary(j.taskId);
        return (
          j.kind === "image" &&
          !["failed", "cancelled"].includes(j.status) &&
          owner?.rootId === articleRoot.id &&
          owner.botWorkspaceId === ctx.task.botWorkspaceId &&
          owner.knowledgeContext?.siteOrigin ===
            ctx.task.knowledgeContext?.siteOrigin &&
          sameDirectory(
            j.workspace || this.runtime.workspace,
            this.runtime.workspace,
          )
        );
      });
      if (cover)
        return {
          notCreated: true,
          existingJobId: cover.id,
          ownerTaskId: cover.taskId,
          status: cover.status,
          canCheck: this.publicJob(cover).canCheck,
          note: "本篇已有配图请求，未再次提交或收费。先继续不依赖图片的正文与翻译；由原任务收取已有结果。结果未知须核对原请求，不换提示词、连接或调用入口再次生成。",
        };
    }
    const job = this.store.put("mediaJobs", {
      id: id("media_job_"),
      callId: ctx.callId,
      requestHash,
      taskId: ctx.task.id,
      botId: ctx.bot.id,
      connectionId: connection.id,
      connectionName: connection.name,
      provider: connection.provider,
      baseUrl: connection.baseUrl,
      model: connection.model,
      kind: connection.kind,
      stage: source
        ? "refine"
        : connection.kind === "model3d"
          ? "preview"
          : "generate",
      prompt,
      status: "submitting",
      artifactIds: [],
      workspace: this.runtime.workspace,
      createdAt: now(),
    });
    this.runtime.changed();
    try {
      const response = await this.request(
        connection,
        this.endpoint(connection.provider),
        { ...ctx, mediaJobId: job.id },
        body,
      );
      const stopped = this.store.get("mediaJobs", job.id).status === "stopped";
      if (connection.kind === "image") {
        const outputs = (response.data || [])
          .slice(0, 4)
          .map((item) =>
            typeof item.b64_json === "string" && item.b64_json.length
              ? { base64: item.b64_json, extension: "png" }
              : item.url
                ? { url: item.url, extension: "png" }
                : null,
          )
          .filter(Boolean);
        if (!outputs.length)
          throw new Error("服务返回成功但没有图片结果，请在服务商控制台核对。");
        this.patch(job.id, {
          status: stopped ? "stopped" : "downloading",
          outputs,
        });
        // Share the same in-flight collector as background polling/status.
        // Two collectors could download twice and let a late failure overwrite
        // the successful collector's completed state.
        if (!stopped) await this.poll(job.id);
      } else {
        const remoteId =
          connection.provider === "meshy-3d" ? response.result : response.id;
        if (typeof remoteId !== "string" || !/^[\w.-]{1,180}$/.test(remoteId))
          throw new Error("服务未返回有效任务 ID，请在服务商控制台核对。");
        this.patch(job.id, {
          remoteId,
          status: stopped ? "stopped" : "queued",
          nextPollAt: Date.now() + 8000,
        });
      }
    } catch (error) {
      const current = this.store.get("mediaJobs", job.id);
      if (current.status !== "stopped")
        this.patch(job.id, {
          status:
            current.status === "downloading"
              ? "download_error"
              : error.noEffect
                ? "failed"
                : "unknown",
          error: this.vault.redact(error.message).slice(0, 800),
        });
    }
    return this.publicJob(this.store.get("mediaJobs", job.id));
  }
  async context(job, signal) {
    const bot = this.runtime.getBot(job.botId);
    const task = this.store.get("tasks", job.taskId);
    if (!bot || !task || task.status === "cancelled")
      throw new Error(
        "原任务已取消或 Bot 已删除，已停止本地跟进。远程任务可能仍在执行。",
      );
    const connection = this.connection(job.connectionId, bot);
    if (job.baseUrl !== connection.baseUrl)
      throw new Error("媒体服务地址已变化，请核对原服务的生成任务。");
    return { bot, task, runtime: this.runtime, signal, connection };
  }
  pendingFor(taskId) {
    return this.store
      .all("mediaJobs")
      .filter((job) => job.taskId === taskId && active(job));
  }
  interruptTask(taskId, cancelled) {
    for (const job of this.store
      .all("mediaJobs")
      .filter(
        (j) =>
          j.taskId === taskId &&
          !["completed", "failed", "stopped"].includes(j.status),
      )) {
      this.inflight.get(job.id)?.controller.abort();
      if (cancelled)
        this.patch(job.id, {
          status: "stopped",
          error: "任务已取消，停止本地跟进；已提交的远程生成可能仍执行或计费。",
        });
    }
  }
  async poll(key) {
    if (this.inflight.has(key)) return this.inflight.get(key).promise;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.shutdown.signal]);
    const promise = (async () => {
      let job = this.store.get("mediaJobs", key);
      if (
        !job ||
        !active(job) ||
        job.status === "submitting" ||
        this.shutdown.signal.aborted
      )
        return;
      if (this.store.get("tasks", job.taskId)?.status === "paused") return;
      try {
        const ctx = await this.context(job, signal);
        // Timers, manual retries and callers from other Bots must all restore
        // this job's frozen directory before polling or collecting its output.
        await this.runtime.botWorkspaces.runTask(ctx.task, async () => {
          if (job.outputs?.length) {
            await this.collect(key, ctx);
            return;
          }
          const data = await this.request(
            ctx.connection,
            `${this.endpoint(job.provider)}/${encodeURIComponent(job.remoteId)}`,
            ctx,
          );
          signal.throwIfAborted();
          const status = String(data.status || "").toLowerCase();
          if (["failed", "cancelled", "expired", "canceled"].includes(status)) {
            this.patch(key, {
              status: "failed",
              error: this.vault
                .redact(
                  String(
                    data.error?.message ||
                      data.task_error?.message ||
                      "服务商报告生成任务失败。",
                  ),
                )
                .slice(0, 800),
            });
            return;
          }
          if (status === "succeeded") {
            const outputs =
              job.provider === "meshy-3d"
                ? Object.entries(data.model_urls || {})
                    .filter(
                      ([extension, url]) =>
                        url &&
                        ["glb", "obj", "fbx", "stl", "usdz", "3mf"].includes(
                          extension,
                        ),
                    )
                    .slice(0, 4)
                    .map(([extension, url]) => ({ extension, url }))
                : data.content?.video_url
                  ? [{ url: data.content.video_url, extension: "mp4" }]
                  : [];
            if (!outputs.length)
              throw new Error("生成任务已完成，但服务未返回可保存的结果地址。");
            this.patch(key, {
              status: "downloading",
              outputs,
              progress: 100,
              error: null,
              pollFailures: 0,
            });
            await this.collect(key, ctx);
          } else if (
            ["pending", "in_progress", "queued", "running"].includes(status)
          ) {
            this.patch(key, {
              status: ["pending", "queued"].includes(status)
                ? "queued"
                : "running",
              progress: Number.isFinite(data.progress)
                ? Math.min(100, Math.max(0, data.progress))
                : null,
              nextPollAt: Date.now() + 10_000,
              error: null,
              pollFailures: 0,
            });
          } else
            throw new Error("无法识别服务商返回的任务状态，请核对 API 类型。");
        });
      } catch (error) {
        job = this.store.get("mediaJobs", key);
        if (signal.aborted || !job || job.status === "stopped") return;
        const task = this.store.get("tasks", job.taskId);
        this.patch(key, {
          status:
            task?.status === "cancelled"
              ? "stopped"
              : (job.pollFailures || 0) >= 4
                ? "paused"
                : job.outputs?.length
                  ? "download_error"
                  : job.status,
          error: this.vault.redact(error.message).slice(0, 800),
          nextPollAt: Date.now() + 60_000,
          pollFailures: (job.pollFailures || 0) + 1,
        });
      }
    })();
    this.inflight.set(key, { controller, promise });
    try {
      await promise;
    } finally {
      this.inflight.delete(key);
    }
  }
  async download(output, ctx) {
    if (output.base64) {
      if (
        typeof output.base64 !== "string" ||
        output.base64.length > 30_000_000
      )
        throw new Error("图片数据过大或无效。");
      return Buffer.from(output.base64, "base64");
    }
    let url = new URL(output.url);
    for (let step = 0; step < 5; step++) {
      const currentBot = this.runtime.getBot(ctx.bot.id);
      if (!currentBot?.permissions?.network || !currentBot?.permissions?.files)
        throw new Error("此 Bot 的网络或文件权限已关闭，未下载生成结果。");
      await this.checkUrl(url.href, { ...ctx, bot: currentBot });
      const response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.any([
          ctx.signal,
          this.shutdown.signal,
          AbortSignal.timeout(120_000),
        ]),
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location) throw new Error("生成结果跳转地址无效。");
        url = new URL(location, url);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(
          `结果下载失败（HTTP ${response.status}），可重试保存，无需重新生成。`,
        );
      }
      // No API Authorization header is ever forwarded to artifact hosts.
      return bounded(response, 100_000_000);
    }
    throw new Error("生成结果重定向过多。");
  }
  async collect(key, ctx) {
    const job = this.store.get("mediaJobs", key);
    const artifactIds = [...job.artifactIds];
    for (const [index, output] of job.outputs.entries()) {
      ctx.signal.throwIfAborted();
      if (this.store.get("mediaJobs", key).status === "stopped") return;
      const artifactId = `artifact_${job.id}_${index}`;
      if (this.store.get("artifacts", artifactId)) {
        if (!artifactIds.includes(artifactId)) artifactIds.push(artifactId);
        continue;
      }
      const bytes = await this.download(output, ctx);
      this.checkCollection(key, ctx);
      let extension = output.extension;
      if (job.kind === "image") {
        const mime = imageMime(bytes);
        if (!mime) throw new Error("生成服务返回的结果不是可识别的图片。");
        extension = {
          "image/png": "png",
          "image/jpeg": "jpg",
          "image/webp": "webp",
        }[mime];
      }
      if (job.kind === "video" && bytes.toString("ascii", 4, 8) !== "ftyp")
        throw new Error("服务返回的文件不是有效的 MP4 视频。");
      if (extension === "glb" && bytes.toString("ascii", 0, 4) !== "glTF")
        throw new Error("服务返回的文件不是有效的 GLB 模型。");
      if (!bytes.length) throw new Error("生成结果为空文件。");
      const relative = `generated/${job.id}/result-${index + 1}.${extension}`;
      let image;
      if (job.kind === "image") {
        try {
          image = await imageMetadata(bytes);
        } catch {
          image = { metadataUnavailable: true };
        }
      }
      const target = await this.workspacePath(job.workspace, relative, true);
      this.checkCollection(key, ctx);
      ctx.signal.throwIfAborted();
      if (this.store.get("mediaJobs", key).status === "stopped") return;
      await fs.mkdir(path.dirname(target), { recursive: true });
      const temp = `${target}.${id()}.part`;
      let created = false;
      try {
        const handle = await fs.open(temp, "wx");
        created = true;
        try {
          await handle.writeFile(bytes, { signal: ctx.signal });
        } finally {
          await handle.close();
        }
        ctx.signal.throwIfAborted();
        if (this.store.get("mediaJobs", key).status === "stopped") return;
        await this.workspacePath(job.workspace, relative, true);
        this.checkCollection(key, ctx);
        try {
          await fs.link(temp, target);
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          if (digest(await fs.readFile(target)) !== digest(bytes))
            throw new Error("目标成果文件已被修改，未覆盖它。");
        }
      } finally {
        if (created) await fs.unlink(temp).catch(() => {});
      }
      this.store.put("artifacts", {
        id: artifactId,
        name: `${job.kind === "image" ? "生成图片" : job.kind === "video" ? "生成视频" : "3D 模型"}-${index + 1}.${extension}`,
        path: relative,
        workspace: job.workspace,
        taskId: job.taskId,
        botId: job.botId,
        size: bytes.length,
        sha256: digest(bytes),
        createdAt: now(),
        mediaJobId: key,
        mediaKind: job.kind,
        ...(image ? { image } : {}),
      });
      artifactIds.push(artifactId);
      this.patch(key, { artifactIds });
    }
    if (this.store.get("mediaJobs", key).status !== "stopped") {
      this.patch(key, {
        status: "completed",
        artifactIds,
        progress: 100,
        outputs: [],
        error: null,
      });
      this.runtime.record("media_completed", job.taskId, {
        jobId: key,
        artifactIds,
      });
    }
  }
  checkCollection(key, ctx) {
    ctx.signal.throwIfAborted();
    this.runtime.assertWorkspaceScope();
    ctx.checkpoint?.(true);
    const job = this.store.get("mediaJobs", key);
    const task = this.store.get("tasks", job.taskId);
    if (
      this.runtime.accessMode(this.runtime.getBot(job.botId), task) ===
      "read_only"
    )
      throw Object.assign(
        new Error("当前已切换为只读模式，媒体文件暂不落盘。"),
        { noEffect: true },
      );
    if (
      this.runtime.closed ||
      !task ||
      ["paused", "cancelled"].includes(task.status) ||
      job.status === "stopped"
    )
      throw noEffect("任务已暂停或取消，尚未保存的媒体成果已停止。");
    const connection = this.connection(
      job.connectionId,
      this.runtime.getBot(job.botId),
    );
    if (
      connection.baseUrl !== job.baseUrl ||
      path.resolve(job.workspace) !== path.resolve(this.runtime.workspace)
    )
      throw noEffect("媒体连接或工作区已变化，请重新核对成果。");
  }
  async status(key, ctx, waitSeconds = 0) {
    const job = this.store.get("mediaJobs", key);
    if (!job || job.botId !== ctx.bot.id || job.taskId !== ctx.task.id)
      throw new Error(
        "此生成任务不存在或不属于当前任务；协作成果请通过 wait_for_tasks 收取。",
      );
    const until = Date.now() + Math.min(20, waitSeconds) * 1000;
    do {
      const current = this.store.get("mediaJobs", key);
      if (!active(current)) break;
      if ((current.nextPollAt || 0) <= Date.now()) await this.poll(key);
      if (Date.now() >= until || !active(this.store.get("mediaJobs", key)))
        break;
      await delay(Math.min(5000, until - Date.now()), undefined, {
        signal: ctx.signal,
      });
    } while (Date.now() < until);
    const current = this.store.get("mediaJobs", key);
    return {
      ...this.publicJob(current),
      artifacts: current.artifactIds.map((id) =>
        this.store.get("artifacts", id),
      ),
      note: active(current)
        ? "已提交的任务会继续在后台查询并保存成果，不要重复调用生成工具。"
        : undefined,
    };
  }
  async control(key, action) {
    const job = this.store.get("mediaJobs", key);
    if (!job) throw new Error("生成任务不存在。");
    if (action === "stop") {
      this.inflight.get(key)?.controller.abort();
      this.patch(key, {
        status: "stopped",
        error:
          "已停止本地跟进。远程生成可能仍在执行或计费，可到服务商控制台处理。",
      });
    } else if (action === "check") {
      if (!job.remoteId && !job.outputs?.length)
        throw new Error(
          "没有可查询的远程任务 ID，请到服务商控制台核对。不会自动重新生成。",
        );
      if (job.status === "completed") return this.publicJob(job);
      this.patch(key, {
        status: job.outputs?.length ? "downloading" : "queued",
        nextPollAt: 0,
        pollFailures: 0,
      });
      await this.poll(key);
    } else throw new Error("不支持的生成任务操作。");
    return this.publicJob(this.store.get("mediaJobs", key));
  }
  tick() {
    if (
      this.shutdown.signal.aborted ||
      this.runtime.closed ||
      this.runtime.maintenanceBusy
    )
      return;
    for (const job of this.busyJobs()
      .filter(
        (job) =>
          active(job) &&
          !this.inflight.has(job.id) &&
          this.store.get("tasks", job.taskId) &&
          !["paused", "cancelled"].includes(
            this.store.get("tasks", job.taskId).status,
          ) &&
          this.runtime.botWorkspaces.canRun(
            this.store.get("tasks", job.taskId),
          ) &&
          this.runtime.getBot(job.botId) &&
          this.runtime.accessMode(
            this.runtime.getBot(job.botId),
            this.store.get("tasks", job.taskId),
          ) !== "read_only" &&
          job.status !== "submitting" &&
          (job.nextPollAt || 0) <= Date.now(),
      )
      .slice(0, Math.max(0, 3 - this.inflight.size)))
      void this.poll(job.id).catch(() => {});
  }
  async close() {
    clearInterval(this.timer);
    this.shutdown.abort();
    await Promise.allSettled(
      [...this.inflight.values()].map((value) => value.promise),
    );
  }
}
