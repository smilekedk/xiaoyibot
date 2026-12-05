import { chromium, _electron as electron } from "playwright";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { pdf, docx } from "../test/document-fixtures.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/drag-attachments-ui-"));
const executablePath = process.argv[2] ? path.resolve(process.argv[2]) : null;
const inputs = path.join(directory, "input");
mkdirSync(inputs);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf8sAAAAASUVORK5CYII=",
  "base64",
);
for (const [name, bytes] of [
  ["拖入的图片.png", png],
  ["拖入的资料.txt", "DRAG_TEXT：这是拖进聊天区域的文件。"],
  ["拖入的报告.pdf", pdf(["DRAG_PDF local document"])],
  ["拖入的文档.docx", docx("DRAG_DOCX 中文文档内容。")],
  ["待移除.txt", "remove only this draft"],
  ["隔离草稿.txt", "ISOLATED_OTHER_CHAT"],
  ["延迟上传.txt", "PINNED_CONVERSATION"],
])
  writeFileSync(path.join(inputs, name), bytes);
mkdirSync(path.join(inputs, "文件夹"));
let store, runtime, server, browser, app, page, cdp;
const requests = [],
  errors = [];
const model = http.createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw),
      { messages } = body;
    requests.push(body);
    const sources = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n")
      .split("\n")
      .filter((line) => line.startsWith('{"name":'))
      .map(JSON.parse);
    const calls = messages.flatMap((m) => m.tool_calls || []);
    const read = new Set(
      messages
        .filter((m) => m.role === "tool")
        .map((m) => calls.find((c) => c.id === m.tool_call_id))
        .filter((c) => c?.function.name === "file_read")
        .map((c) => JSON.parse(c.function.arguments).path),
    );
    const next = sources.find(
      (file) => /\.(txt|docx|pdf)$/.test(file.path) && !read.has(file.path),
    );
    const who = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n")
      .match(/你是智能体 (.*?)，职责/)?.[1];
    const message = next
      ? {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `read-${requests.length}`,
              type: "function",
              function: {
                name: "file_read",
                arguments: JSON.stringify({ path: next.path }),
              },
            },
          ],
        }
      : { role: "assistant", content: `${who}：已读取拖入的文件与图片。` };
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: message.tool_calls ? "tool_calls" : "stop",
            message,
          },
        ],
      }),
    );
  } catch (e) {
    errors.push(e.stack);
    res.writeHead(500);
    res.end("mock failed");
  }
});
await new Promise((r) => model.listen(0, "127.0.0.1", r));
const openRuntime = () => {
  store = new Store(path.join(directory, "data"));
  runtime = new Runtime(store, new Vault(store.directory), {
    autostart: false,
    workspace: path.join(directory, "workspace"),
  });
};
openRuntime();
const owner = runtime.saveBot({
  id: store.all("bots")[0].id,
  name: "附件助理",
  provider: "custom",
  baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
  model: "fixture-drag",
  vision: true,
  apiKey: "MOCK-DRAG-KEY",
});
const other = runtime.saveBot({ name: "另一会话", vision: true });
const group = runtime.saveGroup({
  name: "文件协作群",
  leaderId: owner.id,
  members: [owner.id, other.id],
});
const launch = async () => {
  if (executablePath) {
    await runtime?.close();
    store?.close();
    runtime = null;
    store = null;
    app = await electron.launch({
      executablePath,
      env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
      timeout: 45000,
    });
    page = await app.firstWindow();
  } else {
    runtime.start();
    server = await serve(runtime, { port: 0 });
    browser ||= await chromium.launch({ channel: "msedge", headless: true });
    page ||= await browser.newPage();
    await page.goto(server.url);
  }
  await page.setViewportSize({ width: 1400, height: 1000 });
  page.on("pageerror", (e) => errors.push(e.message));
  await page
    .getByRole("button", { name: "任务中心", exact: true })
    .waitFor({ timeout: 45000 });
  cdp = await page.context().newCDPSession(page);
};
const row = (name) => page.locator(`.conversation-row[title="${name}"]`);
const get = (endpoint) =>
  page.evaluate(async (endpoint) => {
    const { token } = await (await fetch("/api/bootstrap")).json();
    return (
      await fetch(`/api/${endpoint}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
  }, endpoint);
const drag = async (selector, names, preview = false) => {
  const box = await page.locator(selector).boundingBox();
  assert.ok(box);
  const event = {
    x: Math.round(box.x + box.width / 2),
    y: Math.round(box.y + Math.min(box.height / 2, 120)),
    data: {
      items: [],
      files: names.map((name) => path.join(inputs, name)),
      dragOperationsMask: 1,
    },
  };
  await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", ...event });
  await cdp.send("Input.dispatchDragEvent", { type: "dragOver", ...event });
  if (preview === true) {
    await page.getByText("松开添加图片或文件", { exact: true }).waitFor();
    await page.screenshot({ path: path.join(directory, "drag-over-chat.png") });
  } else if (preview === "busy") {
    await page.getByText("正在处理附件，请稍候", { exact: true }).waitFor();
  }
  await cdp.send("Input.dispatchDragEvent", { type: "drop", ...event });
};
const ready = async (count) => {
  if (count)
    await page
      .locator(".draft-attachments .attachment-item")
      .nth(count - 1)
      .waitFor({ timeout: 45000 });
  await page
    .locator(".attachment-status")
    .waitFor({ state: "hidden", timeout: 45000 });
  assert.equal(
    await page.locator(".draft-attachments .attachment-item").count(),
    count,
  );
};
const waitCompleted = async (conversationId) => {
  const end = Date.now() + 45000;
  while (Date.now() < end) {
    const state = await get("state");
    const root = state.tasks.findLast(
      (t) => t.conversationId === conversationId && !t.parentId,
    );
    if (root?.status === "completed") return state;
    if (root?.status === "failed") assert.fail(root.error);
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.fail(JSON.stringify((await get("state")).tasks));
};
try {
  await launch();
  await row(owner.name).click();
  const originalUrl = page.url();
  await drag(".conversation-footer", ["拖入的资料.txt"]);
  assert.equal(page.url(), originalUrl);
  assert.equal((await get("state")).uploads.length, 0);
  await drag(".message-scroll", ["拖入的资料.txt", "拖入的图片.png"], true);
  await ready(2);
  assert.equal(
    (await get("state")).tasks.length,
    0,
    "drop previews files and does not send automatically",
  );
  await page.waitForFunction(
    () => document.querySelector(".draft-attachments img")?.naturalWidth > 0,
  );
  await drag(".composer textarea", ["待移除.txt"]);
  await ready(3);
  await page
    .getByRole("button", { name: "移除附件 待移除.txt", exact: true })
    .click();
  await page
    .getByRole("button", { name: "移除附件 待移除.txt", exact: true })
    .waitFor({ state: "hidden" });
  await row(other.name).click();
  await ready(0);
  await drag(".composer textarea", ["隔离草稿.txt"]);
  await ready(1);
  await row(owner.name).click();
  await ready(2);
  await page.reload();
  await row(owner.name).click();
  await ready(2);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await waitCompleted(`bot:${owner.id}`);
  await page.locator(".sent-attachments .attachment-item").nth(1).waitFor();
  assert.ok(
    requests.some((body) =>
      JSON.stringify(body.messages).includes("DRAG_TEXT"),
    ),
  );
  assert.ok(
    !requests.some((body) =>
      JSON.stringify(body.messages).includes("ISOLATED_OTHER_CHAT"),
    ),
  );
  assert.ok(
    requests.some((body) =>
      body.messages.some(
        (m) =>
          Array.isArray(m.content) &&
          m.content.some((p) => p.type === "image_url"),
      ),
    ),
  );
  await row(group.name).click();
  await drag(".message-scroll", [
    "拖入的报告.pdf",
    "拖入的文档.docx",
    "拖入的图片.png",
    "拖入的资料.txt",
  ]);
  await ready(4);
  assert.equal(
    (await get("state")).uploads.filter(
      (u) => u.conversationId === `group:${group.id}`,
    ).length,
    4,
  );
  await page.screenshot({
    path: path.join(directory, "group-dragged-attachments.png"),
  });
  await drag(".message-scroll", ["文件夹"]);
  await page
    .getByText("请打开文件夹后选择其中的文件，暂不支持直接拖入文件夹。", {
      exact: true,
    })
    .waitFor();
  await ready(4);
  // Hold an actual upload while the user switches chats: its destination must
  // stay pinned, and a second drop must explain why it cannot be accepted yet.
  let releaseUpload, uploadStarted;
  const uploadGate = new Promise((r) => {
    releaseUpload = r;
  });
  const started = new Promise((r) => {
    uploadStarted = r;
  });
  const uploadRoute = /\/api\/(?:run\/[^/]+\/)?uploads\?/;
  await page.route(uploadRoute, async (route) => {
    uploadStarted();
    await uploadGate;
    await route.continue();
  });
  await drag(".message-scroll", ["延迟上传.txt"]);
  await Promise.race([
    started,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error("Upload interception did not start")),
        8000,
      ),
    ),
  ]);
  await row(other.name).click();
  await drag(".composer textarea", ["待移除.txt"], "busy");
  releaseUpload();
  await page.locator(".attachment-status").waitFor({ state: "hidden" });
  await page.unroute(uploadRoute);
  await ready(1);
  await row(group.name).click();
  await ready(5);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await waitCompleted(`group:${group.id}`);
  const messages = await get(
    `messages?conversation=${encodeURIComponent(`group:${group.id}`)}`,
  );
  assert.equal(
    new Set(
      messages
        .filter((m) => m.role === "assistant" && !m.interim)
        .map((m) => m.botId),
    ).size,
    2,
  );
  const allRequests = JSON.stringify(requests);
  for (const marker of ["DRAG_DOCX", "DRAG_PDF", "PINNED_CONVERSATION"])
    assert.ok(allRequests.includes(marker), marker);
  assert.ok(!allRequests.includes("ISOLATED_OTHER_CHAT"));
  await page.locator(".sent-attachments .attachment-item").nth(4).waitFor();
  await page.screenshot({
    path: path.join(directory, "dragged-files-sent.png"),
  });
  const download = page.getByRole("link", {
    name: "下载附件 拖入的报告.pdf",
    exact: true,
  });
  const downloaded = await page.evaluate(
    async (url) => {
      const response = await fetch(url);
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        status: response.status,
        magic: String.fromCharCode(...bytes.slice(0, 4)),
      };
    },
    await download.getAttribute("href"),
  );
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.magic, "%PDF");
  if (app) {
    await app.close();
    app = null;
  } else {
    await server.close();
    server = null;
    await runtime.close();
    store.close();
    openRuntime();
  }
  await launch();
  await row(other.name).click();
  await ready(1);
  await row(group.name).click();
  await page.locator(".sent-attachments .attachment-item").nth(4).waitFor();
  assert.deepEqual(errors, []);
  const report = {
    directory,
    packaged: Boolean(executablePath),
    passed: true,
    nativeFilePayload: true,
    wholeConversationDrop: true,
    inputDrop: true,
    multipleFilesAndImage: true,
    pdfAndWordReadByGroup: true,
    previewAndRemove: true,
    manualSend: true,
    attachmentOnlyMessage: true,
    otherConversationIsolated: true,
    inFlightUploadPinned: true,
    busyDropExplained: true,
    folderDropExplained: true,
    outsideDropDoesNotNavigate: true,
    restartDraftsAndMessages: true,
    originalFileDownload: true,
    modelRequests: requests.length,
    errors,
  };
  writeFileSync(
    path.join(directory, "report.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} catch (e) {
  await page
    ?.screenshot({ path: path.join(directory, "failure.png") })
    .catch(() => {});
  console.error(directory);
  throw e;
} finally {
  await app?.close();
  await browser?.close();
  await server?.close();
  await runtime?.close();
  store?.close();
  model.closeAllConnections();
  await new Promise((r) => model.close(r));
}
