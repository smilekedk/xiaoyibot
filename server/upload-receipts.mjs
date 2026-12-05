import { createHash } from "node:crypto";
import { now } from "./store.mjs";
import { mediaRecordForUrl } from "./browser-image-selection.mjs";
const key = (rootId, origin, sha256) =>
  `upload_${createHash("sha256")
    .update(JSON.stringify([rootId, origin, sha256]))
    .digest("hex")}`;
export function knownUpload(store, task, origin, sha256) {
  const receipt = store.get(
    "websiteUploads",
    key(task.rootId || task.id, origin, sha256),
  );
  return receipt?.confirmedAt && (receipt.url || receipt.filename)
    ? receipt
    : null;
}

export function knownUploadedRecord(store, task, receipt) {
  if (
    !receipt?.confirmedAt ||
    !receipt.url ||
    receipt.rootId !== (task.rootId || task.id) ||
    new URL(receipt.url).origin !== receipt.origin
  )
    return undefined;
  // Upgrade legacy upload receipts from this same task's already completed
  // read-only API calls. Do not issue a request, scan other tasks or expose raw
  // responses. Persist only IDs/labels when a later upload supplies them itself.
  for (const call of (store.recentCalls?.(task.id, 80) || []).toReversed()) {
    if (
      call.name !== "http_request" ||
      call.taskId !== task.id ||
      call.args?.method !== "GET" ||
      !(Date.parse(call.finishedAt) >= Date.parse(receipt.confirmedAt))
    )
      continue;
    try {
      const result =
        typeof call.result === "string" ? JSON.parse(call.result) : call.result;
      if (
        new URL(call.args.url).origin !== receipt.origin ||
        new URL(result.url).origin !== receipt.origin ||
        !Number.isInteger(result.status) ||
        result.status < 200 ||
        result.status >= 300 ||
        typeof result.text !== "string" ||
        result.text.length > 200000
      )
        continue;
      const record = mediaRecordForUrl(JSON.parse(result.text), receipt.url);
      if (record) return record;
    } catch {}
  }
  return receipt.mediaRecord;
}

// Task-owned upload evidence survives context compaction and executor restart.
// A successful upload is not evidence that a field already references it.
export function uploadedImageProgress(store, task) {
  const origin = task.knowledgeContext?.siteOrigin;
  if (!origin) return "";
  const receipts = store
    .all("websiteUploads")
    .filter(
      (u) =>
        u.rootId === (task.rootId || task.id) &&
        u.origin === origin &&
        u.confirmedAt &&
        /^[a-f0-9]{64}$/.test(u.sha256) &&
        (u.url || u.filename),
    );
  if (!receipts.length) return "";
  const latest = receipts
    .slice(-4)
    .map(({ sha256, url, filename, confirmedAt }) => ({
      sha256,
      url,
      filename,
      confirmedAt,
    }));
  return (
    "\n本任务已确认上传到当前网站的图片：" +
    JSON.stringify(latest) +
    "\n上传成功不等于各封面字段已绑定。打开实际媒体选择器，用 browser_select_uploaded_image 按 sha256 选择；支持图片卡片、下拉框，以及能用上传/同任务只读 API 回执同时核对记录 ID 和文字的表格。文字表格不一定有缩略图；工具明确说无法核对时，只需取得该图准确 URL 对应的媒体记录，不反复找图或重新上传。同名旧图不能替代，不新建重复媒体记录。\n"
  );
}
const fileName = (value) =>
  value &&
  typeof value === "object" &&
  !value.error &&
  value.success !== false &&
  typeof value.filename === "string" &&
  /^[a-zA-Z0-9_.-]{1,200}\.(png|jpe?g|webp|gif|avif)$/i.test(value.filename)
    ? value.filename
    : null;
function containsImage(value, encoded, depth = 0) {
  if (depth > 4) return false;
  if (typeof value === "string")
    return (
      value === encoded ||
      (/^data:image\/[a-z0-9.+-]+;base64,/i.test(value) &&
        value.slice(value.indexOf(",") + 1) === encoded)
    );
  return (
    value &&
    typeof value === "object" &&
    Object.values(value).some((v) => containsImage(v, encoded, depth + 1))
  );
}
function assetUrl(value, origin, depth = 0) {
  if (
    !value ||
    typeof value !== "object" ||
    depth > 3 ||
    value.error ||
    value.success === false
  )
    return null;
  for (const [k, v] of Object.entries(value)) {
    if (
      /^(url|path|src|location|imageUrl|image_url)$/i.test(k) &&
      typeof v === "string"
    ) {
      try {
        const url = new URL(v, origin);
        if (
          url.origin === origin &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          /\.(png|jpe?g|webp|gif|avif)$/i.test(url.pathname)
        )
          return url.href;
      } catch {}
    }
  }
  for (const v of Object.values(value)) {
    const url = assetUrl(v, origin, depth + 1);
    if (url) return url;
  }
  return null;
}
// Only an actual upload request containing the exact approved image bytes,
// followed by a successful response with an asset URL, can create a receipt.
// Choosing a file or a generic HTTP 200 is not an upload confirmation.
export function observeUploads(page, store, task) {
  const inputs = new Map(),
    matched = new WeakMap(),
    pending = new Set();
  page.on("request", (request) => {
    try {
      if (
        request.frame() !== page.mainFrame() ||
        !["POST", "PUT"].includes(request.method())
      )
        return;
      const origin = new URL(page.url()).origin;
      if (new URL(request.url()).origin !== origin) return;
      const type = request.headers()["content-type"] || "";
      if (!/^(multipart\/form-data|application\/json)\b/i.test(type)) return;
      const body = request.postDataBuffer();
      if (!body || body.length > 32 * 1024 * 1024) return;
      const json = /^application\/json/i.test(type)
        ? JSON.parse(body.toString("utf8"))
        : null;
      const candidates = [...inputs.values()].filter(
        (i) =>
          i.origin === origin &&
          Date.now() - i.at < 600000 &&
          (json
            ? containsImage(json, i.bytes.toString("base64"))
            : body.includes(i.bytes)),
      );
      if (candidates.length === 1)
        matched.set(request, {
          ...candidates[0],
          format: json ? "json" : "multipart",
        });
    } catch {}
  });
  page.on("requestfinished", (request) => {
    const input = matched.get(request);
    if (!input) return;
    const work = (async () => {
      const response = await request.response();
      if (!response || response.status() < 200 || response.status() >= 300)
        return;
      const bytes = await response.body();
      if (bytes.length > 100000) return;
      const result = JSON.parse(bytes.toString("utf8"));
      const url = assetUrl(result, input.origin),
        filename = fileName(result);
      if ((!url && !filename) || !store.db.isOpen) return;
      store.put("websiteUploads", {
        id: key(task.rootId, input.origin, input.sha256),
        rootId: task.rootId,
        taskId: task.id,
        botId: task.botId,
        origin: input.origin,
        sha256: input.sha256,
        path: input.path,
        url,
        filename,
        ...(url ? { mediaRecord: mediaRecordForUrl(result, url) } : {}),
        confirmedAt: now(),
        evidence: `matching_${input.format}_and_asset_response`,
      });
      inputs.delete(input.sha256);
    })()
      .catch(() => {})
      .finally(() => pending.delete(work));
    pending.add(work);
  });
  page.on("close", () => inputs.clear());
  return {
    snapshot() {
      const origin = new URL(page.url()).origin;
      return [
        ...[...inputs.values()]
          .filter((i) => i.origin === origin)
          .map((i) => ({
            sha256: i.sha256,
            status: "selected",
            note: "文件已选入，尚未取得网站上传成功回执；请提交上传。",
          })),
        ...store
          .all("websiteUploads")
          .filter((u) => u.rootId === task.rootId && u.origin === origin)
          .slice(-12)
          .map((u) => ({
            sha256: u.sha256,
            status: "confirmed",
            url: u.url,
            filename: u.filename,
            confirmedAt: u.confirmedAt,
            note: u.url
              ? "网站已确认上传，用 browser_select_uploaded_image 按哈希选中此图。"
              : "网站已确认上传；编辑页选项尚未出现此图，刷新选项即可，不要重新上传。",
          })),
      ];
    },
    track(upload, origin) {
      if (upload.bytes.length > 24 * 1024 * 1024) return;
      inputs.set(upload.sha256, {
        ...upload,
        path: upload.file,
        origin,
        at: Date.now(),
      });
      while (inputs.size > 3) inputs.delete(inputs.keys().next().value);
    },
    async flush() {
      await Promise.all([...pending]);
      if (!page.evaluate || !store.db.isOpen) return;
      const origin = new URL(page.url()).origin;
      const unresolved = store
        .all("websiteUploads")
        .filter(
          (u) =>
            u.rootId === task.rootId &&
            u.origin === origin &&
            !u.url &&
            u.filename,
        );
      if (!unresolved.length) return;
      // A returned filename is not a URL. Resolve it only from a real option
      // exposed by the website; do not invent the site's public upload path.
      const options = await page
        .evaluate(() =>
          [...document.querySelectorAll("select option")]
            .slice(0, 500)
            .map((option) => option.value),
        )
        .catch(() => []);
      for (const receipt of unresolved)
        for (const option of options) {
          if (!/^(\/|https?:\/\/)/i.test(option)) continue;
          try {
            const url = new URL(option, page.url());
            if (
              url.origin !== origin ||
              url.username ||
              url.password ||
              url.search ||
              url.hash ||
              decodeURIComponent(url.pathname.split("/").at(-1)) !==
                receipt.filename
            )
              continue;
            store.patch("websiteUploads", receipt.id, {
              url: url.href,
              urlEvidence: "observed_select_option",
            });
            break;
          } catch {}
        }
    },
  };
}
