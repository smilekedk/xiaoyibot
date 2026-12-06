import { siteOrigin } from "./knowledge.mjs";
import http from "node:http";
import { pipeline } from "node:stream/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs, createReadStream } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { id, now } from "./store.mjs";
import { PROVIDERS, complete } from "./model.mjs";
import { nextSchedule, TERMINAL } from "./runtime.mjs";
import { workspacePath } from "./tools.mjs";
import { deepSeekWeb } from "./web-services.mjs";
import { modelKeyId } from "./model-connections.mjs";
import { publicAttachment } from "./uploads.mjs";
import { artifactSnapshot } from "./artifacts.mjs";
import { ExecutionClient } from "./execution-client.mjs";
import { validOperationPolicy } from "../shared/operation-policy.mjs";
import { validateSchedule } from "../shared/schedules.mjs";
import {
  claimCompletionCue,
  completionCueSequence,
} from "./completion-cues.mjs";
import {
  scheduleScope,
  assertScheduleGroupActive,
  deleteScheduleRecords,
  setScheduleEnabled,
} from "./schedules.mjs";
import { panelLibrary } from "./panel-library.mjs";
import { triggerSchedule, webhookKeyId } from "./schedule-events.mjs";
import {
  EXECUTION_PROTOCOL,
  executionOrigin,
  validateCloudToken,
} from "../shared/execution.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".glb": "model/gltf-binary",
  ".json": "application/json",
  ".woff2": "font/woff2",
};
export async function serve(
  runtime,
  {
    port = 43721,
    token = randomBytes(32).toString("hex"),
    devOrigin = "",
    mode = "local",
    host = "127.0.0.1",
    publicOrigin = "",
  } = {},
) {
  if (mode === "cloud") {
    publicOrigin = executionOrigin(publicOrigin);
    validateCloudToken(token);
  } else if (mode !== "local" || host !== "127.0.0.1")
    throw new Error("本地执行器只能监听回环地址。");
  const execution = mode === "local" ? new ExecutionClient(runtime) : null;
  const version = JSON.parse(
    await fs.readFile(path.join(root, "package.json"), "utf8"),
  ).version;
  const clients = new Set();
  const readBody = async (request) => {
    let size = 0;
    const chunks = [];
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 1_000_000) throw new Error("请求内容过大");
      chunks.push(chunk);
    }
    return chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
      : {};
  };
  const state = () => {
    const tasks = runtime.store.stateTasks();
    const taskIds = new Set(tasks.map((task) => task.id));
    const inputs = new Set(
      tasks.flatMap((task) => (task.inputArtifacts || []).map((a) => a.id)),
    );
    const artifacts = runtime.store.all("artifacts");
    return {
      version,
      completionCueSequence: completionCueSequence(runtime.store),
      bots: runtime.store.all("bots").map((b) => runtime.publicBot(b)),
      botWorkspaces: runtime.botWorkspaces.list(),
      agents: runtime.agents.publicList(),
      groups: runtime.store.all("groups"),
      websites: runtime.store
        .all("websites")
        .filter((p) => runtime.store.get("bots", p.botId))
        .map((p) => runtime.websites.public(p)),
      conversationPreviews: runtime.store.conversationPreviews([
        ...runtime.store.all("bots").map((bot) => `bot:${bot.id}`),
        ...runtime.store.all("groups").map((group) => `group:${group.id}`),
      ]),
      conversationCompletions: runtime.store.conversationCompletions([
        ...runtime.store.all("bots").map((bot) => `bot:${bot.id}`),
        ...runtime.store.all("groups").map((group) => `group:${group.id}`),
      ]),
      providers: PROVIDERS,
      modelConnections: runtime.modelConnections.publicList(),
      agentModels: runtime.modelConnections.agentCatalog(),
      mediaConnections: runtime.media.connections(),
      mcpServers: runtime.mcp.list(),
      mediaJobs: runtime.media.jobs(taskIds),
      tasks: tasks.reverse().map((t) => ({
        ...t,
        knowledgeContext: runtime.knowledge.context(t),
      })),
      approvals: runtime.store
        .all("approvals")
        .filter((a) => a.status === "pending")
        .map((a) => ({ ...a, siteScopeOffer: runtime.siteApprovals.offer(a) })),
      reviews: runtime.store.all("reviews").slice(-100),
      memories: runtime.store.all("memories"),
      botLibraries: runtime.botLibrary.summaries(),
      skills: runtime.store.all("skills"),
      schedules: runtime.store
        .all("schedules")
        .map((s) => ({ ...s, scopeConversationId: scheduleScope(runtime, s) })),
      artifacts: artifacts
        .filter(
          (a, index) =>
            index >= artifacts.length - 200 ||
            taskIds.has(a.taskId) ||
            inputs.has(a.id),
        )
        .reverse(),
      uploads: runtime.uploads.drafts().map(publicAttachment),
      uploadProcessing: [...runtime.uploads.processing.values()],
      connections: runtime.store.all("connections"),
      settings: runtime.store.get("settings", "global"),
      tabs: runtime.browserTabs(),
      runtime: {
        active: runtime.active.size,
        concurrency: runtime.concurrency,
        dataDirectory: runtime.store.directory,
        workspaceReady: runtime.workspaceReady,
        workspaceError: runtime.workspaceError,
        imagesBlocked: runtime.hasSensitiveInput(),
        browserPreviewBlocked: runtime.browserPreviewBlocked(),
        platform: process.platform,
        executionMode: mode,
        desktopAvailable: runtime.desktopAvailable,
      },
    };
  };
  const broadcast = () => {
    for (const client of clients) client.write("data: changed\n\n");
  };
  runtime.on("change", broadcast);
  const server = http.createServer(async (request, response) => {
    const send = (status, value) => {
      response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      response.end(runtime.vault.redact(value));
    };
    try {
      const allowedHosts = [
        `127.0.0.1:${server.address()?.port}`,
        `localhost:${server.address()?.port}`,
        ...(mode === "cloud" ? [new URL(publicOrigin).host] : []),
      ];
      if (!allowedHosts.includes(request.headers.host))
        return send(403, { error: "无效的主机地址" });
      const url = new URL(request.url, `http://${request.headers.host}`);
      const origin = request.headers.origin;
      const ownOrigin =
        mode === "cloud" ? publicOrigin : `http://${request.headers.host}`;
      if (origin && origin !== ownOrigin && origin !== devOrigin)
        return send(403, { error: "不允许跨站访问本地工作台" });
      if (origin && origin === devOrigin) {
        response.setHeader("Access-Control-Allow-Origin", devOrigin);
        response.setHeader("Vary", "Origin");
        response.setHeader(
          "Access-Control-Allow-Headers",
          "Content-Type, Authorization",
        );
        response.setHeader(
          "Access-Control-Allow-Methods",
          "GET, POST, DELETE, OPTIONS",
        );
      }
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("X-Frame-Options", "DENY");
      if (request.method === "OPTIONS") {
        response.writeHead(204);
        return response.end();
      }
      if (mode === "cloud" && !url.pathname.startsWith("/api/"))
        return send(404, {
          error: "这是云端执行器，请在本地小易 Bot 的运行模式中连接。",
        });
      if (
        mode === "local" &&
        url.pathname === "/api/bootstrap" &&
        request.method === "GET"
      )
        return send(200, { token, version });
      if (url.pathname.startsWith("/api/")) {
        const trigger = url.pathname.match(
          /^\/api\/triggers\/([a-zA-Z0-9_:-]+)$/,
        );
        if (trigger && request.method === "POST") {
          const result = triggerSchedule(
            runtime,
            trigger[1],
            request.headers["x-xiaoyi-trigger-key"],
            await readBody(request),
          );
          if (result.code === 429) response.setHeader("Retry-After", "60");
          return send(result.code, result.body);
        }
        const routed = url.pathname.match(/^\/api\/run\/([a-f0-9-]+)\/(.+)$/);
        const targetPath = routed ? `/api/${routed[2]}` : url.pathname;
        const supplied =
          (request.headers.authorization || "").replace(/^Bearer /, "") ||
          (targetPath.startsWith("/api/artifact/") ||
          targetPath.startsWith("/api/attachment/")
            ? url.searchParams.get("token") || ""
            : "");
        if (
          Buffer.byteLength(supplied) !== Buffer.byteLength(token) ||
          !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))
        )
          return send(401, { error: "请重新打开工作台以恢复连接" });
        const method = request.method;
        if (url.pathname === "/api/health" && method === "GET")
          return send(200, {
            kind: "xiaoyi-executor",
            protocol: EXECUTION_PROTOCOL,
            mode,
            version,
          });
        if (execution && url.pathname === "/api/execution" && method === "GET")
          return send(200, execution.public());
        if (
          execution &&
          url.pathname === "/api/execution/profile" &&
          method === "POST"
        )
          return send(200, execution.save(await readBody(request)));
        if (
          execution &&
          url.pathname === "/api/execution/test" &&
          method === "POST"
        )
          return send(200, await execution.test());
        if (
          execution &&
          url.pathname === "/api/execution/mode" &&
          method === "POST"
        )
          return send(
            200,
            await execution.select((await readBody(request)).mode),
          );
        if (routed) {
          if (!execution || execution.config().epoch !== routed[1])
            return send(409, { error: "运行环境已切换，请刷新后操作。" });
          if (execution.config().mode === "cloud")
            return await execution.proxy(
              request,
              response,
              routed[2],
              url.searchParams,
              execution.config(),
            );
          url.pathname = targetPath;
        } else if (execution?.config().mode === "cloud")
          return send(409, { error: "当前选择云端运行，请刷新后操作。" });
        const endpoint = url.pathname;
        if (method !== "GET" && runtime.maintenanceBusy)
          return send(409, { error: "正在清理，请等待完成后再操作。" });
        if (endpoint === "/api/state" && method === "GET")
          return send(200, state());
        if (endpoint.startsWith("/api/browser/preview/") && method === "GET") {
          const { image, ...metadata } = await runtime.browserPreview(
            endpoint.slice("/api/browser/preview/".length),
            url.searchParams.get("task"),
          );
          response.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          // Redact metadata, not binary JPEG encoding (short passwords may
          // coincidentally occur in base64). The capture masks private fields.
          return response.end(
            JSON.stringify({
              ...JSON.parse(runtime.vault.redact(metadata)),
              image,
            }),
          );
        }
        if (endpoint === "/api/usage" && method === "GET")
          return send(
            200,
            runtime.usage.summary(Object.fromEntries(url.searchParams)),
          );
        if (endpoint === "/api/runtime-issues" && method === "GET")
          return send(
            200,
            runtime.issues.list(Object.fromEntries(url.searchParams)),
          );
        if (endpoint === "/api/runtime-issues/export" && method === "GET") {
          const filters = Object.fromEntries(url.searchParams);
          const stream = runtime.issues.exportAll(filters);
          const first = await stream.next();
          response.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Content-Disposition":
              'attachment; filename="bot-runtime-issues.json"',
          });
          try {
            response.write(first.value);
            await pipeline(stream, response);
          } finally {
            await stream.return();
          }
          return;
        }
        if (endpoint.startsWith("/api/mcp/") && method === "DELETE") {
          await runtime.mcp.remove(endpoint.slice(9));
          return send(200, { ok: true });
        }
        if (endpoint === "/api/events" && method === "GET") {
          response.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          response.write("data: connected\n\n");
          clients.add(response);
          const heartbeat = setInterval(
            () => response.write(": keepalive\n\n"),
            20000,
          );
          request.on("close", () => {
            clearInterval(heartbeat);
            clients.delete(response);
          });
          return;
        }
        if (endpoint === "/api/conversations/read" && method === "POST") {
          const { conversation, throughSeq } = await readBody(request);
          const match =
            typeof conversation === "string" &&
            /^(bot|group):(.+)$/.exec(conversation);
          if (
            !match ||
            !runtime.store.get(match[1] === "bot" ? "bots" : "groups", match[2])
          )
            return send(404, { error: "会话不存在" });
          if (runtime.store.markConversationRead(conversation, throughSeq))
            runtime.changed();
          return send(
            200,
            runtime.store.conversationCompletions([conversation])[conversation],
          );
        }
        if (endpoint === "/api/messages" && method === "GET")
          return send(
            200,
            url.searchParams.get("paginated") === "1"
              ? runtime.store.messagePage(
                  url.searchParams.get("conversation") || "",
                  {
                    channel: url.searchParams.get("channel") || "all",
                    before: url.searchParams.has("before")
                      ? Number(url.searchParams.get("before"))
                      : null,
                    limit: url.searchParams.has("limit")
                      ? Number(url.searchParams.get("limit"))
                      : 150,
                  },
                )
              : runtime.store.messages(
                  url.searchParams.get("conversation") || "",
                ),
          );
        if (endpoint.startsWith("/api/tasks/") && method === "GET") {
          const taskId = endpoint.slice("/api/tasks/".length);
          const task = runtime.store.get("tasks", taskId);
          if (!task) return send(404, { error: "任务不存在" });
          return send(200, {
            task: {
              ...task,
              knowledgeContext: runtime.knowledge.context(task),
              protocol: undefined,
            },
            events: runtime.store.events(taskId),
            calls: runtime.store.calls(taskId),
            artifacts: runtime.taskDeliveries(taskId).artifacts.map((a) => ({
              ...runtime.artifactInfo(a),
              createdAt: a.createdAt,
            })),
          });
        }
        if (endpoint.startsWith("/api/artifact/") && method === "GET") {
          const artifact = runtime.store.get(
            "artifacts",
            endpoint.slice("/api/artifact/".length),
          );
          if (!artifact) return send(404, { error: "成果不存在" });
          const ext = path.extname(artifact.path).toLowerCase();
          let snapshot;
          try {
            snapshot = await artifactSnapshot(runtime.store, artifact, () =>
              workspacePath(
                artifact.workspace || runtime.workspace,
                artifact.path,
              ),
            );
          } catch (error) {
            if (error.artifactChanged)
              return send(409, { error: error.message });
            throw error;
          }
          const stat = await fs.stat(snapshot);
          const preview =
            url.searchParams.get("preview") === "1" &&
            [".png", ".jpg", ".jpeg", ".webp", ".mp4"].includes(ext);
          const headers = {
            "Content-Type": MIME[ext] || "application/octet-stream",
            "Content-Disposition": `${preview || [".png", ".jpg", ".jpeg", ".webp"].includes(ext) ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(artifact.name || path.basename(artifact.path))}`,
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "Cache-Control": "no-store",
            "Accept-Ranges": "bytes",
            "Content-Length": stat.size,
          };
          let range;
          if (request.headers.range) {
            const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range);
            const start = match ? Number(match[1]) : -1;
            const end = match?.[2]
              ? Math.min(Number(match[2]), stat.size - 1)
              : stat.size - 1;
            if (start < 0 || start > end || start >= stat.size) {
              response.writeHead(416, {
                "Content-Range": `bytes */${stat.size}`,
              });
              response.end();
              return;
            }
            range = { start, end };
            headers["Content-Range"] = `bytes ${start}-${end}/${stat.size}`;
            headers["Content-Length"] = end - start + 1;
          }
          response.writeHead(range ? 206 : 200, headers);
          const stream = createReadStream(snapshot, range);
          stream.on("error", () => response.destroy());
          response.on("close", () => stream.destroy());
          stream.pipe(response);
          return;
        }
        if (endpoint === "/api/uploads" && method === "POST") {
          if (request.headers["content-type"] !== "application/octet-stream")
            throw new Error("附件上传格式无效。");
          return send(
            200,
            await runtime.uploads.receive(
              request,
              url.searchParams.get("conversation"),
              url.searchParams.get("name"),
            ),
          );
        }
        if (endpoint.startsWith("/api/uploads/") && method === "DELETE") {
          await runtime.uploads.remove(endpoint.slice("/api/uploads/".length));
          return send(200, { ok: true });
        }
        if (endpoint.startsWith("/api/attachment/") && method === "GET") {
          const item = runtime.store.get(
            "uploads",
            endpoint.slice("/api/attachment/".length),
          );
          if (!item) return send(404, { error: "附件不存在" });
          const target = await workspacePath(item.workspace, item.path);
          const preview =
            url.searchParams.get("preview") === "1" && item.kind === "image";
          response.writeHead(200, {
            "Content-Type": item.mime,
            "Cache-Control": "no-store",
            "Content-Disposition": `${preview ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(item.name)}`,
            "Content-Security-Policy": "default-src 'none'; sandbox",
          });
          const stream = createReadStream(target);
          stream.on("error", () => response.destroy());
          stream.pipe(response);
          return;
        }
        const body = await readBody(request);
        if (method !== "GET" && runtime.maintenanceBusy)
          return send(409, { error: "正在清理，请等待完成后再操作。" });
        if (
          method === "POST" &&
          /^\/api\/workspace-html\/(?:list|open|click|input|scroll|reload|close)$/.test(
            endpoint,
          )
        ) {
          const result = await runtime.htmlPreviews.user(
            endpoint.split("/").at(-1),
            body,
          );
          if (!result.image) return send(200, result);
          response.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          return response.end(JSON.stringify(result));
        }
        if (endpoint === "/api/maintenance/preview" && method === "GET")
          return send(
            200,
            runtime.maintenance.preview(
              url.searchParams.get("action"),
              url.searchParams.get("targetId"),
            ),
          );
        if (endpoint === "/api/maintenance" && method === "POST")
          return send(200, await runtime.maintenance.execute(body));
        if (endpoint === "/api/storage/preview" && method === "POST")
          return send(200, await runtime.storageMaintenance.preview(body));
        if (endpoint === "/api/storage/cleanup" && method === "POST")
          return send(200, await runtime.storageMaintenance.execute(body));
        if (endpoint === "/api/mcp" && method === "POST")
          return send(200, runtime.mcp.save(body));
        if (endpoint === "/api/mcp-test" && method === "POST")
          return send(200, await runtime.mcp.test(body.id));
        if (endpoint === "/api/bots" && method === "POST") {
          if (body.id && !runtime.store.get("bots", body.id))
            return send(404, { error: "这个 Bot 已不存在，请重新创建。" });
          return send(
            200,
            runtime.saveBot({
              ...body,
              ...(!body.id && !body.botKind ? { botKind: "main" } : {}),
            }),
          );
        }
        if (endpoint === "/api/bot-workspaces" && method === "POST")
          return send(
            200,
            await runtime.botWorkspaces.setDirectory(body.id, body.path),
          );
        if (endpoint === "/api/bots/clone" && method === "POST")
          return send(
            200,
            runtime.botWorkspaces.clone(
              body.sourceBotId,
              body.botWorkspaceId,
              body.name,
            ),
          );
        if (endpoint === "/api/websites" && method === "POST")
          return send(200, runtime.websites.save(body));
        const modelConnection = endpoint.match(
          /^\/api\/model-connections(?:\/([\w-]+))?$/,
        );
        if (
          modelConnection &&
          (method === "POST" || (method === "DELETE" && modelConnection[1]))
        ) {
          const key = modelConnection[1];
          const result =
            method === "DELETE"
              ? runtime.modelConnections.removeConnection(key)
              : runtime.modelConnections.saveConnection(body, key);
          runtime.changed();
          return send(200, result);
        }
        if (
          endpoint === "/api/model-routing/enable-legacy" &&
          method === "POST"
        ) {
          const result = runtime.modelConnections.enableLegacyAuto();
          runtime.changed();
          return send(200, result);
        }
        if (endpoint === "/api/agent-models" && method === "POST") {
          const result = runtime.modelConnections.saveAgentModel(body, {
            createOnly: body.operation === "create",
            editOnly: body.operation === "edit",
          });
          runtime.changed();
          return send(200, result);
        }
        if (
          (endpoint.startsWith("/api/bots/") ||
            endpoint.startsWith("/api/groups/")) &&
          method === "DELETE"
        )
          return send(
            200,
            await runtime.maintenance.execute({
              action: endpoint.startsWith("/api/bots/")
                ? "delete_bot"
                : "delete_group",
              targetId: endpoint.split("/").at(-1),
              confirmation: body.confirmation,
            }),
          );
        if (endpoint === "/api/groups" && method === "POST") {
          if (body.id && !runtime.store.get("groups", body.id))
            return send(404, { error: "这个群组已不存在，请重新创建。" });
          return send(200, runtime.saveGroup(body));
        }
        if (endpoint === "/api/panel-library" && method === "GET")
          return send(
            200,
            panelLibrary(runtime, Object.fromEntries(url.searchParams)),
          );
        if (endpoint === "/api/bot-library" && method === "GET")
          return send(
            200,
            runtime.botLibrary.recall(url.searchParams.get("botId"), {
              query: url.searchParams.get("query") || "",
              taskId: url.searchParams.get("taskId") || "",
              memoryId: url.searchParams.get("memoryId") || "",
              offset: Number(url.searchParams.get("offset") || 0),
            }),
          );
        if (endpoint === "/api/chat" && method === "POST") {
          const group = body.conversationId?.startsWith("group:")
            ? runtime.store.get("groups", body.conversationId.slice(6))
            : null;
          const botId =
            body.botId || group?.leaderId || body.conversationId?.slice(4);
          const conversationId = body.conversationId || `bot:${botId}`;
          runtime.uploads.validateConversation(conversationId);
          const files = runtime.uploads.resolveDrafts(
            body.attachmentIds || [],
            conversationId,
            botId,
          );
          const content =
            String(body.content || "").trim() ||
            (files.length
              ? "请查看我发送的附件，概述内容并告诉我可以如何处理。"
              : "");
          const result = runtime.store.transaction(() => {
            let result;
            if (body.mode === "steer") {
              const candidates = runtime.store
                .all("tasks")
                .filter(
                  (t) =>
                    t.botId === botId &&
                    t.conversationId === conversationId &&
                    t.source !== "group-discussion" &&
                    !TERMINAL.includes(t.status),
                );
              if (!body.taskId && candidates.length > 1)
                throw new Error(
                  "此 Bot 在当前会话有多项未结束任务，请选择要补充的任务，或排队为新任务。",
                );
              const active = body.taskId
                ? candidates.find((task) => task.id === body.taskId)
                : candidates[0];
              if (body.taskId && !active)
                throw new Error(
                  "选择的任务已结束或不属于当前会话和 Bot，请重新选择。",
                );
              if (active)
                result = runtime.control(
                  active.id,
                  "steer",
                  content,
                  files.map((file) => file.id),
                  { steerScope: body.steerScope },
                );
            }
            let prior;
            if (!result && body.mode === "steer" && !body.contextTaskId) {
              prior = runtime.store
                .all("tasks")
                .filter(
                  (t) =>
                    t.botId === botId &&
                    t.conversationId === conversationId &&
                    !t.parentId &&
                    t.source !== "group-discussion" &&
                    t.status === "completed",
                )
                .sort((a, b) =>
                  String(a.completedAt || a.updatedAt).localeCompare(
                    String(b.completedAt || b.updatedAt),
                  ),
                )
                .at(-1);
              if (
                prior &&
                body.siteOrigin != null &&
                siteOrigin(body.siteOrigin) !==
                  runtime.knowledge.context(prior).siteOrigin
              )
                prior = null;
            }
            result ||= runtime.enqueue({
              botId,
              conversationId,
              goal: content,
              siteOrigin:
                body.siteOrigin ??
                (prior
                  ? runtime.knowledge.context(prior).siteOrigin
                  : undefined),
              contextTaskId: body.contextTaskId || prior?.id,
              groupParticipation: Boolean(group && !body.botId),
              attachmentIds: files.map((file) => file.id),
            });
            runtime.uploads.claim(files, result.id);
            if (body.siteAuthorization) {
              if (
                body.mode === "steer" ||
                body.siteAuthorization.origin !== siteOrigin(body.siteOrigin)
              )
                throw new Error("请在新任务中为明确的网站设置启动授权。");
              result = runtime.siteApprovals.start(
                result,
                body.siteAuthorization,
              );
            }
            return result;
          });
          return send(200, result);
        }
        if (endpoint === "/api/control" && method === "POST")
          return send(
            200,
            runtime.control(body.taskId, body.action, body.content, [], {
              steerScope: body.steerScope,
            }),
          );
        if (endpoint === "/api/approval" && method === "POST") {
          runtime.answer(
            body.id,
            body.approved,
            body.answer || "",
            body.scope || "once",
          );
          return send(200, { ok: true });
        }
        if (endpoint === "/api/credential" && method === "POST")
          return send(200, await runtime.submitCredential(body));
        if (endpoint === "/api/reconcile" && method === "POST") {
          runtime.resolveUncertain(body.taskId, body.retry, body.result);
          return send(200, { ok: true });
        }
        if (endpoint === "/api/model-test" && method === "POST") {
          let bot;
          if (body.profileId) {
            const model = runtime.modelConnections
              .agentCandidates()
              .find((p) => p.id === body.profileId);
            if (
              !model ||
              !runtime.modelConnections
                .publicList()
                .some((c) => c.id === model.connectionId && c.configured)
            )
              throw new Error("共享模型或凭据不可用。");
            bot = {
              ...model.config,
              id: "shared-model-test",
              name: "共享模型连接测试",
              outputMode: "custom",
              maxOutputTokens: 128,
            };
          } else {
            bot = runtime.store.get("bots", body.botId);
            if (!bot) throw new Error("Bot 不存在");
          }
          const result = await complete(
            bot,
            [
              {
                role: "user",
                content: "这是一次连接测试。请只回复“连接成功”。",
              },
            ],
            [],
            runtime.vault.get(modelKeyId(bot)),
            AbortSignal.timeout(30000),
            (usage) => runtime.usage.record(bot, null, usage),
          );
          return send(200, {
            ok: true,
            message: result.content,
            note:
              result._finishReason || !result.content
                ? "接口已响应，但本次测试没有收到完整文本。请检查模型的思考设置和输出额度。"
                : "聊天连接测试通过。工具调用能力将在实际任务中验证。",
          });
        }
        if (endpoint === "/api/web-test" && method === "POST") {
          const bot = runtime.store.get("bots", body.botId);
          if (!bot || bot.webProvider !== "deepseek")
            throw new Error("请先保存 DeepSeek 网络服务配置");
          const result = await deepSeekWeb(
            "search",
            { query: "DeepSeek 官方 API 文档", count: 1, need_content: false },
            { bot, runtime, signal: AbortSignal.timeout(30000) },
          );
          return send(200, {
            ok: true,
            count: result.results.length,
            note: "DeepSeek 搜索连接成功；本次测试产生一次搜索请求，是否计费以服务商规则为准。",
          });
        }
        const kind = endpoint.slice("/api/".length);
        if (endpoint === "/api/media-connections" && method === "POST")
          return send(200, runtime.media.save(body));
        if (
          endpoint.startsWith("/api/media-connections/") &&
          method === "DELETE"
        ) {
          runtime.media.remove(
            endpoint.slice("/api/media-connections/".length),
          );
          return send(200, { ok: true });
        }
        if (endpoint === "/api/media-job-control" && method === "POST")
          return send(200, await runtime.media.control(body.id, body.action));
        if (["memories", "skills"].includes(kind) && method === "POST")
          return send(200, runtime.knowledge.saveUser(kind, body));
        if (
          ["memories", "skills", "schedules"].some((k) =>
            endpoint.startsWith(`/api/${k}/`),
          ) &&
          method === "DELETE"
        ) {
          const [, , recordKind, key] = endpoint.split("/");
          const old = runtime.store.get(recordKind, key);
          if (old && recordKind !== "schedules")
            runtime.store.put("versions", {
              id: id("version_"),
              kind: recordKind,
              recordId: key,
              snapshot: old,
              createdAt: now(),
            });
          if (recordKind === "schedules")
            runtime.store.transaction(() => {
              deleteScheduleRecords(runtime.store, [key]);
              runtime.vault.forgetKeys((entry) => entry === webhookKeyId(key));
            });
          else runtime.store.delete(recordKind, key);
          runtime.changed();
          return send(200, { ok: true });
        }
        if (endpoint === "/api/versions" && method === "POST")
          return send(
            200,
            runtime.store
              .all("versions")
              .filter((v) => v.recordId === body.id)
              .reverse(),
          );
        if (endpoint === "/api/restore-version" && method === "POST")
          return send(200, runtime.knowledge.restoreVersion(body.id));
        const scheduleToggle = endpoint.match(
          /^\/api\/schedules\/([a-zA-Z0-9_:-]+)\/toggle$/,
        );
        if (scheduleToggle && method === "POST")
          return send(
            200,
            setScheduleEnabled(runtime, scheduleToggle[1], body.enabled),
          );
        const webhookConfig = endpoint.match(
          /^\/api\/schedules\/([a-zA-Z0-9_:-]+)\/webhook-key$/,
        );
        if (webhookConfig && method === "POST") {
          const schedule = runtime.store.get("schedules", webhookConfig[1]);
          if (schedule?.kind !== "webhook") throw new Error("事件计划不存在");
          const key = randomBytes(32).toString("hex");
          runtime.store.transaction(() => {
            runtime.vault.set(webhookKeyId(schedule.id), key);
            runtime.store.patch("schedules", schedule.id, {
              webhookConfigured: true,
              webhookKeyCreatedAt: now(),
              lastEventAt: null,
            });
          });
          runtime.changed();
          // This authenticated UI-only endpoint returns a new secret once.
          // Model tools/state never receive it. Old keys stop working at once.
          response.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          return response.end(
            JSON.stringify({
              url: `${ownOrigin}/api/triggers/${schedule.id}`,
              key,
            }),
          );
        }
        if (endpoint === "/api/schedules" && method === "POST") {
          if (!body.prompt?.trim()) throw new Error("请填写要自动执行的目标");
          if (
            !runtime.store.get("bots", body.botId || "") &&
            !body.conversationId?.startsWith("group:")
          )
            throw new Error("请选择执行者");
          if (
            body.conversationId?.startsWith("group:") &&
            !runtime.store.get("groups", body.conversationId.slice(6))
          )
            throw new Error("群组不存在");
          validateSchedule(body);
          const previous = body.id
            ? runtime.store.get("schedules", body.id)
            : null;
          const item = {
            id: body.id || id("schedule_"),
            name: body.name || "自动任务",
            botId: body.botId || null,
            conversationId: body.conversationId,
            scopeConversationId:
              previous && previous.conversationId === body.conversationId
                ? scheduleScope(runtime, previous)
                : body.conversationId || `bot:${body.botId}`,
            creationTaskId: previous?.creationTaskId,
            kind: body.kind,
            weekdays: body.weekdays,
            at: body.at,
            time: body.time,
            minutes: Math.max(1, Number(body.minutes) || 60),
            windowStart: body.windowStart || undefined,
            windowEnd: body.windowEnd || undefined,
            timeZone: body.timeZone || "Asia/Shanghai",
            prompt: body.prompt,
            siteOrigin: siteOrigin(
              body.siteOrigin ??
                runtime.store.get(
                  "groups",
                  body.conversationId?.startsWith("group:")
                    ? body.conversationId.slice(6)
                    : "",
                )?.siteOrigin,
            ),
            enabled: body.enabled !== false,
            createdAt: previous?.createdAt || now(),
            lastRunAt: previous?.lastRunAt,
            lastTaskId: previous?.lastTaskId,
            webhookConfigured:
              (previous?.kind === body.kind && previous?.webhookConfigured) ||
              false,
            webhookKeyCreatedAt:
              previous?.kind === body.kind
                ? previous?.webhookKeyCreatedAt
                : null,
            lastEventAt:
              previous?.kind === body.kind ? previous?.lastEventAt : null,
            completedAt:
              body.kind === "once" && body.enabled === false
                ? previous?.completedAt
                : null,
          };
          item.nextRunAt = nextSchedule(item);
          if (item.enabled) assertScheduleGroupActive(runtime, item);
          if (item.kind === "once" && item.enabled && !item.nextRunAt)
            throw new Error("一次性计划的执行时间必须在未来。");
          runtime.store.transaction(() => {
            if (previous && previous.kind !== item.kind)
              runtime.vault.forgetKeys((key) => key === webhookKeyId(item.id));
            runtime.store.put("schedules", item);
          });
          runtime.changed();
          return send(200, item);
        }
        if (endpoint === "/api/workspace" && method === "POST")
          return send(200, await runtime.setWorkspace(body.path));
        if (endpoint === "/api/settings" && method === "POST") {
          const existing = runtime.store.get("settings", "global");
          if (
            body.completionSound !== undefined &&
            typeof body.completionSound !== "boolean"
          )
            throw new Error("完成提示音开关无效。");
          if (
            body.completionVolume !== undefined &&
            (!Number.isFinite(body.completionVolume) ||
              body.completionVolume < 0 ||
              body.completionVolume > 1)
          )
            throw new Error("提示音音量应在 0 到 1 之间。");
          if (
            body.progressDisplay !== undefined &&
            !["compact", "hidden"].includes(body.progressDisplay)
          )
            throw new Error("工作进度显示选项无效。");
          if (
            body.operationPolicy !== undefined &&
            !validOperationPolicy(body.operationPolicy)
          )
            throw new Error("请选择有效的操作授权模式。");
          if (
            body.ocrLanguage !== undefined &&
            !["zh-en", "zh-hant-en", "en"].includes(body.ocrLanguage)
          )
            throw new Error("OCR 语言选项无效。");
          runtime.store.put("settings", {
            ...existing,
            completionSound:
              body.completionSound ?? existing.completionSound ?? true,
            completionVolume:
              body.completionVolume ?? existing.completionVolume ?? 0.35,
            allowLocalNetwork:
              body.allowLocalNetwork === undefined
                ? existing.allowLocalNetwork
                : body.allowLocalNetwork === true,
            ocrLanguage: body.ocrLanguage ?? existing.ocrLanguage ?? "zh-en",
            progressDisplay:
              body.progressDisplay ?? existing.progressDisplay ?? "compact",
            ...(body.operationPolicy === undefined
              ? {}
              : { operationPolicy: body.operationPolicy }),
          });
          runtime.changed();
          return send(200, { ok: true });
        }
        if (
          endpoint === "/api/notifications/claim-completion" &&
          method === "POST"
        )
          return send(200, claimCompletionCue(runtime.store));
        if (endpoint === "/api/connections" && method === "POST") {
          const originUrl = new URL(body.origin);
          if (originUrl.protocol !== "https:")
            throw new Error("连接凭据仅支持 HTTPS 站点");
          const key = body.id || id("connection_");
          const previous = runtime.store.get("connections", key);
          if (previous && previous.origin !== originUrl.origin && !body.secret)
            throw new Error(
              "网站地址已变化，请重新填写该网站的连接密钥；原网站密钥不会沿用。",
            );
          const item = runtime.store.transaction(() => {
            if (body.secret)
              runtime.vault.set(`connection:${key}`, body.secret);
            if (!runtime.vault.has(`connection:${key}`))
              throw new Error("请填写连接密钥");
            return runtime.store.put("connections", {
              id: key,
              name: body.name,
              origin: originUrl.origin,
              botIds: (body.botIds || []).filter((b) =>
                runtime.store.get("bots", b),
              ),
              header: body.header || "Authorization",
              prefix: body.prefix ?? "Bearer ",
            });
          });
          runtime.changed();
          return send(200, item);
        }
        return send(404, { error: "接口不存在" });
      }
      let relative =
        decodeURIComponent(url.pathname).replace(/^\/+/, "") || "index.html";
      if (relative.includes("..") || relative.includes("\\"))
        return send(404, { error: "页面不存在" });
      let file = path.join(root, "dist", relative);
      try {
        await fs.access(file);
      } catch {
        file = path.join(root, "dist", "index.html");
      }
      const content = await fs.readFile(file);
      response.writeHead(200, {
        "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
      });
      response.end(content);
    } catch (error) {
      if (!response.headersSent) send(400, { error: error.message });
      else response.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  runtime.controlOrigins = new Set([
    `http://127.0.0.1:${server.address().port}`,
    `http://localhost:${server.address().port}`,
    ...(publicOrigin ? [publicOrigin] : []),
  ]);
  runtime.controlPorts = new Set([server.address().port]);
  return {
    server,
    token,
    url: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      execution?.close();
      runtime.off("change", broadcast);
      for (const client of clients) client.end();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
