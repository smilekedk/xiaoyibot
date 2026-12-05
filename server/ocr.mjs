import { fileURLToPath } from "node:url";
import { promises as fs } from "node:fs";

export const OCR_PAGE_LIMIT = 50;
export const OCR_PIXELS = 8_000_000;
export function createOcr(language = "zh-en") {
  let worker;
  const languages =
    language === "en"
      ? ["eng"]
      : language === "zh-hant-en"
        ? ["chi_tra", "eng"]
        : ["chi_sim", "eng"];
  return {
    async recognize(bytes) {
      if (!worker) {
        const langPath = fileURLToPath(
          new URL("../assets/ocr/", import.meta.url),
        );
        // Fail locally if packaging is incomplete; never fall back to a CDN.
        for (const language of languages)
          await fs.access(`${langPath}/${language}.traineddata`);
        const { createWorker } = await import("tesseract.js");
        worker = await createWorker(languages, 1, {
          langPath,
          gzip: false,
          cacheMethod: "none",
          errorHandler: () => {},
        });
        await worker.setParameters({
          tessedit_pageseg_mode: "3",
          user_defined_dpi: "200",
        });
      }
      const { data } = await worker.recognize(bytes);
      return {
        text: data.text || "",
        confidence: Math.round(data.confidence || 0),
      };
    },
    async close() {
      const current = worker;
      worker = null;
      await current?.terminate();
    },
  };
}

export async function prepareOcrImage(bytes) {
  // Skip tiny icons, including the transparent thumbnails used in old uploads.
  if (
    bytes.subarray(1, 4).toString() === "PNG" &&
    bytes.length > 24 &&
    (bytes.readUInt32BE(16) < 32 || bytes.readUInt32BE(20) < 16)
  )
    return null;
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(bytes);
  if (image.width < 32 || image.height < 16) return null;
  if (image.width * image.height > 40_000_000)
    throw new Error("图片分辨率过大，请缩小后重新上传。");
  const scale = Math.min(
    2,
    Math.max(1, 1600 / image.width),
    Math.sqrt(OCR_PIXELS / (image.width * image.height)),
  );
  const canvas = createCanvas(
    Math.ceil(image.width * scale),
    Math.ceil(image.height * scale),
  );
  const context = canvas.getContext("2d");
  context.fillStyle = "white";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toBuffer("image/png");
}
