import { chromium } from "playwright";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

// Resize the approved robot artwork for packaging; preserve its transparency.
const source = readFileSync("assets/branding/xiaoyi-robot-red-v2.png");
const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256, 512];
let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
} catch {
  try {
    browser = await chromium.launch({ channel: "chrome", headless: true });
  } catch {
    browser = await chromium.launch({ headless: true });
  }
}
try {
  const page = await browser.newPage();
  const rendered = await page.evaluate(
    async ({ png, sizes }) => {
      const artwork = new Image();
      artwork.src = `data:image/png;base64,${png}`;
      await artwork.decode();
      return sizes.map((size) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = size;
        const context = canvas.getContext("2d");
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = "high";
        context.drawImage(artwork, 0, 0, size, size);
        return { size, png: canvas.toDataURL("image/png").split(",")[1] };
      });
    },
    { png: source.toString("base64"), sizes },
  );
  const images = rendered.map(({ size, png }) => ({
    size,
    png: Buffer.from(png, "base64"),
  }));
  mkdirSync("public", { recursive: true });
  writeFileSync("desktop/icon.png", images.find((i) => i.size === 512).png);
  writeFileSync(
    "public/robot-icon.png",
    images.find((i) => i.size === 256).png,
  );

  const icoImages = images.filter((i) => i.size <= 256);
  const header = Buffer.alloc(6 + icoImages.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(icoImages.length, 4);
  let offset = header.length;
  icoImages.forEach(({ size, png }, index) => {
    const entry = 6 + index * 16;
    header.writeUInt8(size === 256 ? 0 : size, entry);
    header.writeUInt8(size === 256 ? 0 : size, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  writeFileSync(
    "desktop/icon.ico",
    Buffer.concat([header, ...icoImages.map((i) => i.png)]),
  );
  console.log(
    "Robot icons generated: 512px desktop PNG, 256px web PNG, and 16–256px multi-resolution Windows ICO.",
  );
} finally {
  await browser.close();
}
