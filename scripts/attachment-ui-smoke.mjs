import { chromium } from "playwright";
import { mkdirSync, mkdtempSync, existsSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf8sAAAAASUVORK5CYII=",
  "base64",
);
mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/attachment-ui-"));
const store = new Store(directory);
const requests = [];
const runtime = new Runtime(store, new Vault(directory), {
  workspace: path.join(directory, "workspace"),
  complete: async (_bot, messages) => {
    requests.push(messages);
    const sources = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n")
      .split("\n")
      .filter((line) => line.startsWith('{"name":'))
      .map((line) => JSON.parse(line));
    const text = sources.find((item) => item.path.endsWith(".txt"));
    if (text && !messages.some((message) => message.role === "tool"))
      return {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "read-attachment",
            type: "function",
            function: {
              name: "file_read",
              arguments: JSON.stringify({ path: text.path }),
            },
          },
        ],
      };
    return {
      role: "assistant",
      content: text ? "已读取附件资料，并收到图片。" : "图片附件已收到。",
    };
  },
});
const bot = runtime.saveBot({ id: store.all("bots")[0].id, vision: true });
const other = runtime.saveBot({ name: "另一个助手" });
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
  assert.equal(
    await page
      .getByRole("button", { name: "发送消息", exact: true })
      .isDisabled(),
    true,
  );
  await page.getByLabel("选择图片或文件", { exact: true }).setInputFiles([
    {
      name: "中文资料.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("attachment-ui-fixture：请依据这份资料完成工作。"),
    },
    { name: "样例截图.png", mimeType: "image/png", buffer: png },
  ]);
  await page.locator(".draft-attachments .attachment-item").nth(1).waitFor();
  await page.locator(".attachment-status").waitFor({ state: "hidden" });
  await page.waitForFunction(
    () => document.querySelector(".draft-attachments img")?.naturalWidth > 0,
  );
  assert.equal(
    await page
      .getByRole("button", { name: "发送消息", exact: true })
      .isEnabled(),
    true,
  );
  await page.reload();
  await page.locator(".draft-attachments .attachment-item").nth(1).waitFor();
  await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["throwaway"], "待移除.txt", { type: "text/plain" }),
    );
    document.querySelector(".composer").dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
      }),
    );
  });
  await page
    .getByRole("button", { name: "移除附件 待移除.txt", exact: true })
    .waitFor();
  await page.locator(".attachment-status").waitFor({ state: "hidden" });
  const discarded = store
    .all("uploads")
    .find((file) => file.name === "待移除.txt");
  await page
    .getByRole("button", { name: "移除附件 待移除.txt", exact: true })
    .click();
  await page
    .getByRole("button", { name: "移除附件 待移除.txt", exact: true })
    .waitFor({ state: "hidden" });
  assert.equal(existsSync(path.join(runtime.workspace, discarded.path)), false);
  await page.locator(".bot-nav").filter({ hasText: other.name }).click();
  assert.equal(
    await page.locator(".draft-attachments .attachment-item").count(),
    0,
  );
  await page.evaluate((base64) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(
        [Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))],
        "粘贴截图.png",
        { type: "image/png" },
      ),
    );
    document.querySelector('[aria-label="给 Bot 发消息"]').dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      }),
    );
  }, png.toString("base64"));
  await page
    .getByRole("button", { name: "移除附件 粘贴截图.png", exact: true })
    .waitFor();
  await page
    .getByText(
      "图片文字会自动通过本地 OCR 读取；理解画面内容还需开启视觉输入并使用支持图片的模型。",
      {
        exact: true,
      },
    )
    .waitFor();
  await page.locator(".bot-nav").filter({ hasText: bot.name }).click();
  await page.locator(".draft-attachments .attachment-item").nth(1).waitFor();
  assert.equal(
    await page
      .getByRole("button", { name: "移除附件 粘贴截图.png", exact: true })
      .count(),
    0,
  );
  await page.screenshot({
    path: "test-output/chat-attachments-draft.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page
    .getByText("已读取附件资料，并收到图片。", { exact: true })
    .waitFor({ timeout: 15000 });
  assert.ok(
    requests.some((messages) =>
      JSON.stringify(messages).includes("attachment-ui-fixture"),
    ),
  );
  assert.ok(
    requests[0].some(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "image_url"),
    ),
  );
  assert.equal(
    await page.locator(".draft-attachments .attachment-item").count(),
    0,
  );
  await page.reload();
  await page.locator(".sent-attachments .attachment-item").nth(1).waitFor();
  await page.waitForFunction(
    () => document.querySelector(".sent-attachments img")?.naturalWidth > 0,
  );
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page
      .getByRole("link", { name: "下载附件 中文资料.txt", exact: true })
      .click(),
  ]);
  assert.equal(download.suggestedFilename(), "中文资料.txt");
  await page.screenshot({
    path: "test-output/chat-attachments-sent.png",
    fullPage: true,
  });
  assert.deepEqual(errors, []);
  console.log(
    "Attachment UI passed: file picker, drop, pasted image, removal, draft reload and conversation isolation, attachment-only message, real file tool, visual request, saved preview and download.",
  );
} finally {
  await browser?.close();
  await server.close();
  await runtime.close();
  store.close();
}
