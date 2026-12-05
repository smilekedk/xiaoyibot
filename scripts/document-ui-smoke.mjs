import { chromium } from "playwright";
import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { docx, xlsx, pptx, pdf } from "../test/document-fixtures.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/document-ui-"));
const store = new Store(directory);
const requests = [];
const runtime = new Runtime(store, new Vault(directory), {
  workspace: path.join(directory, "workspace"),
  complete: async (_bot, messages) => {
    requests.push(messages);
    if (messages.some((message) => message.role === "tool"))
      return {
        role: "assistant",
        content: "四份文档均已读取，可以继续总结、翻译或核对。",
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
      tool_calls: sources.map((source, i) => ({
        id: `document-${i}`,
        type: "function",
        function: {
          name: "file_read",
          arguments: JSON.stringify({ path: source.path }),
        },
      })),
    };
  },
});
const server = await serve(runtime, { port: 0 });
let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const printPage = await browser.newPage();
  await printPage.setContent(
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body style="font-family:Microsoft YaHei"><h1>中文PDF测试</h1><p>乡村生活与传统茶文化，文章须核对来源。</p></body></html>',
  );
  await printPage.evaluate(() => document.fonts.ready);
  const chinesePdf = await printPage.pdf({ format: "A4" });
  await printPage.close();
  const page = await browser.newPage({
    viewport: { width: 1500, height: 1000 },
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(server.url);
  await page.getByText("把目标交给小易").waitFor();
  await page.getByLabel("选择图片或文件", { exact: true }).setInputFiles([
    { name: "中文资料.pdf", mimeType: "application/pdf", buffer: chinesePdf },
    { name: "正文.docx", mimeType: "application/octet-stream", buffer: docx() },
    {
      name: "预算.xlsx",
      mimeType: "application/octet-stream",
      buffer: await xlsx(),
    },
    { name: "计划.pptx", mimeType: "application/octet-stream", buffer: pptx() },
  ]);
  await page
    .locator(".draft-attachments .extraction-status.extraction-ready")
    .nth(3)
    .waitFor({ timeout: 40000 });
  await page.locator(".attachment-status").waitFor({ state: "hidden" });
  await page.reload();
  await page
    .locator(".draft-attachments .extraction-status.extraction-ready")
    .nth(3)
    .waitFor();
  await page.getByLabel("选择图片或文件", { exact: true }).setInputFiles({
    name: "无文字.pdf",
    mimeType: "application/pdf",
    buffer: pdf([""]),
  });
  await page.getByText("未提取到文字", { exact: true }).waitFor();
  await page
    .locator(".attachment-parse-warning")
    .filter({ hasText: "未提取到可识别文字" })
    .waitFor();
  await page.locator(".attachment-status").waitFor({ state: "hidden" });
  await page.screenshot({
    path: "test-output/documents-uploaded.png",
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "移除附件 无文字.pdf", exact: true })
    .click();
  await page
    .getByRole("button", { name: "移除附件 无文字.pdf", exact: true })
    .waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page
    .getByText("四份文档均已读取，可以继续总结、翻译或核对。", { exact: true })
    .waitFor({ timeout: 15000 });
  const results = requests
    .at(-1)
    .filter((m) => m.role === "tool")
    .map((m) => m.content)
    .join(" ");
  for (const text of [
    "乡村生活与传统茶文化",
    "中文文档内容",
    "1250",
    "核对历史来源",
  ])
    assert.ok(results.includes(text), text);
  await page.reload();
  await page
    .locator(".sent-attachments .extraction-status.extraction-ready")
    .nth(3)
    .waitFor();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "下载附件 正文.docx", exact: true }).click(),
  ]);
  assert.equal(download.suggestedFilename(), "正文.docx");
  await page.screenshot({
    path: "test-output/documents-read.png",
    fullPage: true,
  });
  assert.deepEqual(errors, []);
  console.log(
    "Document UI passed: Chinese PDF and three Office formats auto-parse, status and empty-page warning, refresh persistence, real model tool loop and original-file download.",
  );
} finally {
  await browser?.close();
  await server.close();
  await runtime.close();
  store.close();
}
