import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { mkdirSync, writeFileSync, symlinkSync, unlinkSync } from "node:fs";
import { controlFixture } from "./control-fixture.mjs";
import { describeApproval } from "../shared/approval-description.mjs";
import { mediaApiFixture } from "./media-fixture.mjs";
import { hash } from "../server/runtime.mjs";

test("shell summaries never promise a query for mixed, redirected, encoded or indirect commands", () => {
  for (const command of [
    "Resolve-DnsName example.com; Remove-Item C:\\work\\draft.txt",
    "nslookup example.com > C:\\work\\draft.txt",
    "Resolve-DnsName example.com; [IO.File]::Delete('C:\\work\\draft.txt')",
    "echo nslookup; powershell -EncodedCommand ZQBjAGgAbwA=",
    "dig example.com && python helper.py",
  ]) {
    const view = describeApproval({
      name: "terminal_run",
      args: { command, purpose: "只是查询" },
    });
    assert.doesNotMatch(view.title, /查询/);
    assert.match(view.impact, /修改.*删除/);
    assert.equal(view.unverified, true);
    assert.equal(view.expandDetails, true);
  }
});

test("ordinary approvals bind the exact HTTP method, URL and payload before any request is sent", async (t) => {
  const f = controlFixture(t);
  f.store.patch("settings", "global", {
    operationPolicy: "balanced",
    allowLocalNetwork: true,
  });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  const requests = [];
  const website = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.end("ok");
  });
  await new Promise((resolve) => website.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => website.close(resolve)));
  const base = `http://127.0.0.1:${website.address().port}`;
  for (const changed of [
    { method: "DELETE" },
    { url: `${base}/remove` },
    { body: '{"delete":true}' },
    { method: "GET", url: `${base}/remove-via-get` },
  ]) {
    const task = f.root();
    const args = {
      url: `${base}/preview`,
      method: "POST",
      body: "{}",
      connectionId: "",
    };
    await assert.rejects(
      f.exec(task, "http_request", args, "bound"),
      (e) => e.status === "waiting_approval",
    );
    const pending = f.store
      .all("approvals")
      .find((entry) => entry.taskId === task.id);
    f.runtime.answer(pending.id, true);
    const result = await f.exec(
      task,
      "http_request",
      { ...args, ...changed },
      "bound",
    );
    assert.match(result.error || "", /授权后|不一致|变化/);
    // Each rejected approval case is finished before the next independent
    // same-Bot website task; active owners now retain a durable site claim.
    f.runtime.control(task.id, "cancel");
  }
  assert.deepEqual(requests, []);
});

test("image approval names the canonical file and rejects a junction retarget with identical bytes", async (t) => {
  const f = controlFixture(t);
  f.store.patch("settings", "global", { operationPolicy: "ask_all" });
  f.runtime.saveBot({ id: f.bot.id, vision: true });
  const first = path.join(f.runtime.workspace, "first"),
    second = path.join(f.runtime.workspace, "second"),
    link = path.join(f.runtime.workspace, "alias");
  mkdirSync(first);
  mkdirSync(second);
  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9ZkAAAAASUVORK5CYII=",
    "base64",
  );
  for (const folder of [first, second])
    writeFileSync(path.join(folder, "reference.png"), image);
  symlinkSync(first, link, process.platform === "win32" ? "junction" : "dir");
  const task = f.root(),
    args = { path: "alias/reference.png" };
  await assert.rejects(
    f.exec(task, "image_read", args, "image"),
    (e) => e.status === "waiting_approval",
  );
  const pending = f.store.all("approvals")[0];
  assert.equal(
    pending.context.references[0].path,
    path.join(first, "reference.png"),
  );
  f.runtime.answer(pending.id, true);
  unlinkSync(link);
  symlinkSync(second, link, process.platform === "win32" ? "junction" : "dir");
  assert.match(
    (await f.exec(task, "image_read", args, "image")).error || "",
    /授权后|变化/,
  );
});

test("GET requests, webpage archives and browser navigation disclose actual side effects and full URLs", () => {
  const get = describeApproval({
    name: "http_request",
    args: { url: "https://example.com:8443/delete?id=12", method: "GET" },
  });
  assert.doesNotMatch(get.title, /读取|查询/);
  assert.match(get.impact, /不能保证.*只读/);
  assert.ok(
    get.fields.some((field) =>
      field.values.includes("https://example.com:8443/delete?id=12"),
    ),
  );
  const read = describeApproval({
    name: "web_read",
    args: { url: "https://example.com" },
  });
  assert.match(read.impact, /保存.*正文|正文.*保存/);
  const browser = describeApproval({
    name: "browser_open",
    args: { url: "https://example.com" },
  });
  assert.match(browser.impact, /脚本|下载/);
  for (const url of [
    "http://example.com/path",
    "https://example.com:8443/path",
  ]) {
    const view = describeApproval({
      name: "http_request",
      args: { url, method: "GET" },
      context: { siteOrigin: "https://example.com" },
    });
    assert.match(view.warnings[0], /协议、域名或端口/);
  }
});

test("an approved GET does not silently follow a redirect to an undisclosed endpoint", async (t) => {
  const f = controlFixture(t),
    requests = [];
  f.store.patch("settings", "global", {
    operationPolicy: "ask_all",
    allowLocalNetwork: true,
  });
  const site = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === "/start") res.writeHead(302, { Location: "/delete" });
    res.end("ok");
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => site.close(resolve)));
  const task = f.root(),
    args = {
      url: `http://127.0.0.1:${site.address().port}/start#not-sent`,
      method: "GET",
      body: "",
      connectionId: "",
    };
  await assert.rejects(
    f.exec(task, "http_request", args, "redirect"),
    (e) => e.status === "waiting_approval",
  );
  const pending = f.store.all("approvals")[0];
  assert.equal(pending.context.targetUrl, args.url.split("#")[0]);
  f.runtime.answer(pending.id, true);
  assert.match(
    (await f.exec(task, "http_request", args, "redirect")).error || "",
    /跳转/,
  );
  assert.deepEqual(requests, ["/start"]);
});

test("a submitted POST that redirects requires result confirmation and cannot be replayed", async (t) => {
  const f = controlFixture(t),
    requests = [];
  f.store.patch("settings", "global", {
    operationPolicy: "balanced",
    allowLocalNetwork: true,
  });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  const site = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(302, { Location: "/done" });
    res.end("accepted");
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => site.close(resolve)));
  const task = f.root(),
    args = {
      url: `http://127.0.0.1:${site.address().port}/publish`,
      method: "POST",
      body: '{"title":"publish once"}',
      connectionId: "",
    };
  await assert.rejects(
    f.exec(task, "http_request", args, "post-redirect"),
    (error) => error.status === "waiting_approval",
  );
  f.runtime.answer(f.store.all("approvals")[0].id, true);
  await assert.rejects(
    f.exec(task, "http_request", args, "post-redirect"),
    (error) =>
      error.status === "needs_attention" &&
      /原请求已发送/.test(error.detail.error),
  );
  await assert.rejects(
    f.exec(task, "http_request", args, "post-redirect"),
    (error) => error.status === "needs_attention",
  );
  assert.deepEqual(requests, ["POST /publish"]);
});

test("a system command starts in the approved real directory even if the workspace link is retargeted", async (t) => {
  const f = controlFixture(t);
  f.store.patch("settings", "global", { operationPolicy: "ask_all" });
  f.runtime.saveBot({ id: f.bot.id, permissions: { shell: "ask" } });
  const first = f.runtime.workspace,
    second = path.join(f.directory, "second-work"),
    link = path.join(f.directory, "work-link");
  mkdirSync(second);
  symlinkSync(first, link, process.platform === "win32" ? "junction" : "dir");
  f.runtime.workspace = link;
  const task = f.root(),
    args = {
      command: process.platform === "win32" ? "(Get-Location).Path" : "pwd",
    };
  await assert.rejects(
    f.exec(task, "terminal_run", args, "cwd"),
    (error) => error.status === "waiting_approval",
  );
  const approval = f.store.all("approvals")[0];
  assert.equal(approval.context.workspace, first);
  f.runtime.answer(approval.id, true);
  const tool = f.runtime.tools.get("terminal_run"),
    original = tool.run;
  tool.run = async (...call) => {
    unlinkSync(link);
    symlinkSync(
      second,
      link,
      process.platform === "win32" ? "junction" : "dir",
    );
    return original(...call);
  };
  assert.equal(
    (await f.exec(task, "terminal_run", args, "cwd")).stdout.trim(),
    first,
  );
});

test("switching a pending file operation to automatic policy never transfers its old approval", async (t) => {
  const f = controlFixture(t);
  f.store.patch("settings", "global", { operationPolicy: "balanced" });
  writeFileSync(path.join(f.runtime.workspace, "original.txt"), "original");
  const task = f.root(),
    args = { path: "original.txt", expectedHash: hash("original") };
  await assert.rejects(
    f.exec(task, "file_delete", args, "delete"),
    (e) => e.status === "waiting_approval",
  );
  f.runtime.answer(f.store.all("approvals")[0].id, true);
  f.store.patch("settings", "global", { operationPolicy: "workspace_auto" });
  assert.match(
    (await f.exec(task, "file_delete", args, "delete")).error || "",
    /授权后|变化/,
  );
});

test("media approval shows the exact endpoint and canonical image; changed bytes after authorization are never submitted", async (t) => {
  const provider = await mediaApiFixture();
  t.after(() => provider.close());
  const f = controlFixture(t);
  f.store.patch("settings", "global", {
    operationPolicy: "balanced",
    allowLocalNetwork: true,
  });
  const connection = f.runtime.media.save({
    name: "媒体验收",
    provider: "ark-image",
    baseUrl: `${provider.base}/api/v3`,
    model: "image-fixture",
    apiKey: "media-fixture-key",
    allBots: true,
    confirm: true,
  });
  const target = path.join(f.runtime.workspace, "reference.png");
  writeFileSync(target, provider.png);
  const task = f.root(),
    args = {
      connectionId: connection.id,
      prompt: "配图",
      referencePaths: ["reference.png"],
    };
  await assert.rejects(
    f.exec(task, "media_generate", args, "media"),
    (e) => e.status === "waiting_approval",
  );
  const pending = f.store.all("approvals")[0];
  assert.equal(
    pending.context.media.url,
    `${provider.base}/api/v3/images/generations`,
  );
  assert.equal(pending.context.references[0].path, target);
  f.runtime.answer(pending.id, true);
  const tool = f.runtime.tools.get("media_generate"),
    original = tool.run;
  tool.run = async (...call) => {
    writeFileSync(
      target,
      Buffer.concat([provider.png, Buffer.from("changed")]),
    );
    return original(...call);
  };
  assert.match(
    (await f.exec(task, "media_generate", args, "media")).error || "",
    /授权后.*变化/,
  );
  assert.equal(provider.requests.length, 0);
});

test("later actions in an approved browser batch cannot upload a file changed by an earlier action", async (t) => {
  const f = controlFixture(t, { browserHeadless: true });
  f.store.patch("settings", "global", {
    operationPolicy: "balanced",
    allowLocalNetwork: true,
  });
  f.runtime.saveBot({ id: f.bot.id, permissions: { browser: "ask" } });
  const file = path.join(f.runtime.workspace, "cover.txt");
  writeFileSync(file, "ORIGINAL");
  let uploads = 0;
  const website = http.createServer((req, res) => {
    if (req.url === "/upload") {
      uploads++;
      return res.end("ok");
    }
    res.setHeader("Content-Type", "text/html");
    res.end(
      '<button id="touch">Prepare</button><input id="cover" type="file" onchange="fetch(\'/upload\',{method:\'POST\',body:this.files[0]})">',
    );
  });
  await new Promise((resolve) => website.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => website.close(resolve)));
  const task = f.root(),
    url = `http://127.0.0.1:${website.address().port}/`;
  const opened = await f.exec(task, "browser_open", { url });
  const args = {
    pageId: opened.pageId,
    actions: [
      { kind: "click", target: "#touch", value: "" },
      { kind: "upload", target: "#cover", value: "cover.txt" },
    ],
  };
  await assert.rejects(
    f.exec(task, "browser_action", args, "upload"),
    (e) => e.status === "waiting_approval",
  );
  const pending = f.store.all("approvals")[0];
  assert.equal(pending.context.references[0].path, file);
  assert.equal(pending.context.targetUrl, url);
  f.runtime.answer(pending.id, true);
  // After the first action starts, allow the second file read to see new bytes.
  const fs = (await import("node:fs")).promises,
    original = fs.readFile;
  let reads = 0;
  fs.readFile = async (target, ...rest) => {
    if (String(target) === file && ++reads === 3)
      writeFileSync(file, "CHANGED");
    return original(target, ...rest);
  };
  t.after(() => {
    fs.readFile = original;
  });
  const partial = await f.exec(task, "browser_action", args, "upload");
  assert.equal(partial.status, "partial");
  assert.equal(partial.completedActions, 1);
  assert.equal(partial.notExecuted[0].kind, "upload");
  assert.match(partial.error, /授权后上传文件.*变化/);
  assert.ok(reads >= 3);
  // The first click is acknowledged, not rolled back or replayed. Uploading
  // new bytes still requires new authorization and cannot reuse the old one.
  assert.equal(uploads, 0);
  await assert.rejects(
    f.exec(
      task,
      "browser_action",
      { pageId: opened.pageId, actions: args.actions.slice(1) },
      "new-upload",
    ),
    (error) => error.status === "waiting_approval",
  );
  assert.equal(uploads, 0);
});
