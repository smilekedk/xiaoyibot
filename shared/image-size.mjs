// Ark Images uses size, not the video's ratio parameter. Explicit dimensions
// from https://docs.volcengine.com/docs/ark/image-generation-tutorial?lang=en
const arkDimensions = {
  "1K": {
    "1:1": "1024x1024",
    "4:3": "1152x864",
    "3:4": "864x1152",
    "16:9": "1424x800",
    "9:16": "800x1424",
    "21:9": "1568x672",
  },
  "1.5K": {
    "1:1": "1536x1536",
    "4:3": "1792x1344",
    "3:4": "1344x1792",
    "16:9": "2048x1152",
    "9:16": "1152x2048",
    "21:9": "2352x1008",
  },
  "2K": {
    "1:1": "2048x2048",
    "4:3": "2368x1776",
    "3:4": "1776x2368",
    "16:9": "2816x1584",
    "9:16": "1584x2816",
    "21:9": "3136x1344",
  },
};

export function imageRequestSize(connection, args) {
  const size = args.size || connection.defaults?.size;
  if (!args.ratio || args.ratio === "adaptive") return size;
  const ratio = args.ratio.match(/^(\d+):(\d+)$/);
  if (!ratio || !+ratio[1] || !+ratio[2]) throw new Error("图片比例无效。");
  const explicit = String(size || "").match(/^(\d+)x(\d+)$/);
  if (explicit && +explicit[1] > 0 && +explicit[2] > 0) {
    if (Math.abs(+explicit[1] / +explicit[2] - +ratio[1] / +ratio[2]) > 0.02)
      throw new Error("图片 size 像素尺寸与 ratio 比例不一致；请统一后提交。");
    return size;
  }
  if (connection.provider === "ark-image") {
    const dimensions =
      arkDimensions[String(size || "").toUpperCase()]?.[args.ratio];
    if (dimensions) return dimensions;
  }
  throw new Error(
    "此图片接口没有 ratio 参数；请在 size 指定符合该模型限制的 宽x高 像素尺寸，再按相同比例提交。尚未付费生成。",
  );
}
