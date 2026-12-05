import path from "node:path";
import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileTarget, containedPath } from "./file-access.mjs";
import { sameDirectory } from "./workspace.mjs";
import { observeBrowserPage } from "./browser-observation.mjs";

const mime = {
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};
const base = "https://workspace-preview.invalid";
const policy =
  "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
function safeRelative(input) {
  if (typeof input === "string") input = input.replace(/^(?:\.[\\/])+/, "");
  if (
    typeof input !== "string" ||
    input.length > 1024 ||
    /[\x00-\x1f:%?#]/.test(input) ||
    input.split(/[\\/]/).some((p) => !p || p.startsWith("."))
  )
    throw new Error("请选择工作区项目内的相对文件路径。");
  return input.replaceAll("\\", "/");
}

async function openPreview(runtime, input, width, guard, validateFile) {
  guard();
  const scope = {
    workspace: runtime.workspace,
    store: runtime.store,
    vault: runtime.vault,
  };
  const relative = safeRelative(input);
  if (!/\.html?$/i.test(relative))
    throw new Error("入口必须是本地 .html 或 .htm 文件。");
  const root = await fs.realpath(scope.workspace);
  const resolveFile = async (name) => {
    const { target, inside } = await fileTarget(scope, name);
    // Do not follow junctions or links to a sibling project, even inside the workspace.
    if (!inside || !sameDirectory(target, path.join(root, name)))
      throw new Error("预览不能访问通过链接重定向的文件。");
    return target;
  };
  await resolveFile(relative);
  const directory = path.posix.dirname(relative);
  const { chromium } = await import("playwright");
  let browser, lastError;
  for (const channel of ["msedge", "chrome", undefined]) {
    try {
      browser = await chromium.launch({
        headless: true,
        chromiumSandbox: true,
        ...(channel ? { channel } : {}),
        args: [
          "--disable-background-networking",
          "--disable-extensions",
          "--host-resolver-rules=MAP * ~NOTFOUND",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        ],
      });
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!browser) throw lastError;
  try {
    const viewport = {
      width: Math.max(320, Math.min(1600, Math.round(Number(width)) || 1100)),
      height: 760,
    };
    const context = await browser.newContext({
      viewport,
      offline: true,
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    await context.addInitScript(() => {
      for (const key of [
        "RTCPeerConnection",
        "webkitRTCPeerConnection",
        "WebTransport",
        "Worker",
        "SharedWorker",
        "showOpenFilePicker",
        "showDirectoryPicker",
        "showSaveFilePicker",
      ])
        Object.defineProperty(window, key, {
          value: undefined,
          configurable: false,
        });
    });
    await context.routeWebSocket("**/*", (socket) => socket.close());
    const page = await context.newPage(),
      blocked = new Set();
    page.setDefaultTimeout(3000);
    page.on("dialog", (dialog) => void dialog.dismiss().catch(() => {}));
    context.on("page", (other) => {
      if (other !== page) void other.close().catch(() => {});
    });
    let served = 0;
    await context.route("**/*", async (route) => {
      const req = route.request();
      try {
        guard();
        const url = new URL(req.url());
        if (
          url.origin !== base ||
          req.method() !== "GET" ||
          req.frame() !== page.mainFrame()
        )
          throw new Error("已阻止外部或写入请求");
        const name = safeRelative(decodeURIComponent(url.pathname.slice(1)));
        const type = mime[path.extname(name).toLowerCase()];
        if (!type || (req.isNavigationRequest() && type !== "text/html"))
          throw new Error("不支持此资源类型");
        const file = path.posix.join(directory, name);
        const target = await resolveFile(file);
        if (!containedPath(path.resolve(root, directory), target))
          throw new Error("资源超出项目目录");
        const handle = await fs.open(target, "r");
        let body;
        try {
          const stat = await handle.stat();
          if (
            !stat.isFile() ||
            stat.nlink > 1 ||
            stat.size > 5_000_000 ||
            served + stat.size > 32_000_000
          )
            throw new Error("资源不是普通的独立文件或超过预览大小限制");
          served += stat.size;
          body = Buffer.alloc(stat.size);
          let read = 0;
          while (read < stat.size) {
            const { bytesRead } = await handle.read(
              body,
              read,
              stat.size - read,
              read,
            );
            if (!bytesRead) throw new Error("预览期间文件已变化");
            read += bytesRead;
          }
          const current = await fs.stat(await resolveFile(file));
          if (
            current.dev !== stat.dev ||
            current.ino !== stat.ino ||
            current.size !== body.length ||
            current.mtimeMs !== stat.mtimeMs ||
            current.nlink > 1
          )
            throw new Error("预览期间文件已变化");
        } finally {
          await handle.close();
        }
        guard();
        validateFile?.(file, target, body);
        await route.fulfill({
          status: 200,
          contentType: type,
          body,
          headers: {
            "Content-Security-Policy": policy,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        });
      } catch (e) {
        if (blocked.size < 6)
          blocked.add(String(e.code || e.message).slice(0, 120));
        await route.abort().catch(() => {});
      }
    });
    guard();
    await page.goto(
      base + "/" + encodeURIComponent(path.posix.basename(relative)),
      { waitUntil: "load", timeout: 9000 },
    );
    guard();
    return { browser, page, viewport, blocked };
  } catch (e) {
    await browser.close();
    throw e;
  }
}

export class HtmlPreviews {
  constructor(runtime) {
    this.runtime = runtime;
    this.sessions = new Map();
    this.running = 0;
  }
  async open(input, width, guard, validateFile) {
    if (this.running >= 4)
      throw new Error("已有四个 HTML 预览正在运行，请先关闭一个或稍后重试。");
    this.running++;
    try {
      const session = await openPreview(
        this.runtime,
        input,
        width,
        guard,
        validateFile,
      );
      session.browser.once("disconnected", () => {
        this.running--;
      });
      return session;
    } catch (e) {
      this.running--;
      throw e;
    }
  }
  async inspect(args, ctx) {
    const guard = () => {
      ctx.checkpoint?.(true);
      if (
        ctx.signal.aborted ||
        this.runtime.closed ||
        this.runtime.browserPreviewBlocked()
      )
        throw new Error("预览已中断或正在安全输入");
    };
    const session = await this.open(
      args.path,
      args.width,
      guard,
      (file, target, bytes) =>
        this.runtime.validateDeliveryBytes(ctx.task, file, target, bytes),
    );
    const stop = () => {
      void session.browser.close().catch(() => {});
    };
    ctx.signal.addEventListener("abort", stop, { once: true });
    const deadline = setTimeout(stop, 30_000).unref();
    try {
      const page = session.page;
      for (const action of args.actions || []) {
        guard();
        if (action.kind === "reload") {
          await page.reload({ timeout: 9000 });
          continue;
        }
        const control = page.locator(action.target);
        if (action.kind === "click") await control.click({ timeout: 3000 });
        if (action.kind === "fill") await control.fill(action.value || "");
        if (action.kind === "press") await control.press(action.value);
      }
      guard();
      if (new URL(page.url()).origin !== base)
        throw new Error("页面已离开本地预览。");
      const state = await page.evaluate(observeBrowserPage, {
        includeElements: true,
      });
      const metrics = await page.evaluate(() => ({
        width: innerWidth,
        documentWidth: document.documentElement.scrollWidth,
      }));
      return {
        path: args.path,
        title: await page.title(),
        ...metrics,
        text: state.text?.slice(0, 2000),
        elements: state.elements?.slice(0, 24).map((e) => ({
          selector: e.selector,
          name: e.name,
          text: e.text?.slice(0, 80),
          visible: e.visible,
        })),
        blockedResources: [...session.blocked],
        completedActions: args.actions?.length || 0,
      };
    } finally {
      ctx.signal.removeEventListener("abort", stop);
      clearTimeout(deadline);
      await session.browser.close();
    }
  }
  async user(action, args) {
    const rt = this.runtime,
      space = rt.store.get("botWorkspaces", args.workspaceId || "");
    if (!space) throw new Error("请选择有效的 Bot 工作区。");
    const binding = rt.botWorkspaces.binding(space.ownerBotId);
    const guard = () => {
      const current = rt.botWorkspaces.binding(space.ownerBotId);
      if (
        rt.closed ||
        current.botWorkspaceId !== space.id ||
        !sameDirectory(binding.workspace, current.workspace) ||
        rt.browserPreviewBlocked()
      )
        throw new Error("工作区已变化或正在安全输入，预览暂时不可用。");
    };
    if (action === "list") {
      guard();
      const files = [],
        folders = [""];
      let visited = 0;
      for (const folder of folders) {
        guard();
        const directory = path.join(binding.workspace, folder);
        if (!sameDirectory(await fs.realpath(directory), directory)) continue;
        for await (const item of await fs.opendir(directory)) {
          if (++visited > 600 || files.length >= 80)
            return { files, truncated: true };
          if (
            item.name.startsWith(".") ||
            item.name === "node_modules" ||
            item.isSymbolicLink()
          )
            continue;
          const name = path.posix.join(folder, item.name);
          if (item.isDirectory() && name.split("/").length <= 4)
            folders.push(name);
          else if (item.isFile() && /\.html?$/i.test(item.name))
            files.push(name);
        }
      }
      guard();
      return { files, truncated: false };
    }
    let key = args.previewId,
      session;
    if (action === "open") {
      session = await rt.botWorkspaces.runConversation(
        "bot:" + space.ownerBotId,
        () => this.open(args.path, args.width, guard),
      );
      key = randomUUID();
      session.workspaceId = space.id;
      session.directory = binding.workspace;
      this.sessions.set(key, session);
    } else {
      session = this.sessions.get(key);
      if (
        !session ||
        session.workspaceId !== space.id ||
        !sameDirectory(session.directory, binding.workspace)
      )
        throw new Error("预览已关闭，请重新打开。");
    }
    const close = async () => {
      clearTimeout(session.timer);
      this.sessions.delete(key);
      await session.browser.close();
    };
    if (action === "close") {
      await close();
      return { closed: true };
    }
    clearTimeout(session.timer);
    session.timer = setTimeout(
      () => void close().catch(() => {}),
      180000,
    ).unref();
    try {
      guard();
      if (action === "click") {
        if (
          ![args.x, args.y].every(Number.isFinite) ||
          args.x < 0 ||
          args.y < 0 ||
          args.x >= session.viewport.width ||
          args.y >= session.viewport.height
        )
          throw new Error("预览位置无效。");
        await session.page.mouse.click(args.x, args.y);
      } else if (action === "input") {
        if (typeof args.text !== "string" || args.text.length > 2000)
          throw new Error("输入内容过长。");
        await session.page.keyboard.insertText(args.text);
      } else if (action === "scroll") {
        if (!Number.isFinite(args.delta)) throw new Error("滚动距离无效。");
        await session.page.evaluate(
          (d) => window.scrollBy({ top: d, behavior: "instant" }),
          Math.max(-760, Math.min(760, args.delta)),
        );
      } else if (action === "reload")
        await session.page.reload({ timeout: 9000 });
      else if (action !== "open") throw new Error("未知预览操作。");
      if (new URL(session.page.url()).origin !== base)
        throw new Error("页面已离开本地预览。");
      const image = await session.page.screenshot({
        type: "jpeg",
        quality: 75,
        timeout: 5000,
        mask: [
          session.page.locator("input[type=password],[data-xiaoyi-private]"),
        ],
      });
      guard();
      return {
        previewId: key,
        ...session.viewport,
        image: "data:image/jpeg;base64," + image.toString("base64"),
      };
    } catch (e) {
      await close();
      throw e;
    }
  }
  async close() {
    await Promise.allSettled(
      [...this.sessions.values()].map((s) => {
        clearTimeout(s.timer);
        return s.browser.close();
      }),
    );
    this.sessions.clear();
  }
}
