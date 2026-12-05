import { chromium, _electron as electron } from "playwright";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { serve } from "../server/http.mjs";
import { evidenceMessages } from "../test/model-evidence.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/group-chat-ui-"));
const executablePath = process.argv[2] ? path.resolve(process.argv[2]) : null;
let store, runtime, server, browser, app, page, profile, invited;
const requests = [],
  errors = [];
const call = (name, args) => ({
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: name,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
const say = (content) => ({ role: "assistant", content });
const model = http.createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw),
      messages = evidenceMessages(body.messages);
    requests.push({
      model: body.model,
      discussion: messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n")
        .includes("当前是群聊回应环节"),
    });
    const who = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n")
      .match(/你是智能体 (.*?)，职责/)?.[1];
    const calls = messages.flatMap((m) => m.tool_calls || []);
    const results = messages
      .filter((m) => m.role === "tool")
      .map((m) => ({
        name: calls.find((c) => c.id === m.tool_call_id)?.function.name,
        result: JSON.parse(m.content),
      }));
    // Completed conversation history may now be present. Route the fixture
    // model by the current goal, not words in an older user's message.
    const goal =
      messages
        .findLast(
          (m) =>
            m.role === "user" &&
            typeof m.content === "string" &&
            m.content.includes("当前目标：\n"),
        )
        ?.content.split("当前目标：\n")
        .at(-1) ||
      messages
        .filter((m) => m.role === "user")
        .map((m) => m.content)
        .join("\n");
    let reply;
    if (requests.at(-1).discussion) {
      assert.ok(
        !body.tools.some((tool) => tool.function.name === "create_bot"),
      );
      await new Promise((r) => setTimeout(r, 180));
      reply = say(`${who}：在，我会按自己的专长参与协作。`);
    } else if (goal.includes("扩充验证")) {
      const created = results.find((r) => r.name === "create_bot");
      const delegated = results.find((r) => r.name === "delegate_task");
      const collected = results.find(
        (r) =>
          r.name === "wait_for_tasks" &&
          Array.isArray(r.result) &&
          r.result.some((r) => r.botId === created?.result.botId),
      );
      reply = !created
        ? call("create_bot", {
            name: "新加入的写作助手",
            presetId: "writer-zh",
            modelProfileId: profile.id,
          })
        : !delegated
          ? call("delegate_task", {
              botId: created.result.botId,
              task: "交付验证：写入 new-bot-report.txt，内容为 新成员已按独立模型完成工作",
            })
          : !collected
            ? call("wait_for_tasks", { taskIds: [delegated.result.taskId] })
            : say(
                "已创建写作助手并加入本群，新成员已完成任务，交付文件 new-bot-report.txt。",
              );
    } else if (goal.includes("交付验证")) {
      reply = results.some((r) => r.name === "file_write")
        ? say("新成员已完成写作，文件 new-bot-report.txt 已保存。")
        : call("file_write", {
            path: "new-bot-report.txt",
            content: "新成员已按独立模型完成工作",
            expectedHash: "",
          });
    } else if (goal.includes("邀请验证")) {
      reply = results.some((r) => r.name === "add_bot_to_group")
        ? say("已邀请候补助手加入本群。")
        : call("add_bot_to_group", { botId: invited.id });
    } else reply = say(`${who}：收到，大家都可以在群里交流。`);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: reply.tool_calls ? "tool_calls" : "stop",
            message: reply,
          },
        ],
      }),
    );
  } catch (error) {
    errors.push(error.stack);
    res.writeHead(500);
    res.end("mock failure");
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
  name: "群管理员",
  provider: "custom",
  baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
  model: "fixture-admin",
  apiKey: "LOCAL-MOCK-KEY",
  permissions: { files: true, shell: "deny", desktop: "deny", browser: "deny" },
});
const members = [
  owner,
  ...Array.from({ length: 7 }, (_, n) =>
    runtime.saveBot({
      name: `专长助手 ${n + 1}`,
      role: [
        "中文写作",
        "英文写作",
        "选题调研",
        "事实核对",
        "翻译",
        "图片制作",
        "文章发布",
      ][n],
      model: `fixture-member-${n + 1}`,
    }),
  ),
];
invited = runtime.saveBot({ name: "候补助手", model: "fixture-new-writer" });
profile = runtime.modelConnections
  .agentCandidates()
  .find((p) => p.model === invited.model);
const group = runtime.saveGroup({
  name: "八成员群聊验证",
  members: members.map((b) => b.id),
  leaderId: owner.id,
  reviewerId: members[3].id,
  iconId: "team",
});
const conversation = `group:${group.id}`;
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
  await page.setViewportSize({ width: 1420, height: 1080 });
  page.on("pageerror", (e) => errors.push(e.message));
  await page
    .locator(`.conversation-row[title="${group.name}"]`)
    .click({ timeout: 45000 });
};
const get = (endpoint) =>
  page.evaluate(async (endpoint) => {
    const { token } = await (await fetch("/api/bootstrap")).json();
    return (
      await fetch(`/api/${endpoint}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
  }, endpoint);
const until = async (predicate) => {
  const end = Date.now() + 45000;
  while (Date.now() < end) {
    const state = await get("state");
    if (predicate(state)) return state;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.fail(
    JSON.stringify(
      (await get("state")).tasks.map(({ goal, status, error }) => ({
        goal,
        status,
        error,
      })),
    ),
  );
};
const send = async (content) => {
  await page.getByLabel("给 Bot 发消息", { exact: true }).fill(content);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
};
const settings = async () => {
  await page
    .locator(".chat-header")
    .getByRole("button", { name: "群组设置", exact: true })
    .click();
  return page.getByRole("dialog");
};
try {
  await launch();
  assert.equal(await page.getByLabel("选择群组接收者").inputValue(), "");
  await send("招呼验证：大家好，还有人在吗？");
  await page.getByRole("button", { name: "展开工作进度", exact: true }).click();
  await page
    .getByLabel("协作工作进度")
    .getByText("群聊回应", { exact: true })
    .first()
    .waitFor();
  await until((s) =>
    s.tasks.some(
      (t) =>
        !t.parentId && t.goal.includes("招呼验证") && t.status === "completed",
    ),
  );
  const messages = await get(
    `messages?conversation=${encodeURIComponent(conversation)}`,
  );
  assert.equal(
    new Set(messages.filter((m) => m.role === "assistant").map((m) => m.botId))
      .size,
    8,
  );
  await page.locator(".message.assistant").nth(7).waitFor();
  assert.equal(
    await page.locator(".message.assistant .message-author").count(),
    8,
  );
  await page.screenshot({
    path: path.join(directory, "eight-member-replies.png"),
  });
  let dialog = await settings();
  await dialog.getByText("选择成员 · 8/8", { exact: true }).waitFor();
  await dialog
    .locator(".member-picker button")
    .filter({ hasText: "候补助手" })
    .click();
  await dialog.getByText("每个群组最多 8 个 Bot", { exact: true }).waitFor();
  await dialog
    .locator(".member-picker button")
    .filter({ hasText: "专长助手 7" })
    .click();
  await dialog.getByRole("button", { name: "保存群组", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByLabel("接收者与发送方式", { exact: true }).click();
  await page.getByLabel("选择群组接收者").selectOption(owner.id);
  await page.getByLabel("接收者与发送方式", { exact: true }).click();
  await send(
    "扩充验证：创建一位中文写作助手并加入本群，让他写一份测试交付。使用已接入的写作模型。",
  );
  let saved = await until((s) =>
    s.tasks.some(
      (t) =>
        !t.parentId && t.goal.includes("扩充验证") && t.status === "completed",
    ),
  );
  const created = saved.bots.find((b) => b.name === "新加入的写作助手");
  assert.ok(created);
  assert.equal(created.model, invited.model);
  assert.equal(saved.groups.find((g) => g.id === group.id).members.length, 8);
  assert.equal(
    readFileSync(path.join(directory, "workspace/new-bot-report.txt"), "utf8"),
    "新成员已按独立模型完成工作",
  );
  await page
    .getByText("群管理员 创建了 新加入的写作助手，已加入本群", { exact: true })
    .waitFor();
  await page.screenshot({
    path: path.join(directory, "administrator-created-member.png"),
  });
  dialog = await settings();
  await dialog
    .locator(".member-picker button")
    .filter({ hasText: "新加入的写作助手" })
    .click();
  await dialog.getByRole("button", { name: "保存群组", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await send("邀请验证：把候补助手也加入本群。");
  saved = await until((s) =>
    s.tasks.some(
      (t) =>
        !t.parentId && t.goal.includes("邀请验证") && t.status === "completed",
    ),
  );
  assert.ok(
    saved.groups.find((g) => g.id === group.id).members.includes(invited.id),
  );
  dialog = await settings();
  await dialog
    .getByRole("checkbox", { name: "允许群管理员创建 Bot 和邀请已有 Bot 入群" })
    .uncheck();
  await dialog.getByRole("button", { name: "保存群组", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 650, height: 920 });
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 2,
    ),
  );
  await page.screenshot({
    path: path.join(directory, "group-chat-narrow.png"),
  });
  const requestCount = requests.length;
  await page.reload();
  await page.locator(`.conversation-row[title="${group.name}"]`).click();
  assert.equal(
    (await get("state")).groups.find((g) => g.id === group.id)
      .allowBotManagement,
    false,
  );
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
  saved = await get("state");
  assert.equal(saved.bots.filter((b) => b.name === created.name).length, 1);
  assert.equal(saved.groups.find((g) => g.id === group.id).members.length, 8);
  assert.equal(
    saved.groups.find((g) => g.id === group.id).allowBotManagement,
    false,
  );
  assert.equal(requests.length, requestCount);
  assert.deepEqual(errors, []);
  const report = {
    directory,
    packaged: Boolean(executablePath),
    passed: true,
    eightModelReplies: true,
    ownAvatarAndName: true,
    ninthMemberRejected: true,
    administratorCreatedAndDelegated: true,
    selectedExistingModel: true,
    invitedExistingBot: true,
    administratorPermissionToggle: true,
    refreshAndRestart: true,
    narrowViewport: true,
    requests: requests.length,
    errors,
  };
  writeFileSync(
    path.join(directory, "report.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} catch (error) {
  await page
    ?.screenshot({ path: path.join(directory, "failure.png") })
    .catch(() => {});
  console.error(directory);
  throw error;
} finally {
  await app?.close();
  await browser?.close();
  await server?.close();
  await runtime?.close();
  store?.close();
  model.closeAllConnections();
  await new Promise((r) => model.close(r));
}
