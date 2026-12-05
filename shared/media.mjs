export const MEDIA_PROVIDERS = {
  "ark-image": {
    name: "图片 · 火山方舟 Seedream",
    kind: "image",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    model: "doubao-seedream-5-0-pro-260628",
    defaults: { size: "2K", watermark: true },
    help: "文字生图或参考图片编辑，使用 Images API。默认保留水印。",
  },
  "images-compatible": {
    name: "图片 · 兼容 Images API",
    kind: "image",
    baseUrl: "",
    model: "",
    defaults: { size: "1024x1024" },
    help: "适用于 POST /images/generations，响应 data[].url 或 data[].b64_json 的接口。",
  },
  "ark-video": {
    name: "视频 · 火山方舟 Seedance",
    kind: "video",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    model: "",
    defaults: {
      duration: 5,
      ratio: "16:9",
      resolution: "720p",
      watermark: true,
    },
    help: "填入已开通的视频模型或接入点 ID。支持文字生视频或一张参考图片作为首帧。",
  },
  "meshy-3d": {
    name: "3D · Meshy",
    kind: "model3d",
    baseUrl: "https://api.meshy.ai/openapi/v2",
    model: "latest",
    defaults: { target_formats: ["glb"] },
    help: "先生成几何模型；需要纹理时 Bot 可另行调用细化工具。两个阶段分别按服务商规则计费。",
  },
};
export const MEDIA_STATUS = {
  submitting: "正在提交",
  queued: "排队生成",
  running: "正在生成",
  downloading: "正在保存成果",
  completed: "已完成",
  failed: "生成失败",
  unknown: "提交结果待核对",
  stopped: "已停止本地跟进",
  download_error: "保存失败，可重试",
  paused: "已暂停跟进",
};
export const MEDIA_ACTIVE = ["submitting", "queued", "running", "downloading"];
