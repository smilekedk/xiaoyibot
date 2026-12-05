import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { mkdirSync, mkdtempSync, existsSync } from "node:fs";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { acquireInstance } from "../server/instance.mjs";

test("one executor owns a data directory", () => {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/instance-"));
  const release = acquireInstance(directory);
  assert.throws(() => acquireInstance(directory), /已有执行器/);
  release();
  const releaseAgain = acquireInstance(directory);
  releaseAgain();
});

test("real browser tools preserve login state, enforce review freshness and save screenshots", async (t) => {
  let posts = 0;
  let cookieIssued = false;
  const website = http.createServer((request, response) => {
    if (request.url === "/publish") {
      posts++;
      response.writeHead(200);
      response.end("published");
      return;
    }
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      ...(!cookieIssued
        ? {
            "Set-Cookie":
              "fixture_session=remember-me; Max-Age=3600; SameSite=Lax",
          }
        : {}),
    });
    cookieIssued = true;
    response.end(
      '<!doctype html><html lang="zh"><head><title>测试网站</title></head><body><h1>内容编辑</h1><input id="title" placeholder="标题"/><textarea id="body"></textarea><button id="publish" onclick="fetch(\'/publish\',{method:\'POST\'}).then(()=>document.querySelector(\'#status\').textContent=\'published\')">发布</button><p id="status"></p><p id="cookie"></p><script>document.querySelector("#cookie").textContent=document.cookie;</script></body></html>',
    );
  });
  await new Promise((r) => website.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => website.close(r)));
  const directory = mkdtempSync(path.resolve("test-output/browser-"));
  const store = new Store(directory);
  const vault = new Vault(directory);
  const runtime = new Runtime(store, vault, {
    workspace: path.join(directory, "workspace"),
    autostart: false,
    browserHeadless: true,
    complete: async (_bot, messages) =>
      messages.some((m) => m.role === "tool")
        ? { role: "assistant", content: "审核通过" }
        : {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "approve",
                type: "function",
                function: {
                  name: "review_decision",
                  arguments: JSON.stringify({
                    approved: true,
                    reason: "测试页面、文章和提交操作一致",
                  }),
                },
              },
            ],
          },
  });
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  store.patch("settings", "global", { allowLocalNetwork: true });
  const bot = store.all("bots")[0];
  const reviewer = runtime.saveBot({ name: "审核" });
  const group = runtime.saveGroup({
    name: "浏览器组",
    members: [bot.id, reviewer.id],
    leaderId: bot.id,
    reviewerId: reviewer.id,
  });
  const task = runtime.enqueue({
    botId: bot.id,
    conversationId: `group:${group.id}`,
    goal: "通过浏览器发布",
  });
  const run = async (name, args, callId) =>
    JSON.parse(
      await runtime.executeCall(
        store.get("tasks", task.id),
        bot,
        { id: callId, function: { name, arguments: JSON.stringify(args) } },
        new AbortController().signal,
      ),
    );
  const opened = await run(
    "browser_open",
    { url: `http://127.0.0.1:${website.address().port}` },
    "open",
  );
  assert.ok(opened.pageId, JSON.stringify(opened));
  assert.match(opened.text, /fixture_session=remember-me/);
  const action = {
    name: "browser_action",
    args: {
      pageId: opened.pageId,
      actions: [
        { kind: "fill", target: "#title", value: "核对后的标题" },
        { kind: "fill", target: "#body", value: "来源齐全的正文" },
        { kind: "click", target: "#publish", value: "" },
      ],
    },
  };
  const firstReview = await run(
    "request_review",
    { action: JSON.stringify(action), evidence: "固定测试内容" },
    "review1",
  );
  await runtime.run(firstReview.taskId, new AbortController().signal);
  // Simulates an intervening user edit through the browser, outside the model's approved batch.
  await runtime.tools.get("browser_action").run(
    {
      pageId: opened.pageId,
      actions: [{ kind: "fill", target: "#title", value: "人工修改" }],
    },
    { runtime, task, bot, signal: new AbortController().signal },
  );
  const stale = await run("browser_action", action.args, "stale");
  assert.match(stale.error, /审核后资源发生变化/);
  assert.equal(posts, 0);
  const secondReview = await run(
    "request_review",
    { action: JSON.stringify(action), evidence: "重新检查当前编辑状态" },
    "review2",
  );
  await runtime.run(secondReview.taskId, new AbortController().signal);
  const published = await run("browser_action", action.args, "publish");
  assert.equal(published.error, undefined);
  for (let n = 0; n < 20 && !posts; n++)
    await new Promise((r) => setTimeout(r, 30));
  assert.equal(posts, 1);
  const screenshot = await run(
    "browser_screenshot",
    { pageId: opened.pageId },
    "image",
  );
  assert.ok(existsSync(path.join(runtime.workspace, screenshot.imagePath)));
  await runtime.closeBrowsers();
  const reopened = await run(
    "browser_open",
    { url: `http://127.0.0.1:${website.address().port}` },
    "reopen",
  );
  assert.match(reopened.text, /fixture_session=remember-me/);
  assert.equal(posts, 1);
  runtime.saveBot({
    id: bot.id,
    permissions: { ...bot.permissions, network: false },
  });
  const denied = await run(
    "browser_action",
    {
      pageId: reopened.pageId,
      actions: [{ kind: "click", target: "#publish", value: "" }],
    },
    "revoked",
  );
  assert.match(denied.error, /没有网络权限/);
  assert.equal(posts, 1);
});
