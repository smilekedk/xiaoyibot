import { parentPort, workerData } from "node:worker_threads";
import path from "node:path";
import { createRequire } from "node:module";
import { MAX_DOCUMENT_CHARACTERS } from "../shared/documents.mjs";
import {
  createOcr,
  prepareOcrImage,
  OCR_PAGE_LIMIT,
  OCR_PIXELS,
} from "./ocr.mjs";

const buffer = Buffer.from(workerData.bytes);
const format = workerData.format;
const require = createRequire(import.meta.url);
const warnings = [];
const ocrEngine = createOcr(workerData.language);
const allowOcr = workerData.ocr !== false;
const report = (progress) =>
  parentPort.postMessage({ type: "progress", progress });
let text = "";
let truncated = false;
let meaningful = false;
function append(value, body = true) {
  if (body && value.trim()) meaningful = true;
  const remaining = MAX_DOCUMENT_CHARACTERS - text.length;
  text += value.slice(0, remaining);
  if (value.length > remaining) truncated = true;
}
function result(metadata = {}) {
  if (truncated)
    warnings.unshift(
      "文档较长，仅提取前 500,000 个字符或格式读取上限以内的内容，请拆分文档以读取其余内容。",
    );
  if (!meaningful)
    warnings.unshift(
      "未提取到可识别文字。文件可能为空、文字过小或画面模糊，请提供更清晰的原文件。",
    );
  return {
    status: !meaningful
      ? "empty"
      : truncated || metadata.incomplete
        ? "partial"
        : "ready",
    text,
    characters: text.length,
    warnings,
    ...metadata,
  };
}
function fail(message) {
  const error = new Error(message);
  error.userMessage = message;
  throw error;
}

// Validate every ZIP entry before Office libraries see the archive. Only XML
// is inflated here, without writing entries or following external relationships.
async function officeParts() {
  if (
    buffer
      .subarray(0, 8)
      .equals(Buffer.from([208, 207, 17, 224, 161, 177, 26, 225]))
  )
    fail(
      "文件可能已加密或实际为旧版 Office 格式，请解除密码并另存为现代 Office 格式后上传。",
    );
  const yauzl = (await import("yauzl")).default;
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(
      buffer,
      { lazyEntries: true, validateEntrySizes: true, strictFileNames: true },
      (error, zip) => {
        if (error) return reject(error);
        const parts = new Map();
        const names = new Set();
        let total = 0;
        let entries = 0;
        let ended = false;
        const stop = (error) => {
          if (ended) return;
          ended = true;
          zip.close();
          reject(error);
        };
        zip.on("error", stop);
        zip.on("end", () => {
          if (!ended) {
            ended = true;
            resolve(parts);
          }
        });
        zip.on("entry", (entry) => {
          (async () => {
            if (entry.generalPurposeBitFlag & 1)
              fail("文件已加密，请解除密码后重新上传。");
            total += entry.uncompressedSize;
            if (
              ++entries > 2500 ||
              total > 64_000_000 ||
              entry.uncompressedSize > 20_000_000
            )
              fail(
                "Office 文档展开后过大，已停止解析，请拆分或压缩图片后重试。",
              );
            if (names.has(entry.fileName))
              fail("Office 文档包含重复内部文件，请重新另存后上传。");
            names.add(entry.fileName);
            if (!/\.(xml|rels)$/i.test(entry.fileName)) return zip.readEntry();
            const stream = await new Promise((ok, no) =>
              zip.openReadStream(entry, (e, value) => (e ? no(e) : ok(value))),
            );
            let size = 0;
            const chunks = [];
            for await (const chunk of stream) {
              size += chunk.length;
              if (size > 20_000_000) fail("文档内容过大，请拆分后重新上传。");
              chunks.push(chunk);
            }
            const bytes = Buffer.concat(chunks);
            const xml = new TextDecoder(
              bytes[0] === 255 && bytes[1] === 254
                ? "utf-16le"
                : bytes[0] === 254 && bytes[1] === 255
                  ? "utf-16be"
                  : "utf-8",
              { fatal: true },
            ).decode(bytes);
            if (/<!DOCTYPE|<!ENTITY/i.test(xml))
              fail("文档包含不支持的 XML 实体，请重新另存为标准 Office 文件。");
            parts.set(entry.fileName, xml);
            zip.readEntry();
          })().catch(stop);
        });
        zip.readEntry();
      },
    );
  });
}

async function pdf() {
  const { getDocument, OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const root = path.dirname(require.resolve("pdfjs-dist/package.json"));
  const loading = getDocument({
    data: new Uint8Array(buffer),
    cMapUrl: path.join(root, "cmaps").replaceAll("\\", "/") + "/",
    cMapPacked: true,
    standardFontDataUrl:
      path.join(root, "standard_fonts").replaceAll("\\", "/") + "/",
    useWorkerFetch: false,
    isEvalSupported: false,
    useWasm: false,
    disableFontFace: true,
    verbosity: 0,
  });
  try {
    const doc = await loading.promise;
    let emptyPages = 0;
    let readPages = 0;
    let ocrPages = 0;
    let skippedOcr = 0;
    let lowConfidence = 0;
    let failedOcr = 0;
    for (
      let pageNumber = 1;
      pageNumber <= Math.min(doc.numPages, 300);
      pageNumber++
    ) {
      if (text.length >= MAX_DOCUMENT_CHARACTERS) {
        truncated = true;
        break;
      }
      const page = await doc.getPage(pageNumber);
      const content = await page.getTextContent();
      let pageText = "";
      let lastY;
      for (const item of content.items) {
        if (typeof item.str !== "string") continue;
        const y = item.transform?.[5];
        if (
          lastY !== undefined &&
          Math.abs(y - lastY) > 3 &&
          !pageText.endsWith("\n")
        )
          pageText += "\n";
        pageText += item.str + (item.hasEOL ? "\n" : " ");
        lastY = y;
      }
      const needsOcr =
        pageText.replace(/\s/g, "").length < 40 &&
        (await page.getOperatorList()).fnArray.some((op) =>
          [
            OPS.paintImageXObject,
            OPS.paintInlineImageXObject,
            OPS.paintImageMaskXObject,
          ].includes(op),
        );
      if (needsOcr) {
        if (!allowOcr || ocrPages >= OCR_PAGE_LIMIT) skippedOcr++;
        else {
          report({ stage: "ocr", page: pageNumber, pages: doc.numPages });
          try {
            const { createCanvas } = await import("@napi-rs/canvas");
            const base = page.getViewport({ scale: 1 });
            const scale = Math.min(
              2.8,
              Math.sqrt(OCR_PIXELS / (base.width * base.height)),
            );
            const viewport = page.getViewport({ scale });
            const canvas = createCanvas(
              Math.ceil(viewport.width),
              Math.ceil(viewport.height),
            );
            await page.render({
              canvasContext: canvas.getContext("2d"),
              viewport,
              background: "rgb(255,255,255)",
            }).promise;
            const recognized = await ocrEngine.recognize(
              canvas.toBuffer("image/png"),
            );
            ocrPages++;
            if (recognized.text.trim()) {
              pageText = pageText.trim()
                ? `${pageText.trim()}\n[OCR 识别文字]\n${recognized.text}`
                : `[OCR 识别文字]\n${recognized.text}`;
              if (recognized.confidence < 60) lowConfidence++;
            }
            canvas.width = canvas.height = 1;
          } catch {
            failedOcr++;
          }
        }
      }
      append(`\n[第 ${pageNumber} 页]\n`, false);
      append(pageText.trim() + "\n");
      if (!pageText.trim()) emptyPages++;
      readPages++;
      page.cleanup();
    }
    if (readPages < doc.numPages) truncated = true;
    if (emptyPages)
      warnings.push(
        `有 ${emptyPages} 页未识别到文字，可能为空白页或模糊图像，请核对原文件。`,
      );
    if (failedOcr)
      warnings.unshift(`${failedOcr} 页 OCR 未完成，请拆分或重新另存后重试。`);
    if (skippedOcr)
      warnings.unshift(
        allowOcr
          ? `每份 PDF 最多 OCR ${OCR_PAGE_LIMIT} 页，另有 ${skippedOcr} 页待识别，请拆分后上传。`
          : "安全输入保护已开启，本次仅提取已有文字层，扫描页面暂不进行 OCR。",
      );
    if (lowConfidence)
      warnings.unshift(
        `${lowConfidence} 页 OCR 置信度较低，请核对数字、专有名词和表格。`,
      );
    if (ocrPages)
      warnings.push(
        "已在本机使用 OCR；识别结果可能有错字，复杂排版和手写文字请核对原图。",
      );
    warnings.push(
      "PDF 优先提取文字层，复杂分栏、表格顺序及图片内容需核对原文件。",
    );
    return result({
      pages: doc.numPages,
      readPages,
      emptyPages,
      ocr: ocrPages > 0,
      ocrPages,
      incomplete: emptyPages > 0 || failedOcr > 0 || skippedOcr > 0,
      retryable: failedOcr > 0,
    });
  } finally {
    await loading.destroy();
  }
}

async function imageText() {
  report({ stage: "ocr", page: 1, pages: 1 });
  const image = await prepareOcrImage(buffer);
  if (!image) return result({ ocr: true, confidence: 0 });
  const recognized = await ocrEngine.recognize(image);
  append(recognized.text);
  warnings.push(
    recognized.confidence < 60
      ? "OCR 置信度较低，请核对数字、专有名词和表格，必要时上传更清晰的图片。"
      : "已在本机识别图片文字。OCR 可能有错字，不代表对图片场景或图表的理解。",
  );
  return result({ ocr: true, confidence: recognized.confidence });
}

async function docx(parts) {
  if (!parts.has("word/document.xml"))
    fail("文件内容不是有效的 DOCX 文档，请确认格式。");
  const mammoth = (await import("mammoth")).default;
  const extracted = await mammoth.extractRawText({ buffer });
  append(extracted.value);
  warnings.push(
    "已提取正文和表格中的文字；原排版、图片、页眉页脚和嵌入对象未保留。",
  );
  const incomplete = extracted.messages.some(
    (message) => message.type === "error" || message.type === "warning",
  );
  if (incomplete)
    warnings.unshift(
      "部分文档元素无法识别，提取结果可能不完整，请核对原文件。",
    );
  return result({ incomplete });
}

async function xlsx(parts) {
  if (!parts.has("xl/workbook.xml"))
    fail("文件内容不是有效的 XLSX 工作簿，请确认格式。");
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer, {
    ignoreNodes: [
      "drawing",
      "picture",
      "extLst",
      "conditionalFormatting",
      "dataValidations",
    ],
  });
  let readSheets = 0;
  function cellValue(cell) {
    const value = cell.value;
    if (value instanceof Date) return value.toISOString();
    if (
      value &&
      typeof value === "object" &&
      ("formula" in value || "sharedFormula" in value)
    ) {
      const cached =
        value.result instanceof Date
          ? value.result.toISOString()
          : value.result?.error || value.result;
      return `${cached === undefined ? "[无缓存结果]" : String(cached)} [公式: ${cell.formula || value.sharedFormula}]`;
    }
    return cell.text || "";
  }
  for (const sheet of workbook.worksheets.slice(0, 100)) {
    if (text.length >= MAX_DOCUMENT_CHARACTERS) {
      truncated = true;
      break;
    }
    append(
      `\n[工作表：${sheet.name}${sheet.state !== "visible" ? "（隐藏）" : ""}]\n`,
      false,
    );
    // Coordinates preserve sparse rows/columns and avoid silently shifting cells.
    sheet.eachRow((row) => {
      if (text.length >= MAX_DOCUMENT_CHARACTERS) {
        truncated = true;
        return;
      }
      const cells = [];
      row.eachCell((cell) => {
        if (cell.type === ExcelJS.ValueType.Merge) return;
        const value = cellValue(cell);
        if (value) cells.push(`${cell.address}=${JSON.stringify(value)}`);
      });
      if (cells.length) append(cells.join("\t") + "\n");
    });
    readSheets++;
  }
  if (readSheets < workbook.worksheets.length) truncated = true;
  warnings.push(
    "单元格保留坐标；公式仅提供文件内缓存值和公式文本，不执行计算。图片、图表和嵌入对象未识别。",
  );
  return result({ sheets: workbook.worksheets.length, readSheets });
}

async function pptx(parts) {
  if (!parts.has("ppt/presentation.xml"))
    fail("文件内容不是有效的 PPTX 演示文稿，请确认格式。");
  const { SaxesParser } = await import("saxes");
  const parse = (xml, callbacks) => {
    const parser = new SaxesParser({ xmlns: true });
    for (const [event, fn] of Object.entries(callbacks)) parser.on(event, fn);
    parser.write(xml).close();
  };
  const rels = (filename) => {
    const found = new Map();
    parse(parts.get(filename) || "<Relationships/>", {
      opentag: (tag) => {
        if (tag.local !== "Relationship") return;
        const attrs = Object.fromEntries(
          Object.values(tag.attributes).map((a) => [a.local, a.value]),
        );
        if (attrs.TargetMode !== "External") found.set(attrs.Id, attrs);
      },
    });
    return found;
  };
  const slideRels = rels("ppt/_rels/presentation.xml.rels");
  const ordered = [];
  parse(parts.get("ppt/presentation.xml"), {
    opentag: (tag) => {
      if (tag.local === "sldId") {
        const relId = Object.values(tag.attributes).find(
          (a) => a.local === "id" && /relationships$/.test(a.uri),
        )?.value;
        const relationship = slideRels.get(relId);
        if (!relationship) fail("PPTX 幻灯片索引损坏，请重新另存后上传。");
        ordered.push(
          path.posix.normalize(path.posix.join("ppt", relationship.Target)),
        );
      }
    },
  });
  let readSlides = 0;
  const extract = (xml) => {
    let inText = false;
    parse(xml, {
      opentag: (tag) => {
        if (tag.local === "t") inText = true;
        if (tag.local === "br") append("\n", false);
      },
      text: (value) => {
        if (inText) append(value);
      },
      closetag: (tag) => {
        if (tag.local === "t") inText = false;
        if (tag.local === "p" || tag.local === "tr") append("\n", false);
        if (tag.local === "tc") append("\t", false);
      },
    });
  };
  for (const [index, filename] of ordered.slice(0, 300).entries()) {
    if (text.length >= MAX_DOCUMENT_CHARACTERS) {
      truncated = true;
      break;
    }
    if (!parts.has(filename)) fail("PPTX 缺少幻灯片内容，请重新另存后上传。");
    append(`\n[幻灯片 ${index + 1}]\n`, false);
    extract(parts.get(filename));
    const relationships = rels(
      `${path.posix.dirname(filename)}/_rels/${path.posix.basename(filename)}.rels`,
    );
    for (const rel of relationships.values()) {
      if (!rel.Type?.endsWith("/notesSlide")) continue;
      const note = path.posix.normalize(
        path.posix.join(path.posix.dirname(filename), rel.Target),
      );
      if (parts.has(note)) {
        append("\n[演讲者备注]\n", false);
        extract(parts.get(note));
      }
    }
    readSlides++;
  }
  if (readSlides < ordered.length) truncated = true;
  warnings.push(
    "已提取幻灯片文字、表格文字和演讲者备注；图片、图表、SmartArt 与嵌入对象未识别。",
  );
  return result({ slides: ordered.length, readSlides });
}

try {
  let parsed;
  if (format === "pdf") parsed = await pdf();
  else if (format === "image") parsed = await imageText();
  else {
    const parts = await officeParts();
    parsed = await { docx, xlsx, pptx }[format](parts);
  }
  await ocrEngine.close();
  parentPort.postMessage(parsed);
} catch (error) {
  await ocrEngine.close().catch(() => {});
  const message =
    error.userMessage ||
    (error.name === "PasswordException"
      ? "PDF 已加密，请解除打开密码后重新上传。"
      : "文档解析失败，文件可能损坏、格式不匹配或已加密，请重新另存后上传。");
  parentPort.postMessage({
    status: "error",
    text: "",
    characters: 0,
    warnings: [message],
  });
} finally {
  await ocrEngine.close();
}
