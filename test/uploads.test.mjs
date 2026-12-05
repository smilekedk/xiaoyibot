import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { docx, pdf, xlsx, pptx } from "./document-fixtures.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf8sAAAAASUVORK5CYII=",
  "base64",
);
const say = (content) => ({ role: "assistant", content });
async function fixture(t, complete = async () => say("附件测试完成")) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/uploads-"));
  const store = new Store(directory);
  const runtime = new Runtime(store, new Vault(directory), {
    autostart: false,
    workspace: path.join(directory, "workspace"),
    complete,
  });
  const server = await serve(runtime, { port: 0 });
  const { token } = await (await fetch(`${server.url}/api/bootstrap`)).json();
  const f = {
    directory,
    store,
    runtime,
    server,
    token,
    bot: store.all("bots")[0],
  };
  f.api = async (
    endpoint,
    body,
    method = body === undefined ? "GET" : "POST",
  ) => {
    const response = await fetch(`${f.server.url}/api/${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${f.token}`,
        "Content-Type": "application/json",
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  f.upload = async (name, bytes, conversationId = `bot:${f.bot.id}`) => {
    const response = await fetch(
      `${f.server.url}/api/uploads?conversation=${encodeURIComponent(conversationId)}&name=${encodeURIComponent(name)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${f.token}`,
          "Content-Type": "application/octet-stream",
        },
        body: bytes,
      },
    );
    return { status: response.status, body: await response.json() };
  };
  t.after(async () => {
    await f.server.close();
    await f.runtime.close();
    f.store.close();
  });
  return f;
}

test("chat attachments reach real file tools and visual model input, persist as references, and download from the original workspace", async (t) => {
  const requests = [];
  let textPath;
  const f = await fixture(t, async (_bot, messages) => {
    requests.push(messages);
    if (messages.some((item) => item.role === "tool"))
      return say("已读取真实附件内容");
    return {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "read",
          type: "function",
          function: {
            name: "file_read",
            arguments: JSON.stringify({ path: textPath }),
          },
        },
      ],
    };
  });
  f.runtime.saveBot({ id: f.bot.id, vision: true });
  const text = await f.upload(
    "中文资料.txt",
    Buffer.from("attachment-text-fixture：用户提供的资料"),
  );
  const image = await f.upload("截图.png", png);
  assert.equal(text.status, 200);
  assert.equal(image.status, 200);
  textPath = text.body.path;
  assert.equal(image.body.mime, "image/png");
  assert.equal(
    (await fetch(`${f.server.url}/api/attachment/${image.body.id}`)).status,
    401,
  );
  const sent = await f.api("chat", {
    botId: f.bot.id,
    content: "",
    attachmentIds: [text.body.id, image.body.id],
  });
  assert.equal(sent.status, 200);
  await f.runtime.run(sent.body.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", sent.body.id).status, "completed");
  assert.ok(
    requests[0].some(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some(
          (item) =>
            item.image_url?.url ===
            `data:image/png;base64,${png.toString("base64")}`,
        ),
    ),
  );
  assert.ok(
    JSON.stringify(requests.at(-1)).includes("attachment-text-fixture"),
  );
  const history = f.store.messages(`bot:${f.bot.id}`);
  assert.equal(history[0].attachments.length, 2);
  assert.ok(
    !JSON.stringify({
      history,
      task: f.store.get("tasks", sent.body.id),
      calls: f.store.calls(sent.body.id),
    }).includes(png.toString("base64")),
  );
  assert.equal(
    (await f.api(`uploads/${image.body.id}`, undefined, "DELETE")).status,
    400,
  );
  assert.equal(
    (
      await f.api("chat", {
        botId: f.bot.id,
        content: "重复发送",
        attachmentIds: [image.body.id],
      })
    ).status,
    400,
  );
  await f.runtime.setWorkspace(path.join(f.directory, "另一工作区域"));
  const download = await fetch(
    `${f.server.url}/api/attachment/${image.body.id}?token=${f.token}&preview=1`,
  );
  assert.equal(download.headers.get("content-type"), "image/png");
  assert.equal(
    download.headers.get("content-disposition").startsWith("inline"),
    true,
  );
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);
});

test("uploads enforce conversation, file permissions, size/count limits and safe filenames; removing drafts removes only their own copies", async (t) => {
  const f = await fixture(t);
  const a = await f.upload("../../CON.txt", Buffer.from("first"));
  const b = await f.upload("../../CON.txt", Buffer.from("second"));
  assert.equal(a.status, 200);
  assert.equal(a.body.name, "附件_CON.txt");
  assert.notEqual(a.body.path, b.body.path);
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, a.body.path), "utf8"),
    "first",
  );
  const other = f.runtime.saveBot({ name: "另一个 Bot" });
  assert.equal(
    (
      await f.api("chat", {
        botId: other.id,
        content: "越界附件",
        attachmentIds: [a.body.id],
      })
    ).status,
    400,
  );
  f.runtime.saveBot({ id: f.bot.id, permissions: { files: false } });
  assert.equal(
    (
      await f.api("chat", {
        botId: f.bot.id,
        content: "权限关闭",
        attachmentIds: [a.body.id],
      })
    ).status,
    400,
  );
  assert.equal(f.store.get("uploads", a.body.id).status, "draft");
  f.runtime.saveBot({ id: f.bot.id, permissions: { files: true } });
  assert.equal(
    (await f.upload("大文件.bin", Buffer.alloc(10_000_001))).status,
    400,
  );
  assert.equal(
    (
      await f.upload(
        "大图片.png",
        Buffer.concat([png, Buffer.alloc(5_000_001)]),
      )
    ).status,
    400,
  );
  for (let index = 0; index < 4; index++)
    assert.equal(
      (await f.upload(`${index}.txt`, Buffer.from("file"))).status,
      200,
    );
  assert.equal((await f.upload("第七个.txt", Buffer.from("file"))).status, 400);
  assert.equal(
    (await f.api(`uploads/${a.body.id}`, undefined, "DELETE")).status,
    200,
  );
  assert.equal(existsSync(path.join(f.runtime.workspace, a.body.path)), false);
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, b.body.path), "utf8"),
    "second",
  );
  assert.equal(
    (await f.upload("wrong.txt", Buffer.from("file"), "bot:missing")).status,
    400,
  );
  assert.equal(
    (await f.upload("wrong.txt", Buffer.from("file"), `bot:${f.bot.id}:extra`))
      .status,
    400,
  );
});

test("aggregate attachment size and an in-flight upload cannot bypass the selected workspace", async (t) => {
  const f = await fixture(t);
  const first = await f.upload("one.bin", Buffer.alloc(8_000_000, 65));
  const second = await f.upload("two.bin", Buffer.alloc(8_000_000, 66));
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(
    (await f.upload("three.bin", Buffer.alloc(8_000_000, 67))).status,
    400,
  );
  let release, signalStarted;
  const started = new Promise((resolve) => {
    signalStarted = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const request = {
    headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from("first");
      signalStarted();
      await gate;
      yield Buffer.from("last");
    },
  };
  const pending = f.runtime.uploads.receive(
    request,
    `bot:${f.bot.id}`,
    "inflight.txt",
  );
  await started;
  try {
    await assert.rejects(
      f.runtime.setWorkspace(path.join(f.directory, "moved")),
      /正在上传/,
    );
  } finally {
    release();
  }
  const saved = await pending;
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, saved.path), "utf8"),
    "firstlast",
  );
  const pdf = await f.upload(
    "说明.pdf",
    Buffer.from("%PDF-1.4 binary document"),
  );
  assert.equal(pdf.status, 200);
  assert.equal(pdf.body.extraction.status, "error");
  const parsed = await f.runtime.tools
    .get("file_read")
    .run({ path: pdf.body.path });
  assert.equal(parsed.extraction.status, "error");
  assert.equal(parsed.content, "");
});

test("attachments propagate to delegated work and mid-task corrections without bypassing image protection", async (t) => {
  const requests = [];
  const f = await fixture(t, async (_bot, messages) => {
    requests.push(messages);
    return say("已检查附件状态");
  });
  const reviewer = f.runtime.saveBot({ name: "协作者", vision: true });
  const group = f.runtime.saveGroup({
    name: "附件协作组",
    members: [f.bot.id, reviewer.id],
    leaderId: f.bot.id,
  });
  const conversationId = `group:${group.id}`;
  const first = await f.upload(
    "首次.txt",
    Buffer.from("first"),
    conversationId,
  );
  const root = await f.api("chat", {
    conversationId,
    content: "处理资料",
    attachmentIds: [first.body.id],
  });
  const child = f.runtime.enqueue({
    botId: reviewer.id,
    conversationId,
    parentId: root.body.id,
    goal: "核对资料",
  });
  assert.deepEqual(child.attachmentIds, [first.body.id]);
  const second = await f.upload("补充.png", png, conversationId);
  const corrected = await f.api("chat", {
    conversationId,
    mode: "steer",
    content: "加入新图片",
    attachmentIds: [second.body.id],
  });
  assert.equal(corrected.body.id, root.body.id);
  assert.deepEqual(f.store.get("tasks", child.id).attachmentIds, [
    first.body.id,
    second.body.id,
  ]);
  f.store.put("approvals", {
    id: "security-fixture",
    type: "credential",
    status: "pending",
  });
  await f.runtime.run(child.id, new AbortController().signal);
  assert.ok(!JSON.stringify(requests).includes("data:image/"));
  assert.ok(JSON.stringify(requests).includes(second.body.path));
  f.store.delete("approvals", "security-fixture");
  const textOnly = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "检查图片",
    attachmentIds: [second.body.id],
  });
  await f.runtime.run(textOnly.id, new AbortController().signal);
  assert.ok(!JSON.stringify(requests.at(-1)).includes("data:image/"));
});

test("document attachments auto-parse on upload and reach the model through built-in file_read without extra tools", async (t) => {
  const requests = [];
  const f = await fixture(t, async (_bot, messages) => {
    requests.push(messages);
    if (messages.some((message) => message.role === "tool"))
      return say("四份文档已读取");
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
        id: `read-doc-${i}`,
        type: "function",
        function: {
          name: "file_read",
          arguments: JSON.stringify({ path: source.path }),
        },
      })),
    };
  });
  const files = [];
  for (const [name, bytes] of [
    ["正文.docx", docx()],
    ["正文.pdf", pdf()],
    ["预算.xlsx", await xlsx()],
    ["计划.pptx", pptx()],
  ]) {
    const uploaded = await f.upload(name, bytes);
    assert.equal(uploaded.status, 200);
    assert.equal(uploaded.body.extraction.status, "ready");
    assert.ok(!JSON.stringify(uploaded.body).includes("中文文档内容"));
    files.push(uploaded.body);
  }
  const task = await f.api("chat", {
    botId: f.bot.id,
    content: "总结文档并核对表格。",
    attachmentIds: files.map((item) => item.id),
  });
  await f.runtime.run(task.body.id, new AbortController().signal);
  assert.equal(f.store.get("tasks", task.body.id).status, "completed");
  const seen = JSON.stringify(requests.at(-1));
  for (const text of [
    "中文文档内容",
    "PDF fixture first page",
    "1250",
    "核对历史来源",
  ])
    assert.ok(seen.includes(text));
  assert.equal(
    f.store.messages(`bot:${f.bot.id}`)[0].attachments[0].extraction.status,
    "ready",
  );
  assert.ok(
    !JSON.stringify((await f.api("state")).body).includes(
      "PDF fixture first page",
    ),
  );
});

test("unsent drafts and sent attachment links survive executor restarts", async (t) => {
  const f = await fixture(t);
  const file = await f.upload("重启保留.txt", Buffer.from("restart-fixture"));
  await f.server.close();
  await f.runtime.close();
  f.store.close();
  f.store = new Store(f.directory);
  f.runtime = new Runtime(f.store, new Vault(f.directory), {
    autostart: false,
  });
  f.server = await serve(f.runtime, { port: 0 });
  f.token = (await (await fetch(`${f.server.url}/api/bootstrap`)).json()).token;
  const state = await f.api("state");
  assert.equal(state.body.uploads[0].id, file.body.id);
  const sent = await f.api("chat", {
    botId: f.bot.id,
    content: "继续读取",
    attachmentIds: [file.body.id],
  });
  assert.equal(sent.status, 200);
  const download = await fetch(
    `${f.server.url}/api/attachment/${file.body.id}?token=${f.token}`,
  );
  assert.equal(await download.text(), "restart-fixture");
});
