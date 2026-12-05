export const DOCUMENT_EXTENSIONS = ["pdf", "docx", "xlsx", "pptx"];
export const LEGACY_DOCUMENT_EXTENSIONS = ["doc", "xls", "ppt"];
export const MAX_DOCUMENT_CHARACTERS = 500_000;

export function extractionLabel(extraction) {
  if (!extraction) return "";
  if (extraction.status === "unsupported") return "此格式暂不支持解析";
  if (extraction.status === "error") return "解析失败";
  if (extraction.status === "blocked") return "OCR 暂停（安全输入保护）";
  if (extraction.status === "empty") return "未提取到文字";
  const count = extraction.pages
    ? `${extraction.pages} 页`
    : extraction.sheets
      ? `${extraction.sheets} 个工作表`
      : extraction.slides
        ? `${extraction.slides} 张幻灯片`
        : `${extraction.characters.toLocaleString()} 字符`;
  return `${extraction.status === "partial" ? "已提取部分内容" : extraction.ocr ? "OCR 已识别" : "已解析"} · ${count}`;
}
