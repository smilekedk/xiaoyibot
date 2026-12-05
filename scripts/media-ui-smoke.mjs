import { chromium } from "playwright";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { mediaApiFixture } from "../test/media-fixture.mjs";
import { textImage, scannedPdf } from "../test/ocr-fixtures.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/media-ui-"));
const store = new Store(directory);
const provider = await mediaApiFixture();
let mode = "ocr";
const requests = [];
const call = (id, name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
const runtime = new Runtime(store, new Vault(directory), {
  workspace: path.join(directory, "workspace"),
  complete: async (_bot, messages) => {
    requests.push(messages);
    const results = messages.filter((m) => m.role === "tool");
    if (mode === "ocr") {
      if (results.length)
        return {
          role: "assistant",
          content: "已读取扫描件和图片中的中文、英文及订单数字。",
        };
      const sources = messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n")
        .split("\n")
        .filter((line) => line.startsWith('{"name":'))
        .map(JSON.parse);
      return {
        role: "assistant",
        content: null,
        tool_calls: sources.map(
          (source, index) =>
            call(`ocr-${index}`, "file_read", { path: source.path })
              .tool_calls[0],
        ),
      };
    }
    const connections = results.find((r) =>
      r.tool_call_id.endsWith(`${mode}-connections`),
    );
    if (!connections)
      return call(`${mode}-connections`, "media_connections", {});
    if (!results.some((r) => r.tool_call_id.endsWith(`${mode}-generate`))) {
      const connection = JSON.parse(connections.content).find(
        (item) => item.kind === mode,
      );
      assert.ok(connection, `connection for ${mode}`);
      return call(`${mode}-generate`, "media_generate", {
        connectionId: connection.id,
        prompt: `UI verification ${mode}: a red robot`,
      });
    }
    return {
      role: "assistant",
      content: `${mode} 媒体请求已处理，进度和文件见成果。`,
    };
  },
});
store.patch("settings", "global", { allowLocalNetwork: true });
const bot = store.all("bots")[0];
const server = await serve(runtime, { port: 0 });
let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({
    viewport: { width: 1500, height: 1000 },
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(server.url);
  await page.getByText("把目标交给小易").waitFor();
  await page.getByLabel("选择图片或文件", { exact: true }).setInputFiles([
    { name: "扫描订单.pdf", mimeType: "application/pdf", buffer: scannedPdf() },
    {
      name: "图片订单.png",
      mimeType: "image/png",
      buffer: textImage().toBuffer("image/png"),
    },
  ]);
  await page
    .locator(".draft-attachments .extraction-ready")
    .nth(1)
    .waitFor({ timeout: 60000 });
  await page.locator(".attachment-status").waitFor({ state: "hidden" });
  assert.equal(
    await page
      .locator(".draft-attachments")
      .getByText(/OCR 已识别/)
      .count(),
    2,
  );
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page
    .locator(".message-scroll")
    .getByText("已读取扫描件和图片中的中文、英文及订单数字。", { exact: true })
    .waitFor({ timeout: 20000 });
  const ocrResults = requests.at(-1).filter((m) => m.role === "tool");
  assert.equal(ocrResults.length, 2);
  for (const result of ocrResults) {
    assert.match(result.content, /12345/);
    assert.match(result.content, /1250/);
    assert.match(result.content, /中文/);
  }
  await page.screenshot({ path: "test-output/ocr-chat.png", fullPage: true });
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  await page.getByLabel("OCR 识别语言", { exact: true }).selectOption("en");
  await page.reload();
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  assert.equal(
    await page.getByLabel("OCR 识别语言", { exact: true }).inputValue(),
    "en",
  );
  await page.getByLabel("OCR 识别语言", { exact: true }).selectOption("zh-en");
  for (const type of ["ark-image", "ark-video", "meshy-3d"]) {
    await page
      .getByRole("button", { name: "添加媒体 API", exact: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "添加媒体 API",
      exact: true,
    });
    if (type === "ark-image") {
      assert.equal(
        await dialog
          .getByLabel("生成模型 / 接入点 ID", { exact: true })
          .inputValue(),
        "doubao-seedream-5-0-pro-260628",
      );
      await page.screenshot({
        path: "test-output/media-api-form.png",
        fullPage: true,
      });
    }
    await dialog.getByLabel("媒体服务类型", { exact: true }).selectOption(type);
    await dialog
      .getByLabel("媒体连接名称", { exact: true })
      .fill(`测试 ${type}`);
    await dialog
      .getByLabel("API 基础地址", { exact: true })
      .fill(
        `${provider.base}/${type === "meshy-3d" ? "openapi/v2" : "api/v3"}`,
      );
    if (type === "ark-video")
      await dialog
        .getByLabel("生成模型 / 接入点 ID", { exact: true })
        .fill("fixture-video");
    await dialog
      .getByLabel("媒体 API Key", { exact: true })
      .fill("ui-media-secret-key");
    await dialog
      .getByRole("button", { name: "保存媒体 API", exact: true })
      .click();
    await dialog.waitFor({ state: "hidden" });
  }
  await page.reload();
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  await page
    .getByRole("button", { name: "编辑媒体 API 测试 ark-image", exact: true })
    .click();
  const edit = page.getByRole("dialog", { name: "编辑媒体 API", exact: true });
  assert.equal(
    await edit.getByLabel("媒体 API Key", { exact: true }).inputValue(),
    "",
  );
  await edit
    .getByLabel("所有 Bot 可用（包含以后新建的 Bot）", { exact: true })
    .uncheck();
  await edit.getByLabel(bot.name, { exact: true }).check();
  await edit.getByRole("button", { name: "保存媒体 API", exact: true }).click();
  await edit.waitFor({ state: "hidden" });
  assert.equal(
    runtime.vault.get(
      `media:${runtime.media.connections().find((c) => c.kind === "image").id}`,
    ),
    "ui-media-secret-key",
  );
  await page.locator(".bot-nav").filter({ hasText: bot.name }).click();
  for (const kind of ["image", "video", "model3d"]) {
    mode = kind;
    provider.state.remoteStatus = "running";
    await page
      .getByLabel("给 Bot 发消息", { exact: true })
      .fill(`请生成 ${kind}`);
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    if (kind !== "image") {
      await page.getByRole("button", { name: /^成果/ }).click();
      const card = page
        .locator(".media-job")
        .filter({ hasText: `UI verification ${kind}` });
      await card.waitFor({ timeout: 20000 });
      assert.equal(
        await page
          .locator(".message-scroll")
          .getByText(`${kind} 媒体请求已处理，进度和文件见成果。`, {
            exact: true,
          })
          .count(),
        0,
      );
      provider.state.remoteStatus = "succeeded";
      await card
        .getByRole("button", { name: "查询 / 重试保存", exact: true })
        .click();
      await card
        .getByText("已完成", { exact: true })
        .waitFor({ timeout: 20000 });
    }
    await page
      .locator(".message-scroll")
      .getByText(`${kind} 媒体请求已处理，进度和文件见成果。`, { exact: true })
      .waitFor({ timeout: 30000 });
  }
  assert.equal(provider.requests.filter((r) => r.method === "POST").length, 3);
  await page.getByRole("button", { name: /^成果/ }).click();
  await page.waitForFunction(
    () => document.querySelector(".media-result img")?.naturalWidth > 0,
  );
  assert.equal(await page.locator(".media-job").count(), 3);
  await page.waitForFunction(() => {
    const video = document.querySelector(".media-result video");
    return video?.readyState >= 2 && video.duration > 0;
  });
  await page.locator(".media-result video").evaluate(async (video) => {
    video.muted = true;
    await video.play();
  });
  await page.waitForFunction(
    () => document.querySelector(".media-result video").currentTime > 0,
  );
  await page.locator(".media-result video").evaluate((video) => video.pause());
  await page.screenshot({
    path: "test-output/media-results.png",
    fullPage: true,
  });
  const meshArtifact = store
    .all("artifacts")
    .find((a) => a.mediaKind === "model3d");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: meshArtifact.name, exact: true }).click(),
  ]);
  assert.equal(download.suggestedFilename(), meshArtifact.name);
  assert.deepEqual(readFileSync(await download.path()), provider.glb);
  await page.reload();
  await page.getByRole("button", { name: /^成果/ }).click();
  assert.equal(await page.locator(".media-result").count(), 3);
  assert.equal(await page.locator(".media-result video").count(), 1);
  assert.ok(!JSON.stringify(requests).includes("ui-media-secret-key"));
  assert.deepEqual(errors, []);
  console.log(
    "OCR/media UI passed: scanned PDF/image OCR and model reads, language persistence, provider defaults/config/edit/scope, real tool loops, async results, image preview, real MP4 playback, GLB download and reload. No paid APIs called.",
  );
} finally {
  await browser?.close();
  await server.close();
  await runtime.close();
  store.close();
  await provider.close();
}
