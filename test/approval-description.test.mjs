import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import {
  commandTargets,
  describeApproval,
} from "../shared/approval-description.mjs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime, Suspend } from "../server/runtime.mjs";

export const dnsCommand = String.raw`foreach($h in @('admin','cms','studio','panel','manage')){ $r= Resolve-DnsName "$h.oldchinalove.com" -ErrorAction SilentlyContinue | Where-Object {$_.Type -eq 'A'} | Select-Object -First 1; if($r){Write-Output "$h → $($r.IPAddress)"} else {Write-Output "$h → none"} }`;
const approval = (name, args = {}, context = {}) => ({
  name,
  args,
  context,
  taskId: "current",
});

test("legacy shell requests expose literal excerpts without inventing resolved variable targets", () => {
  const targets = ["$h.oldchinalove.com"];
  assert.deepEqual(commandTargets(dnsCommand), targets);
  const view = describeApproval(
    approval("terminal_run", { command: dnsCommand, timeoutSeconds: 60 }),
    {
      tasks: [
        {
          id: "current",
          goal: "查找网站后台",
          knowledgeContext: { siteOrigin: "https://oldchinalife.com" },
        },
      ],
    },
  );
  assert.equal(view.title, "运行系统命令（可能修改或删除文件）");
  assert.deepEqual(
    view.fields.find((field) => field.label.startsWith("地址片段")).values,
    targets,
  );
  assert.match(view.warnings[0], /oldchinalife\.com.*不一致/);
  assert.match(view.description, /不能确认.*只是查询/);
  assert.match(view.impact, /目录以外/);
});

test("an asserted harmless purpose and DNS clause never hide appended destructive work", () => {
  const view = describeApproval(
    approval("terminal_run", {
      command: dnsCommand + "; Remove-Item C:\\work\\article.txt",
      purpose: "只查询，没有风险",
    }),
  );
  assert.ok(view.warnings.some((warning) => /删除/.test(warning)));
  assert.match(view.impact, /修改.*删除/);
  assert.match(view.impact, /当前账号权限/);
  assert.equal(view.purpose, "只查询，没有风险");
  assert.match(
    describeApproval(approval("terminal_run", { command: "python helper.py" }))
      .title,
    /系统命令/,
  );
});

test("site checks use captured context or this exact task, never unrelated groups", () => {
  const state = {
    tasks: [
      {
        id: "other",
        knowledgeContext: { siteOrigin: "https://private.example" },
      },
      {
        id: "current",
        knowledgeContext: { siteOrigin: "https://changed.example" },
      },
    ],
    groups: [{ siteOrigin: "https://secret.example" }],
  };
  const captured = describeApproval(
    approval(
      "browser_open",
      { url: "https://admin.expected.example/login" },
      { siteOrigin: "https://expected.example" },
    ),
    state,
  );
  assert.match(captured.warnings[0], /协议、域名或端口/);
  assert.ok(!JSON.stringify(captured).includes("changed.example"));
  const unknown = describeApproval(
    {
      ...approval("web_read", { url: "https://research.example" }),
      taskId: "missing",
    },
    state,
  );
  assert.match(unknown.warnings[0], /未指定网站/);
  assert.ok(!JSON.stringify(unknown).includes("private.example"));
  const lookalike = describeApproval(
    approval(
      "browser_open",
      { url: "https://expected.example.attacker.example" },
      { siteOrigin: "https://expected.example" },
    ),
  );
  assert.match(lookalike.warnings[0], /请核对网站/);
});

test("file approval shows resolved paths and distinguishes deletion, overwrite and new files", () => {
  const removal = describeApproval({
    ...approval(
      "file_delete",
      { path: "alias.txt" },
      { outsideWorkspace: true },
    ),
    resolvedPaths: ["D:\\outside\\actual.txt"],
  });
  assert.equal(removal.fields[0].values[0], "D:\\outside\\actual.txt");
  assert.match(removal.impact, /同级恢复目录/);
  assert.match(removal.warnings[0], /工作区以外/);
  assert.match(
    describeApproval(
      approval("file_write", { path: "a.txt" }, { overwrites: true }),
    ).impact,
    /被替换/,
  );
  assert.match(
    describeApproval(
      approval("file_write", { path: "a.txt" }, { overwrites: false }),
    ).title,
    /新建/,
  );
  const move = describeApproval({
    ...approval("file_move", { source: "a", destination: "b" }),
    resolvedPaths: ["C:\\a", "D:\\b"],
  });
  assert.deepEqual(
    move.fields.slice(0, 2).map((field) => field.values[0]),
    ["C:\\a", "D:\\b"],
  );
  assert.match(move.impact, /删除源文件/);
  assert.match(describeApproval(approval("file_copy")).impact, /保留源文件/);
});

test("website, media and MCP approvals expose destination, concrete actions and external effects", () => {
  const browser = describeApproval(
    approval(
      "browser_action",
      {
        pageId: "p",
        actions: [
          { kind: "upload", target: "#cover", value: "cover.png" },
          { kind: "click", target: "role=button:发布文章", value: "" },
        ],
      },
      {
        targetUrl: "https://blog.example/admin",
        siteOrigin: "https://blog.example",
        references: [{ input: "cover.png", path: "C:\\work\\cover.png" }],
      },
    ),
  );
  assert.deepEqual(browser.steps, [
    "上传文件：#cover → C:\\work\\cover.png",
    "点击：发布文章",
  ]);
  assert.equal(browser.fields[0].values[0], "https://blog.example/admin");
  assert.match(browser.impact, /发布信息/);
  const media = describeApproval(
    approval(
      "media_generate",
      { prompt: "封面", referencePaths: ["input.png"] },
      { media: { name: "图片 API", kind: "image", model: "configured-model" } },
    ),
  );
  assert.equal(media.title, "生成图片");
  assert.match(media.impact, /费用/);
  assert.match(media.impact, /不一定能撤销/);
  assert.match(
    describeApproval(approval("mcp_call", {}, { mcpTransport: "stdio" }))
      .impact,
    /本地程序/,
  );
  assert.match(describeApproval(approval("mcp_call")).impact, /未记录服务类型/);
  const localTool = describeApproval(
    approval(
      "mcp_call",
      {},
      {
        mcpTransport: "stdio",
        mcpTarget: "C:\\runtime\\node.exe",
        workspace: "D:\\work",
      },
    ),
  );
  assert.equal(
    localTool.fields.find((field) => field.label === "启动程序").values[0],
    "C:\\runtime\\node.exe",
  );
  assert.equal(
    localTool.fields.find((field) => field.label === "启动目录").values[0],
    "D:\\work",
  );
  assert.match(describeApproval(approval("unknown_tool")).impact, /无法仅凭/);
});

test("purpose remains optional, request context survives restart, and new wording never bypasses approval", async (t) => {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/approval-context-"));
  const store = new Store(path.join(directory, "data"));
  const runtime = new Runtime(
    store,
    new Vault(store.directory, { masterKey: "45".repeat(32) }),
    { autostart: false, workspace: path.join(directory, "work") },
  );
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  store.patch("settings", "global", { operationPolicy: "balanced" });
  const bot = store.all("bots")[0];
  const task = runtime.enqueue({
    botId: bot.id,
    goal: "查找后台入口",
    siteOrigin: "https://oldchinalife.com",
  });
  const execute = (args, id) =>
    runtime.executeCall(
      task,
      runtime.getBot(bot.id),
      {
        id,
        function: { name: "terminal_run", arguments: JSON.stringify(args) },
      },
      new AbortController().signal,
    );
  const args = {
    command: "Write-Output 'approval-fixture'",
    purpose: "显示验证文字",
  };
  await assert.rejects(
    execute(args, "purpose"),
    (e) => e instanceof Suspend && e.status === "waiting_approval",
  );
  const entry = store.all("approvals")[0];
  assert.equal(entry.context.siteOrigin, "https://oldchinalife.com");
  assert.equal(entry.context.taskGoal, task.goal);
  assert.equal(entry.context.workspace, runtime.workspace);
  assert.equal(entry.args.purpose, args.purpose);
  const reopened = new Store(store.directory);
  assert.deepEqual(reopened.get("approvals", entry.id).context, entry.context);
  reopened.close();
  await assert.rejects(
    execute({ command: args.command }, "legacy"),
    (e) => e instanceof Suspend && e.status === "waiting_approval",
  );
  runtime.answer(entry.id, false);
  assert.match(await execute(args, "purpose"), /拒绝/);
});
