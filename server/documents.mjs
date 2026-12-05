import path from "node:path";
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { imageMime } from "./image-format.mjs";
import {
  DOCUMENT_EXTENSIONS,
  LEGACY_DOCUMENT_EXTENSIONS,
} from "../shared/documents.mjs";

const PARSER_VERSION = 2;
export function documentFormat(name, buffer) {
  if (imageMime(buffer)) return "image";
  // A real PDF may have a short prefix before its header.
  if (buffer.subarray(0, 1024).includes(Buffer.from("%PDF-"))) return "pdf";
  const extension = path.extname(name).slice(1).toLowerCase();
  return [...DOCUMENT_EXTENSIONS, ...LEGACY_DOCUMENT_EXTENSIONS].includes(
    extension,
  )
    ? extension
    : null;
}

export function extractionSummary(result) {
  if (!result) return undefined;
  const {
    status,
    format,
    characters,
    pages,
    sheets,
    slides,
    warnings,
    ocr,
    ocrPages,
    confidence,
  } = result;
  return {
    status,
    format,
    characters,
    pages,
    sheets,
    slides,
    warnings,
    ocr,
    ocrPages,
    confidence,
  };
}

// Parsing runs off the executor thread, with bounded input, memory and time.
// Cache entries are local to app data; file bytes are hashed again on every read.
export class DocumentReader {
  constructor(store, { timeoutMs } = {}) {
    this.store = store;
    this.timeoutMs = timeoutMs;
    this.active = 0;
    this.queue = [];
    this.shutdown = new AbortController();
    this.jobs = new Set();
  }
  async slot(signal) {
    signal.throwIfAborted();
    if (this.active < 2) {
      this.active++;
      return;
    }
    if (this.queue.length >= 6) throw new Error("文档解析繁忙，请稍后重试。");
    await new Promise((resolve, reject) => {
      const entry = {
        resolve: () => {
          signal.removeEventListener("abort", abort);
          resolve();
        },
      };
      const abort = () => {
        this.queue = this.queue.filter((item) => item !== entry);
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      this.queue.push(entry);
    });
  }
  release() {
    const next = this.queue.shift();
    if (next) next.resolve();
    else this.active--;
  }
  read(name, buffer, signal, options = {}) {
    const job = this.parse(name, buffer, signal, options);
    this.jobs.add(job);
    job.then(
      () => this.jobs.delete(job),
      () => this.jobs.delete(job),
    );
    return job;
  }
  forget(sourceSha256, format) {
    if (format)
      for (const language of ["zh-en", "zh-hant-en", "en"])
        for (const mode of ["ocr", "text"])
          this.store.delete(
            "documentTexts",
            `${PARSER_VERSION}:${language}:${mode}:${format}:${sourceSha256}`,
          );
  }
  async parse(name, buffer, signal, { ocr = true, onProgress } = {}) {
    const language =
      this.store.get("settings", "global")?.ocrLanguage || "zh-en";
    const format = documentFormat(name, buffer);
    if (!format) return null;
    const sourceSha256 = createHash("sha256").update(buffer).digest("hex");
    const base = {
      format,
      sourceSha256,
      characters: 0,
      text: "",
      warnings: [],
    };
    if (format === "image" && !ocr)
      return {
        ...base,
        status: "blocked",
        warnings: [
          "安全输入保护已开启，暂不识别图片文字。退出并重新启动执行器后可恢复。",
        ],
      };
    if (LEGACY_DOCUMENT_EXTENSIONS.includes(format))
      return {
        ...base,
        status: "unsupported",
        warnings: [
          `旧版 .${format} 暂不支持正文解析，请另存为 .${format}x 或 PDF 后上传。`,
        ],
      };
    if (buffer.length > 10_000_000)
      return {
        ...base,
        status: "error",
        warnings: ["文件超过 10 MB，请拆分后上传。"],
      };
    const combined = AbortSignal.any([
      this.shutdown.signal,
      ...(signal ? [signal] : []),
    ]);
    combined.throwIfAborted();
    const cacheId = `${PARSER_VERSION}:${language}:${ocr ? "ocr" : "text"}:${format}:${sourceSha256}`;
    const cached = this.store.get("documentTexts", cacheId);
    if (cached) {
      if (
        Date.now() - Date.parse(cached.lastUsedAt || cached.updatedAt || 0) >
        86400000
      )
        this.store.patch("documentTexts", cacheId, {
          lastUsedAt: new Date().toISOString(),
        });
      return cached;
    }
    await this.slot(combined);
    try {
      combined.throwIfAborted();
      const result = await this.worker(buffer, format, combined, {
        ocr,
        onProgress,
        language,
      });
      combined.throwIfAborted();
      const parsed = { ...base, ...result, id: cacheId };
      // Transient failures (timeout, worker crash) must remain retryable.
      if (!result.retryable) this.store.put("documentTexts", parsed);
      return parsed;
    } finally {
      this.release();
    }
  }
  worker(buffer, format, signal, { ocr, onProgress, language } = {}) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(
        new URL("./document-worker.mjs", import.meta.url),
        {
          workerData: { bytes: buffer, format, ocr, language },
          resourceLimits: {
            maxOldGenerationSizeMb: 256,
            maxYoungGenerationSizeMb: 32,
            stackSizeMb: 4,
          },
          stdout: true,
          stderr: true,
          execArgv: [],
        },
      );
      // Third-party parser diagnostics may include document text. Never log them.
      worker.stdout.resume();
      worker.stderr.resume();
      let settled = false;
      const finish = async (result, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        await worker.terminate().catch(() => {});
        if (error) reject(error);
        else resolve(result);
      };
      const abort = () => finish(null, signal.reason);
      const timeout =
        this.timeoutMs ??
        (["pdf", "image"].includes(format) ? 180_000 : 30_000);
      const timer = setTimeout(
        () =>
          finish({
            status: "error",
            warnings: [
              `解析超过 ${Math.round(timeout / 1000)} 秒，已停止。请拆分文档后重试。`,
            ],
            retryable: true,
          }),
        timeout,
      );
      signal.addEventListener("abort", abort, { once: true });
      worker.on("message", (result) => {
        if (result.type === "progress") onProgress?.(result.progress);
        else finish(result);
      });
      worker.once("error", () =>
        finish({
          status: "error",
          warnings: [
            "文档解析未完成，可能超出内存限制或格式异常。请拆分文档后重试。",
          ],
          retryable: true,
        }),
      );
      worker.once("exit", () =>
        finish({
          status: "error",
          warnings: ["文档解析被中断，请重试。"],
          retryable: true,
        }),
      );
      if (signal.aborted) abort();
    });
  }
  async close() {
    this.shutdown.abort();
    await Promise.allSettled([...this.jobs]);
  }
}
