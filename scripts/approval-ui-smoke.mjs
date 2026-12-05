import { _electron as electron } from "playwright";
import http from "node:http";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime, hash } from "../server/runtime.mjs";
import { evidenceMessages } from "../test/model-evidence.mjs";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/approval-ui-"));
const dnsCommand = String.raw`foreach($h in @('admin','cms','studio','panel','manage')){ $r= Resolve-DnsName "$h.oldchinalove.com" -ErrorAction SilentlyContinue | Where-Object {$_.Type -eq 'A'} | Select-Object -First 1; if($r){Write-Output "$h → $($r.IPAddress)"} else {Write-Output "$h → none"} }`;
let scenario = "dns",
  calls = 0;
const results = [],
  errors = [];
const fixture = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const messages = evidenceMessages(body.messages);
  const returned = messages.filter((m) => m.role === "tool");
  let message;
  if (returned.length) {
    results.push(...returned.map((m) => JSON.parse(m.content)));
    message = { role: "assistant", content: `验收 ${scenario} 已处理。` };
  } else {
    const name = scenario === "delete" ? "file_delete" : "terminal_run";
    const args =
      scenario === "dns"
        ? {
            command: dnsCommand,
            timeoutSeconds: 60,
            purpose: "查询候选子域名，寻找网站后台入口。",
          }
        : scenario === "delete"
          ? { path: "keep.txt", expectedHash: hash("KEEP") }
          : {
              command: "Write-Output 'approved-once'",
              purpose: "输出一行测试文字，验证本次授权。",
            };
    message = {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: `approval-ui-${calls++}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    };
  }
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      choices: [
        { message, finish_reason: message.tool_calls ? "tool_calls" : "stop" },
      ],
    }),
  );
});
await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
const store = new Store(path.join(directory, "data"));
const runtime = new Runtime(store, new Vault(store.directory), {
  autostart: false,
  workspace: path.join(directory, "work"),
});
runtime.saveBot({
  id: store.all("bots")[0].id,
  name: "授权验收助手",
  provider: "custom",
  baseUrl: `http://127.0.0.1:${fixture.address().port}/v1`,
  model: "approval-fixture",
  reasoningProtocol: "none",
});
runtime.saveBot({ name: "无关会话" });
store.patch("settings", "global", { operationPolicy: "balanced" });
const keep = path.join(runtime.workspace, "keep.txt");
writeFileSync(keep, "KEEP");
await runtime.close();
store.close();
const executablePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : undefined;
const launch = () =>
  electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: ["."] }),
    env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
    timeout: 45000,
  });
let app, page;
const attach = async () => {
  app = await launch();
  page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.getByLabel("给 Bot 发消息", { exact: true }).waitFor();
};
const send = async (message) => {
  const input = page.getByLabel("给 Bot 发消息", { exact: true });
  await input.fill(message);
  await input.press("Enter");
};
const card = () =>
  page.locator(".approval-card").filter({
    has: page.getByRole("heading", {
      name:
        scenario === "dns"
          ? "运行系统命令（可能修改或删除文件）"
          : scenario === "delete"
            ? "删除文件"
            : "运行系统命令（可能修改或删除文件）",
      exact: true,
    }),
  });
const settled = () =>
  page
    .getByRole("region", { name: "聊天区域" })
    .getByText(`验收 ${scenario} 已处理。`, { exact: true })
    .waitFor();
try {
  await attach();
  await page.getByLabel("任务背景", { exact: true }).click();
  await page
    .getByLabel("本任务的网站", { exact: true })
    .fill("https://oldchinalife.com");
  await page.keyboard.press("Escape");
  await send("查找网站后台入口");
  await card()
    .getByRole("heading", { name: "运行系统命令（可能修改或删除文件）" })
    .waitFor();
  assert.match(await card().innerText(), /本任务指定的是 oldchinalife\.com/);
  await card()
    .locator("dd")
    .getByText("$h.oldchinalove.com", { exact: true })
    .waitFor();
  assert.equal(await card().locator("pre").isVisible(), true);
  assert.match(await card().innerText(), /未经系统验证/);
  await card().screenshot({
    path: path.join(directory, "approval-readable.png"),
  });
  await card().getByText("查看命令与完整参数", { exact: true }).click();
  assert.equal(await card().locator("pre").isVisible(), false);
  await card().getByText("查看命令与完整参数", { exact: true }).click();
  assert.match(await card().locator("pre").innerText(), /Resolve-DnsName/);
  await page.reload();
  await card().getByRole("heading").waitFor();
  assert.equal(await card().locator("pre").isVisible(), true);
  await page.getByTitle("无关会话", { exact: true }).click();
  assert.equal(await page.locator(".approval-card").count(), 0);
  await page.getByTitle("授权验收助手", { exact: true }).click();
  await card().getByRole("heading").waitFor();
  await app.close();
  app = null;
  await attach();
  await card().getByRole("heading").waitFor();
  await page.setViewportSize({ width: 420, height: 900 });
  const box = await card().boundingBox();
  assert.ok(box.width <= 420 && box.x >= 0);
  assert.equal(
    await card().evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
    true,
  );
  await card().screenshot({
    path: path.join(directory, "approval-narrow.png"),
  });
  await card().getByRole("button", { name: "拒绝", exact: true }).click();
  await settled();
  assert.ok(results.some((result) => /拒绝/.test(result.error || "")));
  await page.setViewportSize({ width: 1280, height: 900 });
  scenario = "delete";
  await send("删除测试文件");
  await card().getByRole("heading").waitFor();
  assert.match(await card().innerText(), /不进入回收站/);
  assert.ok((await card().innerText()).includes(keep));
  await card().getByRole("button", { name: "拒绝", exact: true }).click();
  await settled();
  assert.equal(readFileSync(keep, "utf8"), "KEEP");
  scenario = "allow";
  await send("允许验证文字输出");
  await card().getByRole("heading").waitFor();
  await card()
    .getByRole("button", { name: "允许本次操作", exact: true })
    .click();
  await settled();
  assert.equal(
    results.filter((result) =>
      String(result.stdout || "").includes("approved-once"),
    ).length,
    1,
  );
  assert.deepEqual(errors, []);
  const report = {
    directory,
    packaged: Boolean(executablePath),
    passed: true,
    literalAddressExcerpts: true,
    conservativeShellDescription: true,
    siteMismatch: true,
    expandedUnverifiedCommand: true,
    taskScoped: true,
    persistedPendingRequest: true,
    narrowLayout: true,
    deniedDeletePreservesFile: true,
    approvalExecutesOnce: true,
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
  await new Promise((resolve) => fixture.close(resolve));
}
