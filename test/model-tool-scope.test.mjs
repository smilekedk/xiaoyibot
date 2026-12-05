import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { modelToolVisible } from "../server/model-tool-scope.mjs";

test("model catalog removes disabled capabilities without changing execution authority and restores after configuration change", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  f.runtime.saveBot({
    id: f.bot.id,
    permissions: {
      files: true,
      network: false,
      browser: "deny",
      shell: "deny",
      desktop: "deny",
    },
  });
  const bot = f.runtime.getBot(f.bot.id);
  const all = [...f.runtime.tools.values()].filter((tool) =>
    f.runtime.groups.available(tool, bot, task),
  );
  const visible = all.filter((tool) => modelToolVisible(tool.name, bot, task));
  assert.ok(
    JSON.stringify(visible.map((t) => t.schema)).length <
      JSON.stringify(all.map((t) => t.schema)).length * 0.8,
  );
  for (const name of [
    "browser_action",
    "browser_read",
    "web_search",
    "http_request",
    "web_verify_publication",
    "review_decision",
  ])
    assert.ok(!visible.some((tool) => tool.name === name), name);
  assert.ok(visible.some((tool) => tool.name === "file_write"));
  assert.match(
    (
      await f.exec(task, "http_request", {
        url: "https://example.com",
        method: "GET",
        body: "",
        connectionId: "",
      })
    ).error,
    /网络权限/,
  );
  f.runtime.saveBot({
    id: f.bot.id,
    permissions: { ...bot.permissions, network: true, browser: "ask" },
  });
  assert.equal(
    modelToolVisible("browser_action", f.runtime.getBot(bot.id), task),
    true,
  );
  assert.equal(
    modelToolVisible("http_request", f.runtime.getBot(bot.id), task),
    true,
  );
});

test("formal reviewers retain evidence and submission tools without unrelated delegation and scheduling catalogs", () => {
  const task = { contentReviewRequestId: "bound" },
    bot = {
      permissions: { files: true, network: true, browser: "ask", shell: "ask" },
    };
  for (const name of [
    "file_read",
    "web_read",
    "terminal_run",
    "submit_content_review",
    "send_task_message",
    "report_runtime_issue",
    "history_read",
    "mcp_anything",
  ])
    assert.equal(modelToolVisible(name, bot, task), true, name);
  for (const name of [
    "delegate_task",
    "spawn_agent",
    "request_content_review",
    "schedule_create",
    "media_generate",
  ])
    assert.equal(modelToolVisible(name, bot, task), false, name);
  assert.equal(
    modelToolVisible("review_decision", bot, { reviewId: "operation" }),
    true,
  );
});

test("ordinary article authors cannot request duplicate shell downloads; explicit script work and coding retain the normal gate", async (t) => {
  const f = controlFixture(t);
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    goal: "自主选题并发布一篇新文章",
    siteOrigin: "https://example.test",
  });
  const author = f.runtime.saveBot({
    name: "文章作者",
    role: "文章写作",
    permissions: { files: true, network: true, shell: "ask" },
  });
  const task = f.runtime.enqueue({
    botId: author.id,
    parentId: root.id,
    source: "delegation",
    goal: "查重、撰稿并交付文件",
  });
  assert.equal(modelToolVisible("terminal_run", author, task, root), false);
  assert.equal(modelToolVisible("web_read", author, task, root), true);
  const enabled = await f.exec(task, "enable_task_tools", {
    names: ["terminal_run"],
  });
  assert.match(enabled.error, /不可用/);
  const rejected = await f.exec(task, "terminal_run", {
    command: "Write-Output duplicate-download",
    purpose: "重复下载站点地图",
  });
  assert.equal(rejected.notExecuted, true);
  assert.match(rejected.error, /sitemapIndexRef/);
  assert.equal(f.store.all("approvals").length, 0);
  const coding = { ...root, goal: "开发一个小程序并运行测试" };
  assert.equal(modelToolVisible("terminal_run", author, task, coding), true);
  assert.equal(
    modelToolVisible("terminal_run", author, task, {
      ...root,
      goal: "发布一篇文章，用 PowerShell 验证文中示例",
    }),
    true,
  );
  f.store.patch("tasks", root.id, {
    goal: "发布一篇文章，用 PowerShell 验证文中示例",
  });
  assert.equal(
    f.runtime.editorial.guard(task, "terminal_run", {
      command: "Write-Output allowed",
    }),
    undefined,
  );
});
