import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  EXECUTION_PROTOCOL,
  executionOrigin,
  validateCloudToken,
} from "../shared/execution.mjs";
import { MAX_FILE_BYTES } from "../shared/attachments.mjs";

// This configuration belongs to the local client, never to the selected server.
// Every request carries an epoch, so an old form cannot write into a new environment.
export class ExecutionClient {
  constructor(runtime) {
    this.runtime = runtime;
    this.store = runtime.store;
    this.vault = runtime.vault;
    this.proxies = new Set();
    if (!this.store.get("execution", "client"))
      this.store.put("execution", {
        id: "client",
        mode: "local",
        epoch: randomUUID(),
        revision: randomUUID(),
        name: "我的服务器",
        url: "",
      });
  }
  config() {
    return this.store.get("execution", "client");
  }
  public() {
    const { mode, epoch, revision, name, url, checkedAt, serverVersion } =
      this.config();
    return {
      mode,
      epoch,
      revision,
      name,
      url,
      checkedAt,
      serverVersion,
      hasKey: this.vault.has("execution:cloud"),
      localActive: this.runtime.active.size,
      localSchedules: this.store.all("schedules").filter((s) => s.enabled)
        .length,
    };
  }
  save(input) {
    if (this.config().mode !== "local")
      throw new Error("请先切回本地运行，再修改服务器配置。");
    const url = input.url?.trim() ? executionOrigin(input.url) : "";
    const name = String(input.name || "我的服务器").trim();
    if (!name || name.length > 60)
      throw new Error("服务器名称应为 1–60 个字符。");
    if (input.key) validateCloudToken(input.key);
    const old = this.config();
    // Never forward an old server's credential to a newly entered address.
    this.store.transaction(() => {
      if (url !== old.url || input.clearKey || input.key)
        this.vault.set("execution:cloud", input.key || "");
      this.store.patch("execution", "client", {
        name,
        url,
        revision: randomUUID(),
        checkedAt: null,
        serverVersion: null,
      });
    });
    return this.public();
  }
  async test() {
    const config = this.config();
    if (!config.url || !this.vault.has("execution:cloud"))
      throw new Error(
        "服务器尚未配置。可以先保留本地运行，以后填写地址和连接密钥。",
      );
    let response;
    try {
      response = await fetch(`${config.url}/api/health`, {
        headers: {
          Authorization: `Bearer ${this.vault.get("execution:cloud")}`,
        },
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new Error(
        "无法连接服务器，请检查地址、证书和网络。本地运行不受影响。",
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        response.status === 401
          ? "服务器拒绝了连接密钥。"
          : `服务器连接测试失败（HTTP ${response.status}），不会跟随重定向。`,
      );
    }
    const bytes = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 16384) throw new Error("服务器握手响应过大。");
      bytes.push(chunk);
    }
    let info;
    try {
      info = JSON.parse(Buffer.concat(bytes).toString());
    } catch {
      throw new Error("地址没有返回小易 Bot 执行器信息。");
    }
    if (
      info.kind !== "xiaoyi-executor" ||
      info.mode !== "cloud" ||
      info.protocol !== EXECUTION_PROTOCOL
    )
      throw new Error("服务器类型或协议不兼容，请使用配套的云端执行器。");
    if (this.config().revision !== config.revision)
      throw new Error("测试期间服务器配置已变化，请重新测试。");
    this.store.patch("execution", "client", {
      checkedAt: new Date().toISOString(),
      serverVersion: info.version,
    });
    return {
      ...this.public(),
      note: "连接成功，尚未移动任何 Bot、文件或任务。",
    };
  }
  async select(mode) {
    if (!["local", "cloud"].includes(mode)) throw new Error("运行模式无效。");
    const before = this.config();
    if (mode === "cloud") await this.test();
    if (
      this.config().epoch !== before.epoch ||
      this.config().revision !== before.revision
    )
      throw new Error("运行环境已变化，请重新选择。");
    this.store.patch("execution", "client", { mode, epoch: randomUUID() });
    this.runtime.changed();
    for (const pending of this.proxies)
      if (pending.stream) pending.controller.abort();
    return this.public();
  }
  async proxy(request, response, endpoint, query, config) {
    if (
      !/^[a-z][a-z0-9-]*(?:\/[A-Za-z0-9_.:-]+)*$/.test(endpoint) ||
      endpoint.split("/").some((part) => part === "." || part === "..") ||
      /^(bootstrap|execution|run)(\/|$)/.test(endpoint)
    )
      throw new Error("无效的云端接口。");
    const controller = new AbortController();
    const pending = { controller, stream: endpoint === "events" };
    this.proxies.add(pending);
    const close = () => controller.abort();
    response.on("close", close);
    try {
      const parts = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_FILE_BYTES + 16384) throw new Error("请求内容过大。");
        parts.push(chunk);
      }
      // Capture address and credential together. No later selection can reroute this request.
      const current = this.config();
      if (
        current.epoch !== config.epoch ||
        current.revision !== config.revision ||
        current.url !== config.url
      )
        throw new Error("运行环境已切换，请刷新后操作。");
      const key = this.vault.get("execution:cloud");
      const target = new URL(`/api/${endpoint}`, config.url);
      target.search = query.toString();
      target.searchParams.delete("token");
      const upstream = await fetch(target, {
        method: request.method,
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${key}`,
          ...(request.headers["content-type"]
            ? { "Content-Type": request.headers["content-type"] }
            : {}),
          ...(request.headers.range ? { Range: request.headers.range } : {}),
        },
        ...(parts.length ? { body: Buffer.concat(parts) } : {}),
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(endpoint === "events" ? 300000 : 180000),
        ]),
      });
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel();
        throw new Error("服务器返回重定向，已阻止转发连接密钥。");
      }
      if (upstream.status === 401) {
        await upstream.body?.cancel();
        throw new Error("云端连接密钥已失效，请切回本地并更新服务器配置。");
      }
      const headers = {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      };
      for (const name of [
        "content-type",
        "content-length",
        "content-disposition",
        "content-range",
        "accept-ranges",
      ])
        if (upstream.headers.has(name))
          headers[name] = upstream.headers.get(name);
      // Streaming artifacts must not become executable HTML on the local origin.
      const type = (upstream.headers.get("content-type") || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      if (/^(artifact|attachment)\//.test(endpoint)) {
        if (
          ![
            "image/png",
            "image/jpeg",
            "image/webp",
            "application/pdf",
            "video/mp4",
            "text/plain",
          ].includes(type)
        ) {
          headers["content-type"] = "application/octet-stream";
          headers["content-disposition"] = "attachment";
        }
        headers["Content-Security-Policy"] = "sandbox; default-src 'none'";
      } else if (
        type !==
        (endpoint === "events" ? "text/event-stream" : "application/json")
      ) {
        await upstream.body?.cancel();
        throw new Error("服务器返回了不支持的接口内容类型。");
      }
      response.writeHead(upstream.status, headers);
      if (upstream.body)
        await pipeline(Readable.fromWeb(upstream.body), response);
      else response.end();
    } catch (error) {
      if (!response.headersSent && !response.destroyed) {
        response.writeHead(502, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        response.end(
          JSON.stringify({
            error: this.vault.redact(
              `云端请求未能确认：${error.message}。不会自动重试或改在本地执行；已提交的任务请重连后核对。`,
            ),
          }),
        );
      } else response.destroy();
    } finally {
      this.proxies.delete(pending);
      response.off("close", close);
    }
  }
  close() {
    for (const pending of this.proxies) pending.controller.abort();
  }
}
