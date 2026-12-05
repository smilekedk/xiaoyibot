export function imageMime(buffer) {
  if (
    buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png";
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255)
    return "image/jpeg";
  if (
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp";
  return null;
}

export async function imageMetadata(buffer) {
  const mime = imageMime(buffer);
  if (!mime) throw new Error("请选择实际为 PNG、JPEG 或 WebP 的图片。");
  const { loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(buffer);
  const { width, height } = image;
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0
  )
    throw new Error("未能从图片文件读取有效的像素尺寸。");
  return {
    mime,
    width,
    height,
    aspectRatio: Number((width / height).toFixed(6)),
  };
}

// Local encoding only: no provider request, image generation, or source edit.
export async function encodeImage(buffer, format) {
  if (!["png", "jpeg", "webp"].includes(format) || !imageMime(buffer))
    throw new Error("图片转码仅支持实际为 PNG、JPEG、WebP 的文件。");
  const { loadImage, createCanvas } = await import("@napi-rs/canvas");
  const image = await loadImage(buffer);
  if (!image.width || !image.height || image.width * image.height > 16_000_000)
    throw new Error("本地转码仅支持 1600 万像素以内的图片。");
  const canvas = createCanvas(image.width, image.height),
    ctx = canvas.getContext("2d");
  if (format === "jpeg") {
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, image.width, image.height);
  }
  ctx.drawImage(image, 0, 0);
  const bytes = await canvas.encode(format, ...(format === "png" ? [] : [100]));
  if (bytes.length > 10_000_000)
    throw new Error("转码结果超过 10 MB，未保存目标文件。");
  const metadata = await imageMetadata(bytes);
  if (
    metadata.mime !== `image/${format}` ||
    metadata.width !== image.width ||
    metadata.height !== image.height
  )
    throw new Error("图片转码校验未通过，未保存目标文件。");
  return { bytes, image: metadata };
}
