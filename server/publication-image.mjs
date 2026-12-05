import { createCanvas, loadImage } from "@napi-rs/canvas";
import { imageMime } from "./uploads.mjs";

function boundedRaster(bytes) {
  let width, height;
  if (
    imageMime(bytes) === "image/png" &&
    bytes.length >= 24 &&
    bytes.toString("ascii", 12, 16) === "IHDR"
  ) {
    width = bytes.readUInt32BE(16);
    height = bytes.readUInt32BE(20);
  } else if (imageMime(bytes) === "image/jpeg") {
    let offset = 2;
    while (offset + 8 < bytes.length && offset < 1_000_000) {
      if (bytes[offset++] !== 255) return false;
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length)
        return false;
      if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length) return false;
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        ![0xc4, 0xc8, 0xcc].includes(marker) &&
        length >= 7
      ) {
        height = bytes.readUInt16BE(offset + 3);
        width = bytes.readUInt16BE(offset + 5);
        break;
      }
      offset += length;
    }
  }
  return (
    width > 0 &&
    height > 0 &&
    width <= 16384 &&
    height <= 16384 &&
    width * height <= 40_000_000
  );
}

// Only a declared same-site Next image transform is eligible. A query string
// alone never proves identity: fetch the original, verify its exact hash and
// compare the displayed pixels. Unknown proxies keep the exact-byte rule.
export function optimizedImageSource(imageUrl, pageUrl) {
  try {
    const image = new URL(imageUrl),
      page = new URL(pageUrl);
    if (
      image.origin !== page.origin ||
      image.username ||
      image.password ||
      image.hash ||
      image.pathname !== "/_next/image" ||
      image.searchParams.getAll("url").length !== 1
    )
      return null;
    const width = Number(image.searchParams.get("w")),
      quality = Number(image.searchParams.get("q"));
    if (
      !Number.isInteger(width) ||
      width < 1 ||
      width > 8192 ||
      !Number.isInteger(quality) ||
      quality < 1 ||
      quality > 100
    )
      return null;
    const source = new URL(image.searchParams.get("url"), image.origin);
    if (
      source.origin !== page.origin ||
      source.username ||
      source.password ||
      source.hash ||
      source.pathname === "/_next/image"
    )
      return null;
    return source.href;
  } catch {
    return null;
  }
}

export async function comparePublicationImage({
  imageUrl,
  pageUrl,
  remote,
  image,
  expectedHash,
  referenceUrl,
  fetchImage,
  hash,
}) {
  const exact =
    remote.status === 200 &&
    hash(remote.bytes) === expectedHash &&
    remote.bytes.length === image.bytes.length &&
    (!referenceUrl || imageUrl === referenceUrl);
  if (exact) return { matches: true, method: "exact_bytes", exactBytes: true };
  const sourceUrl = optimizedImageSource(imageUrl, pageUrl);
  if (
    !sourceUrl ||
    remote.status !== 200 ||
    !imageMime(remote.bytes) ||
    (referenceUrl && sourceUrl !== referenceUrl)
  )
    return { matches: false, method: "exact_bytes", exactBytes: false };
  const source = await fetchImage(sourceUrl);
  const sourceHash = hash(source.bytes);
  if (
    source.status !== 200 ||
    sourceHash !== expectedHash ||
    source.bytes.length !== image.bytes.length
  )
    return {
      matches: false,
      method: "optimized_source",
      exactBytes: false,
      sourceUrl,
      sourceSha256: sourceHash,
    };
  try {
    if (!boundedRaster(image.bytes) || !boundedRaster(remote.bytes))
      return {
        matches: false,
        method: "optimized_source",
        exactBytes: false,
        sourceUrl,
        error:
          "Transformed image must be a bounded JPEG or PNG; exact-byte verification remains available for other formats",
      };
    const [original, displayed] = await Promise.all([
      loadImage(image.bytes),
      loadImage(remote.bytes),
    ]);
    if (
      [original, displayed].some(
        (i) => !i.width || !i.height || i.width * i.height > 40_000_000,
      )
    )
      return {
        matches: false,
        method: "optimized_source",
        exactBytes: false,
        sourceUrl,
        error: "Image dimensions exceed verification bound",
      };
    const ratioDifference = Math.abs(
      original.width / original.height / (displayed.width / displayed.height) -
        1,
    );
    const sample = (input) => {
      const canvas = createCanvas(64, 64),
        ctx = canvas.getContext("2d");
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, 64, 64);
      ctx.drawImage(input, 0, 0, 64, 64);
      return ctx.getImageData(0, 0, 64, 64).data;
    };
    const a = sample(original),
      b = sample(displayed);
    let squared = 0;
    for (let i = 0; i < a.length; i++)
      if (i % 4 !== 3) squared += (a[i] - b[i]) ** 2;
    const pixelRmse = Math.sqrt(squared / (64 * 64 * 3));
    return {
      matches: ratioDifference <= 0.005 && pixelRmse <= 8,
      method: "optimized_source_and_pixels",
      exactBytes: false,
      sourceUrl,
      sourceSha256: sourceHash,
      pixelRmse,
      ratioDifference,
    };
  } catch (error) {
    return {
      matches: false,
      method: "optimized_source",
      exactBytes: false,
      sourceUrl,
      error: "Cannot compare transformed image pixels: " + error.message,
    };
  }
}
