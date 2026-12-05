import { connectSharedModel } from "./model-library-ui.mjs";
import { _electron as electron } from "playwright";
import { mkdirSync, mkdtempSync, existsSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { runProcess } from "../server/tools.mjs";
import { docx, xlsx, pptx } from "../test/document-fixtures.mjs";
import { textImage, scannedPdf } from "../test/ocr-fixtures.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/desktop-"));
const executablePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : undefined;
const launch = () =>
  electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: ["."] }),
    env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
    timeout: 45000,
  });
let app;
async function quitAndCheckExecutor() {
  // Exercise the native quit path while keeping the debugger connected until
  // the executor has finished its shutdown handshake.
  const closed = app.waitForEvent("close", { timeout: 15000 });
  await app.evaluate(({ app }) => {
    setTimeout(() => app.quit(), 0);
  });
  await closed;
  app = null;
  assert.equal(
    existsSync(path.join(directory, "data", "executor.lock")),
    false,
  );
}
try {
  app = await launch();
  let page = await app.firstWindow();
  await page.locator(".app-shell").waitFor({ timeout: 45000 });
  await page.getByRole("button", { name: "设置工作目录", exact: true }).click();
  const workspaceDialog = page.getByRole("dialog", {
    name: "设置 Bot 工作区目录",
    exact: true,
  });
  await workspaceDialog
    .getByLabel("本地工作目录（文件夹）", { exact: true })
    .fill(path.join(directory, "work"));
  await workspaceDialog
    .getByRole("button", { name: "保存工作目录", exact: true })
    .click();
  await workspaceDialog.waitFor({ state: "hidden" });
  const workspaceId = await page.evaluate(async () => {
    const { token } = await (await fetch("/api/bootstrap")).json();
    const state = await (
      await fetch("/api/state", {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    return state.botWorkspaces.find((workspace) => workspace.configured)?.id;
  });
  assert.ok(workspaceId);
  await page.getByText("把目标交给小易").waitFor({ timeout: 45000 });
  assert.equal(
    (await page.evaluate(() => window.xiaoyiDesktop.info())).desktop,
    true,
  );
  await connectSharedModel(page, {
    name: "桌面共享连接",
    baseUrl: "http://127.0.0.1:9/v1",
    model: "desktop-fixture-model",
    apiKey: "desktop-fixture-key",
  });
  await page.getByRole("button", { name: "Bot 设置", exact: true }).click();
  let botDialog = page.getByRole("dialog");
  await botDialog
    .getByLabel("工作指令模板", { exact: true })
    .selectOption("writer-zh");
  await botDialog.getByLabel("选模方式", { exact: true }).selectOption("fixed");
  await botDialog
    .getByLabel("固定使用的共享模型", { exact: true })
    .selectOption({ label: "桌面共享连接 · desktop-fixture-model" });
  await botDialog
    .getByRole("button", { name: "保存 Bot", exact: true })
    .click();
  await botDialog.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("button", { name: "创建 Bot", exact: true }).click();
  botDialog = page.getByRole("dialog");
  await botDialog.getByLabel("Bot 名称", { exact: true }).fill("桌面翻译助理");
  await botDialog
    .getByLabel("Bot 类型", { exact: true })
    .selectOption("member");
  await botDialog
    .getByLabel("所属 Bot 工作区", { exact: true })
    .selectOption(workspaceId);
  await botDialog
    .getByLabel("工作指令模板", { exact: true })
    .selectOption("translator");
  assert.equal(
    await botDialog.getByLabel("选模方式", { exact: true }).inputValue(),
    "auto",
  );
  assert.equal(
    await botDialog.getByLabel("API Key", { exact: true }).count(),
    0,
  );
  await botDialog
    .getByRole("button", { name: "保存 Bot", exact: true })
    .click();
  await botDialog.waitFor({ state: "hidden" });
  await page.locator(".bot-nav").filter({ hasText: "桌面翻译助理" }).click();
  await page.getByLabel("选择图片或文件", { exact: true }).setInputFiles({
    name: "桌面附件.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("附件应在桌面程序重启后继续保留。"),
  });
  await page
    .getByRole("button", { name: "移除附件 桌面附件.txt", exact: true })
    .waitFor();
  await page.locator(".attachment-status").waitFor({ state: "hidden" });
  await page.getByLabel("选择图片或文件", { exact: true }).setInputFiles([
    { name: "桌面资料.pdf", mimeType: "application/pdf", buffer: scannedPdf() },
    {
      name: "桌面扫描.png",
      mimeType: "image/png",
      buffer: textImage().toBuffer("image/png"),
    },
    {
      name: "桌面正文.docx",
      mimeType: "application/octet-stream",
      buffer: docx(),
    },
    {
      name: "桌面预算.xlsx",
      mimeType: "application/octet-stream",
      buffer: await xlsx(),
    },
    {
      name: "桌面计划.pptx",
      mimeType: "application/octet-stream",
      buffer: pptx(),
    },
  ]);
  await page
    .locator(".draft-attachments .extraction-status.extraction-ready")
    .nth(4)
    .waitFor({ timeout: 90000 });
  await page.locator(".attachment-status").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  await page.getByRole("button", { name: "添加媒体 API", exact: true }).click();
  const mediaDialog = page.getByRole("dialog", {
    name: "添加媒体 API",
    exact: true,
  });
  assert.equal(
    await mediaDialog
      .getByLabel("生成模型 / 接入点 ID", { exact: true })
      .inputValue(),
    "doubao-seedream-5-0-pro-260628",
  );
  await mediaDialog
    .getByLabel("媒体 API Key", { exact: true })
    .fill("desktop-media-fixture-key");
  await mediaDialog
    .getByRole("button", { name: "保存媒体 API", exact: true })
    .click();
  await mediaDialog.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "记忆", exact: true }).click();
  await page.getByRole("button", { name: "添加记忆", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("内容类型", { exact: true })
    .selectOption("preference");
  await dialog.getByLabel("可访问范围", { exact: true }).selectOption("global");
  await dialog.getByLabel("记忆标题").fill("桌面重启验证");
  await dialog
    .getByLabel("内容", { exact: true })
    .fill("通用偏好：回答优先使用中文；关闭并重启应用后保留。");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByText("桌面重启验证", { exact: true }).waitFor();
  if (process.platform === "win32") {
    const processId = await app.evaluate(() => process.pid);
    const result = await runProcess(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.resolve("server/desktop.ps1"),
      ],
      {
        input: Buffer.from(
          JSON.stringify({ operation: "inspect", processId }),
        ).toString("base64"),
        timeout: 20000,
      },
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).processId, processId);
  }
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].close(),
  );
  assert.equal(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].isVisible(),
    ),
    false,
  );
  assert.equal(
    await page.evaluate(async () => (await fetch("/api/bootstrap")).ok),
    true,
  );
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].show(),
  );
  await quitAndCheckExecutor();
  app = await launch();
  page = await app.firstWindow();
  await page
    .getByRole("button", { name: "记忆", exact: true })
    .waitFor({ timeout: 45000 });
  await page.getByRole("button", { name: "记忆", exact: true }).click();
  await page.getByText("桌面重启验证", { exact: true }).waitFor();
  await page.getByText(/^正在加载[.…]+$/).waitFor({ state: "hidden" });
  await page.screenshot({ path: "test-output/desktop.png", fullPage: true });
  const restored = await page.evaluate(async () => {
    const { token } = await (await fetch("/api/bootstrap")).json();
    return (
      await fetch("/api/state", {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
  });
  assert.equal(restored.bots.length, 2);
  assert.equal(restored.botWorkspaces.length, 1);
  assert.equal(restored.botWorkspaces[0].id, workspaceId);
  assert.equal(
    restored.botWorkspaces[0].directory,
    path.join(directory, "work"),
  );
  assert.ok(restored.bots.every((bot) => bot.botWorkspaceId === workspaceId));
  assert.equal(restored.memories[0].scopeVersion, 1);
  assert.equal(restored.memories[0].status, "confirmed");
  assert.equal(restored.memories[0].category, "preference");
  assert.equal(restored.bots[0].role, "写作助手（中文）");
  assert.equal(restored.bots[1].role, "翻译助理");
  assert.equal(
    restored.bots[0].modelConnectionId,
    restored.bots[1].modelConnectionId,
  );
  assert.equal(restored.bots[1].hasKey, true);
  assert.match(restored.bots[1].instructions, /逐段对照原文/);
  await page.locator(".bot-nav").filter({ hasText: "桌面翻译助理" }).click();
  await page
    .getByRole("button", { name: "移除附件 桌面附件.txt", exact: true })
    .waitFor();
  assert.equal(restored.uploads[0].name, "桌面附件.txt");
  assert.equal(restored.uploads.length, 6);
  assert.ok(
    restored.uploads
      .slice(1)
      .every((item) => item.extraction?.status === "ready"),
  );
  assert.equal(
    restored.uploads.find((item) => item.name === "桌面资料.pdf").extraction
      .ocrPages,
    1,
  );
  assert.equal(
    restored.uploads.find((item) => item.name === "桌面扫描.png").extraction
      .ocr,
    true,
  );
  assert.equal(restored.mediaConnections.length, 1);
  assert.equal(restored.mediaConnections[0].hasKey, true);
  assert.equal(
    restored.mediaConnections[0].model,
    "doubao-seedream-5-0-pro-260628",
  );
  assert.ok(!JSON.stringify(restored).includes("desktop-media-fixture-key"));
  await page
    .locator(".draft-attachments .extraction-status.extraction-ready")
    .nth(4)
    .waitFor();
  await quitAndCheckExecutor();
  console.log(
    `Desktop smoke passed: isolated backend, native UI inspection, tray hide, graceful exit, persisted memory, OCR of scanned PDF and image, Office parsing, and encrypted media API configuration after restart. ${executablePath ? "Packaged build." : "Development build."}`,
  );
} finally {
  await app?.close();
}
