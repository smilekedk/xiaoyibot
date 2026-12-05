import { _electron as electron } from "playwright";
import http from "node:http";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime, hash } from "../server/runtime.mjs";
import { evidenceMessages } from "../test/model-evidence.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/websites-ui-"));
const errors = [],
  visits = [];
let modelRequests = 0,
  inspectedSharedContext = false;
const session = "FIXTURE_SITE_SESSION_765";
const fixture = http.createServer(async (req, res) => {
  if (!req.url.startsWith("/v1/")) {
    visits.push({
      url: req.url,
      authenticated: req.headers.cookie?.includes(session) || false,
    });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.end(
      `<title>固定后台</title><h1>${req.headers.cookie?.includes(session) ? "已登录后台" : "需要登录"}</h1><p>原始后台入口保持不变。</p>`,
    );
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw),
    messages = evidenceMessages(body.messages);
  modelRequests++;
  assert.ok(!raw.includes(session));
  assert.ok(!raw.includes("PRIVATE_TASK_ONLY_REQUIREMENT"));
  const disabled = raw.includes("关闭复用后检查");
  const system = body.messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
  if (!disabled) {
    assert.match(system, /studio-confirmed/);
    assert.match(system, /SITE_SHARED_REQUIREMENT/);
    inspectedSharedContext = true;
  }
  const opened = messages
    .filter((m) => m.role === "tool")
    .map((m) => {
      try {
        return JSON.parse(m.content);
      } catch {
        return {};
      }
    })
    .find((value) => value.pageId);
  const message = opened
    ? {
        role: "assistant",
        content: opened.text.includes("已登录后台")
          ? "已进入你提供的后台，复用了原登录；可继续处理工作。"
          : "跨会话复用已关闭，新任务需要单独登录。",
      }
    : {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `open-${modelRequests}`,
            type: "function",
            function: {
              name: "browser_open",
              arguments: JSON.stringify({
                url: `http://127.0.0.1:${fixture.address().port}/studio-confirmed`,
              }),
            },
          },
        ],
      };
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      choices: [
        { finish_reason: message.tool_calls ? "tool_calls" : "stop", message },
      ],
    }),
  );
});
await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${fixture.address().port}`;
const store = new Store(path.join(directory, "data")),
  vault = new Vault(store.directory);
const runtime = new Runtime(store, vault, {
  autostart: false,
  workspace: path.join(directory, "work"),
});
const bot = runtime.saveBot({
  id: store.all("bots")[0].id,
  name: "小易",
  provider: "custom",
  model: "site-fixture",
  baseUrl: `${origin}/v1`,
  reasoningProtocol: "none",
  permissions: { browser: "auto" },
});
store.patch("settings", "global", { allowLocalNetwork: true });
for (const name of ["网站管理团队", "另一协作群"])
  runtime.saveGroup({ name, members: [bot.id], leaderId: bot.id });
const personal = runtime.enqueue({ botId: bot.id, goal: `管理 ${origin}` });
store.patch("tasks", personal.id, {
  status: "completed",
  result: "私聊已设置后台",
});
store.put("approvals", {
  id: "credential:legacy-fixture",
  type: "credential",
  status: "approved",
  botId: bot.id,
  taskId: personal.id,
  url: `${origin}/studio-confirmed`,
  origin,
  createdAt: "2026-10-30T01:00:00.000Z",
  resolvedAt: "2026-10-30T01:01:00.000Z",
});
vault.set(
  `browser-login:${bot.id}:${hash(personal.conversationId)}`,
  JSON.stringify({
    cookies: [
      {
        name: "login",
        value: session,
        domain: "127.0.0.1",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      },
    ],
    origins: [],
  }),
);
runtime.knowledge.saveBot(
  "memories",
  { title: "私聊任务要求", content: "PRIVATE_TASK_ONLY_REQUIREMENT" },
  personal,
  bot,
);
runtime.knowledge.saveUser("memories", {
  title: "网站要求",
  content: "SITE_SHARED_REQUIREMENT",
  scope: `site:${origin}`,
  category: "context",
});
await runtime.close();
store.close();
const executablePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : undefined;
let app, page;
const attach = async () => {
  app = await electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: ["."] }),
    env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
    timeout: 45000,
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(25000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByLabel("给 Bot 发消息", { exact: true }).waitFor();
};
const chooseGroup = async (name) =>
  page.locator(".sidebar .conversation-row").filter({ hasText: name }).click();
const send = async (text) => {
  const input = page.getByLabel("给 Bot 发消息", { exact: true });
  await input.fill(text);
  await input.press("Enter");
};
try {
  await attach();
  await chooseGroup("网站管理团队");
  await send(`检查 ${origin} 的后台。`);
  await page
    .locator(".message-scroll")
    .getByText("已进入你提供的后台，复用了原登录；可继续处理工作。", {
      exact: true,
    })
    .waitFor();
  assert.ok(inspectedSharedContext);
  assert.equal(visits[0].authenticated, true);
  assert.equal(
    await page.getByRole("dialog", { name: "安全输入登录信息" }).count(),
    0,
  );
  assert.equal(await page.locator(".approval-card").count(), 0);
  await page.screenshot({
    path: path.join(directory, "group-reused-login.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  const settings = page.getByRole("region", {
    name: "网站资料与登录复用",
    exact: true,
  });
  await settings
    .getByText(`${origin}/studio-confirmed`, { exact: true })
    .waitFor();
  await settings
    .getByRole("button", { name: "编辑网站资料", exact: true })
    .click();
  await settings
    .getByLabel("网站资料的后台入口")
    .fill("https://wrong.example/studio/");
  await settings
    .getByRole("button", { name: "保存网站资料", exact: true })
    .click();
  await settings.getByRole("alert").waitFor();
  assert.match(await settings.getByRole("alert").innerText(), /相同/);
  await settings
    .getByLabel("网站资料的后台入口")
    .fill(`${origin}/studio-confirmed`);
  await settings
    .getByLabel("在此 Bot 的私聊与群聊间复用网站入口", { exact: true })
    .uncheck();
  await settings
    .getByRole("button", { name: "保存网站资料", exact: true })
    .click();
  await settings.getByText("跨会话复用已关闭", { exact: true }).waitFor();
  await settings.screenshot({
    path: path.join(directory, "website-settings.png"),
  });
  await chooseGroup("另一协作群");
  await send(`关闭复用后检查 ${origin} 的后台。`);
  await page
    .locator(".message-scroll")
    .getByText("跨会话复用已关闭，新任务需要单独登录。", { exact: true })
    .waitFor();
  assert.equal(visits.at(-1).authenticated, false);
  const before = { calls: modelRequests, visits: visits.length };
  await page.reload();
  await page.getByLabel("给 Bot 发消息", { exact: true }).waitFor();
  await app.close();
  app = null;
  await attach();
  await page.getByRole("button", { name: "设置与连接", exact: true }).click();
  await page.getByText("跨会话复用已关闭", { exact: true }).waitFor();
  assert.deepEqual({ calls: modelRequests, visits: visits.length }, before);
  assert.deepEqual(errors, []);
  const report = {
    directory,
    passed: true,
    packaged: Boolean(executablePath),
    legacyMigration: true,
    sameBotGroupReusesPrivateLogin: true,
    confirmedWebsiteMemoryLoaded: true,
    privateTaskRequirementsExcluded: true,
    noRepeatedCredentialForm: true,
    sameOriginValidation: true,
    optOutAppliesToNewGroups: true,
    refreshAndRestartNoReplay: true,
    modelRequests,
    websiteRequests: visits.length,
    errors,
  };
  writeFileSync(
    path.join(directory, "result.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
} catch (error) {
  await page
    ?.screenshot({ path: path.join(directory, "failure.png"), fullPage: true })
    .catch(() => {});
  throw error;
} finally {
  await app?.close();
  fixture.closeAllConnections();
  await new Promise((r) => fixture.close(r));
}
