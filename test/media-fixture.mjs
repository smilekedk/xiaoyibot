import http from "node:http";
import { readFileSync } from "node:fs";
import { textImage } from "./ocr-fixtures.mjs";

export async function mediaApiFixture() {
  const png = textImage().toBuffer("image/png");
  const mp4 = readFileSync(
    new URL("./fixtures/media-sample.mp4", import.meta.url),
  );
  const json = Buffer.from(
    '{"asset":{"version":"2.0"},"scene":0,"scenes":[{}]}'.padEnd(64, " "),
  );
  const glb = Buffer.alloc(20 + json.length);
  glb.write("glTF");
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(json.length, 12);
  glb.writeUInt32LE(0x4e4f534a, 16);
  json.copy(glb, 20);
  const requests = [];
  const state = {
    remoteStatus: "running",
    failDownloads: 0,
    submitMode: "normal",
    bodyGate: null,
  };
  let base;
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString())
      : undefined;
    requests.push({
      path: request.url,
      method: request.method,
      authorization: request.headers.authorization,
      body,
    });
    const send = (value, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (request.method === "POST") {
      if (state.bodyGate) await state.bodyGate;
      if (state.submitMode === "unknown") {
        request.socket.destroy();
        return;
      }
      if (state.submitMode === "redirect") {
        response.writeHead(302, { Location: `${base}/must-not-forward-key` });
        response.end();
        return;
      }
      if (state.submitMode === "failed")
        return send({ error: { message: "fixture rejected" } }, 400);
      if (request.url.endsWith("/images/generations"))
        return send({
          data: [
            state.inlineImages && body.response_format === "b64_json"
              ? {
                  b64_json: png.toString("base64"),
                  ...(state.alsoReturnUrl
                    ? { url: `${base}/download/image.png` }
                    : {}),
                }
              : { url: `${base}/download/image.png` },
          ],
        });
      if (request.url.endsWith("/contents/generations/tasks"))
        return send({ id: "video-fixture-1" });
      if (request.url.endsWith("/text-to-3d"))
        return send({
          result: body.mode === "refine" ? "mesh-refine-1" : "mesh-preview-1",
        });
    }
    if (request.url.includes("/contents/generations/tasks/"))
      return send({
        id: "video-fixture-1",
        status: state.remoteStatus,
        ...(state.remoteStatus === "succeeded"
          ? { content: { video_url: `${base}/download/video.mp4` } }
          : {}),
      });
    if (request.url.includes("/text-to-3d/"))
      return send({
        status: state.remoteStatus.toUpperCase(),
        progress: 50,
        ...(state.remoteStatus === "succeeded"
          ? { model_urls: { glb: `${base}/download/model.glb` } }
          : {}),
      });
    if (request.url.startsWith("/download/")) {
      if (state.downloadGate) await state.downloadGate;
      if (state.failDownloads > 0) {
        state.failDownloads--;
        return send({ error: "download unavailable" }, 503);
      }
      const data = request.url.endsWith(".png")
        ? png
        : request.url.endsWith(".mp4")
          ? mp4
          : glb;
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": data.length,
      });
      response.end(data);
      return;
    }
    send({ error: "not found" }, 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    requests,
    state,
    png,
    mp4,
    glb,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
