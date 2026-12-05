import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { controlFixture } from "./control-fixture.mjs";
import { serve } from "../server/http.mjs";

async function setup(t, options = {}) {
  const f = controlFixture(t, options);
  f.a = f.runtime.saveBot({ id: f.bot.id, name: "A 主 Bot", botKind: "main" });
  f.b = f.runtime.saveBot({ name: "B 主 Bot", botKind: "main" });
  for (const [name, bot] of [
    ["A", f.a],
    ["B", f.b],
  ])
    await f.runtime.botWorkspaces.setDirectory(
      bot.botWorkspaceId,
      path.join(f.directory, name),
    );
  f.member = f.runtime.saveBot({
    name: "A 写作",
    botKind: "member",
    botWorkspaceId: f.a.botWorkspaceId,
  });
  f.plan = () =>
    f.runtime.maintenance.preview("delete_workspace", f.a.botWorkspaceId);
  f.remove = (plan = f.plan()) =>
    f.runtime.maintenance.execute({
      action: plan.action,
      targetId: plan.targetId,
      confirmation: plan.confirmation,
      previewToken: plan.previewToken,
    });
  return f;
}

test("workspace deletion purges owned work, plans and knowledge while retaining another workspace, shared data and actual files", async (t) => {
  const f = await setup(t);
  const group = f.runtime.saveGroup({
    name: "A 群",
    members: [f.a.id, f.member.id],
    leaderId: f.a.id,
  });
  const root = f.runtime.enqueue({
    botId: f.a.id,
    conversationId: `group:${group.id}`,
    goal: "A work",
  });
  const child = f.runtime.enqueue({
    botId: f.member.id,
    parentId: root.id,
    goal: "A child",
  });
  const other = f.runtime.enqueue({ botId: f.b.id, goal: "B stays" });
  const file = path.join(f.directory, "A", "article.txt");
  writeFileSync(file, "A 的成果文件保留");
  f.store.message(`group:${group.id}`, "user", "A history", {
    taskId: root.id,
  });
  f.store.message(`bot:${f.b.id}`, "user", "B history", { taskId: other.id });
  f.store.appendContext(root.id, { role: "user", content: "A context" });
  f.store.appendContext(other.id, { role: "user", content: "B context" });
  f.store.db
    .prepare("INSERT INTO calls VALUES(?,?,?)")
    .run("own-call", child.id, JSON.stringify({ name: "file_read" }));
  f.store.put("schedules", {
    id: "own-plan",
    botId: f.member.id,
    conversationId: `bot:${f.member.id}`,
    enabled: true,
  });
  f.store.put("schedules", {
    id: "other-plan",
    botId: f.b.id,
    conversationId: `bot:${f.b.id}`,
    enabled: true,
  });
  f.store.put("websites", { id: "own-site", botId: f.a.id });
  f.store.put("websites", { id: "other-site", botId: f.b.id });
  f.store.put("connections", {
    id: "shared",
    botIds: [f.a.id, f.member.id, f.b.id],
  });
  f.store.put("modelConnections", { id: "model-shared", name: "共用 API" });
  f.store.put("artifacts", {
    id: "old-result",
    taskId: child.id,
    path: "article.txt",
    workspace: path.dirname(file),
  });
  f.store.put("modelUsage", { id: "usage", taskId: root.id, input: 123 });
  for (const kind of ["memories", "skills"]) {
    f.store.put(kind, {
      id: "own",
      scope: `bot:${f.a.id}`,
      botWorkspaceId: f.a.botWorkspaceId,
    });
    f.store.put(kind, {
      id: "site",
      scope: "site:https://example.test",
      botWorkspaceId: f.a.botWorkspaceId,
    });
    f.store.put(kind, {
      id: "global",
      scope: "global",
      sourceTaskId: root.id,
      botWorkspaceId: f.a.botWorkspaceId,
    });
    f.store.put(kind, {
      id: "other",
      scope: `bot:${f.b.id}`,
      sourceTaskId: root.id,
    });
  }
  f.store.put("versions", {
    id: "own-version",
    snapshot: { scope: `bot:${f.member.id}` },
  });
  f.store.put("versions", {
    id: "global-version",
    snapshot: { scope: "global", sourceTaskId: root.id },
  });
  f.vault.set("model:model-shared", "keep-api");
  f.vault.set(`website-login:own-site`, "forget-login");
  f.vault.set(`browser-login:${f.member.id}:chat`, "forget-browser");
  f.vault.set(`browser-task:${child.id}`, "forget-task");
  f.vault.set(`website-login:other-site`, "keep-login");
  const plan = f.plan();
  assert.equal(plan.botCount, 2);
  assert.equal(plan.groupCount, 1);
  assert.equal(plan.purgeTaskCount, 2);
  assert.equal(plan.scheduleCount, 1);
  const otherMessages = f.store.messages(`bot:${f.b.id}`);
  const result = await f.remove(plan);
  assert.equal(f.store.get("botWorkspaces", f.a.botWorkspaceId), null);
  assert.ok(f.store.get("botWorkspaces", f.b.botWorkspaceId));
  assert.deepEqual(
    f.store.all("bots").map((b) => b.id),
    [f.b.id],
  );
  assert.deepEqual(
    f.store.all("tasks").map((t) => t.id),
    [other.id],
  );
  assert.equal(f.store.get("tasks", other.id).status, "queued");
  assert.equal(f.store.get("groups", group.id), null);
  assert.equal(f.store.contextCount(root.id), 0);
  assert.equal(f.store.contextCount(other.id), 1);
  assert.equal(f.store.call("own-call"), null);
  assert.equal(f.store.messages(`group:${group.id}`).length, 0);
  assert.deepEqual(f.store.messages(`bot:${f.b.id}`), otherMessages);
  assert.equal(f.store.get("schedules", "own-plan"), null);
  assert.equal(f.store.get("schedules", "other-plan").enabled, true);
  assert.deepEqual(f.store.get("connections", "shared").botIds, [f.b.id]);
  assert.equal(f.store.get("websites", "own-site"), null);
  assert.ok(f.store.get("websites", "other-site"));
  for (const kind of ["memories", "skills"])
    assert.deepEqual(
      f.store.all(kind).map((v) => v.id),
      ["global", "other"],
    );
  assert.deepEqual(
    f.store.all("versions").map((v) => v.id),
    ["global-version"],
  );
  assert.equal(f.vault.has("website-login:own-site"), false);
  assert.equal(f.vault.has(`browser-login:${f.member.id}:chat`), false);
  assert.equal(f.vault.has(`browser-task:${child.id}`), false);
  assert.equal(f.vault.get("website-login:other-site"), "keep-login");
  assert.equal(f.vault.get("model:model-shared"), "keep-api");
  assert.ok(f.store.get("modelConnections", "model-shared"));
  assert.equal(f.store.all("modelUsage").length, 1);
  assert.equal(f.store.all("artifacts").length, 1);
  assert.equal(readFileSync(file, "utf8"), "A 的成果文件保留");
  assert.ok(existsSync(result.backupPath));
  const backup = new DatabaseSync(result.backupPath, { readOnly: true });
  assert.ok(
    backup
      .prepare("SELECT 1 FROM records WHERE kind='bots' AND id=?")
      .get(f.a.id),
  );
  backup.close();
  await f.restart();
  assert.equal(f.store.get("bots", f.a.id), null);
  assert.equal(f.store.get("tasks", root.id), null);
  assert.equal(f.runtime.botWorkspaces.list().length, 1);
});

test("deleting a running workspace drains only its task before erasure and does not cancel another running owner", async (t) => {
  let started = 0,
    signalStarted;
  const began = new Promise((resolve) => {
    signalStarted = resolve;
  });
  const f = await setup(t, {
    complete: async (_b, _m, _t, _k, signal) => {
      if (++started === 2) signalStarted();
      await new Promise((resolve) =>
        signal.addEventListener("abort", () => setTimeout(resolve, 20), {
          once: true,
        }),
      );
      return { role: "assistant", content: "late response" };
    },
  });
  const a = f.runtime.enqueue({ botId: f.a.id, goal: "running A" });
  const b = f.runtime.enqueue({ botId: f.b.id, goal: "running B" });
  f.runtime.tick();
  await began;
  await f.remove();
  assert.equal(f.runtime.active.has(a.id), false);
  assert.equal(f.store.get("tasks", a.id), null);
  assert.equal(f.store.get("tasks", b.id).status, "running");
  assert.equal(f.runtime.active.get(b.id).controller.signal.aborted, false);
  assert.equal(f.store.messages(`bot:${f.a.id}`).length, 0);
  f.runtime.control(b.id, "cancel");
  await f.runtime.active.get(b.id)?.promise;
});

test("workspace deletion requires current preview and refuses while uploads or folder changes are in flight", async (t) => {
  const f = await setup(t),
    before = f.plan();
  f.runtime.saveBot({
    name: "刚新增的成员",
    botKind: "member",
    botWorkspaceId: f.a.botWorkspaceId,
  });
  await assert.rejects(() => f.remove(before), /范围发生变化/);
  assert.equal(f.runtime.maintenanceBusy, undefined);
  assert.equal(f.store.all("bots").length, 4);
  f.runtime.uploads.processing.set(`bot:${f.a.id}`, Promise.resolve());
  await assert.rejects(() => f.remove(), /附件正在处理/);
  f.runtime.uploads.processing.clear();
  f.runtime.botWorkspaces.changing.add(f.a.botWorkspaceId);
  await assert.rejects(() => f.remove(), /正在更新/);
  f.runtime.botWorkspaces.changing.clear();
  const plan = f.plan();
  await assert.rejects(
    () => f.runtime.maintenance.execute({ ...plan, confirmation: "错误确认" }),
    /确认文字/,
  );
  assert.ok(f.store.get("bots", f.a.id));
});

test("legacy mixed groups retain foreign bots and history; foreign relay records are stopped instead of erased", async (t) => {
  const f = await setup(t);
  f.store.put("groups", {
    id: "legacy-mixed",
    name: "旧混合群",
    members: [f.a.id, f.member.id, f.b.id],
    leaderId: f.a.id,
    reviewerId: f.member.id,
  });
  const a = f.runtime.enqueue({ botId: f.a.id, goal: "A old root" });
  const b = f.runtime.enqueue({ botId: f.b.id, goal: "B old relay" });
  f.store.patch("tasks", b.id, { parentId: a.id, rootId: a.id });
  f.store.message("group:legacy-mixed", "user", "其他成员仍需保留这条消息", {
    taskId: b.id,
  });
  f.store.put("runtimeIssues", { id: "b-issue", taskId: b.id, rootId: a.id });
  f.store.put("schedules", {
    id: "legacy-schedule",
    botId: f.b.id,
    conversationId: `bot:${f.b.id}`,
    scopeConversationId: `bot:${f.a.id}`,
    enabled: true,
  });
  const plan = f.plan();
  assert.equal(plan.groupCount, 0);
  assert.equal(plan.mixedGroupCount, 1);
  assert.equal(plan.externalTaskCount, 1);
  assert.equal(plan.scheduleCount, 1);
  await f.remove(plan);
  const mixed = f.store.get("groups", "legacy-mixed");
  assert.deepEqual(mixed.members, [f.b.id]);
  assert.equal(mixed.leaderId, f.b.id);
  assert.equal(mixed.reviewerId, "");
  assert.equal(f.store.get("tasks", b.id).status, "cancelled");
  assert.ok(f.store.get("runtimeIssues", "b-issue"));
  assert.equal(f.store.messages("group:legacy-mixed").length, 1);
  assert.equal(f.store.get("schedules", "legacy-schedule"), null);
});

test("workspace deletion HTTP is authenticated, validates a fresh scope and permits clean reuse without resurrection", async (t) => {
  const f = await setup(t),
    server = await serve(f.runtime, {
      port: 0,
      token: "workspace-delete-test",
    });
  t.after(() => server.close());
  const headers = {
    Authorization: "Bearer workspace-delete-test",
    "Content-Type": "application/json",
  };
  const url = `${server.url}/api/maintenance`;
  assert.equal((await fetch(url, { method: "POST" })).status, 401);
  const plan = await (
    await fetch(
      `${url}/preview?action=delete_workspace&targetId=${f.a.botWorkspaceId}`,
      { headers },
    )
  ).json();
  assert.equal(
    (
      await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: plan.action,
          targetId: plan.targetId,
          confirmation: plan.confirmation,
        }),
      })
    ).status,
    400,
  );
  const removed = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(plan),
  });
  assert.equal(removed.status, 200);
  const next = f.runtime.saveBot({ name: "新的主 Bot", botKind: "main" });
  await f.runtime.botWorkspaces.setDirectory(
    next.botWorkspaceId,
    path.join(f.directory, "A"),
  );
  for (const bot of [f.b, next]) {
    const p = f.runtime.maintenance.preview(
      "delete_workspace",
      bot.botWorkspaceId,
    );
    await f.runtime.maintenance.execute(p);
  }
  await f.restart();
  assert.equal(f.store.all("bots").length, 0);
  assert.equal(f.store.all("botWorkspaces").length, 0);
  assert.ok(existsSync(path.join(f.directory, "A")));
});

test("failed credential cleanup rolls back workspace record deletion and leaves a database backup", async (t) => {
  const f = await setup(t);
  const root = f.runtime.enqueue({
    botId: f.a.id,
    goal: "do not erase on failure",
  });
  const original = f.vault.forgetKeys;
  f.vault.forgetKeys = () => {
    throw new Error("credential store write unavailable");
  };
  await assert.rejects(() => f.remove(), /credential store write unavailable/);
  f.vault.forgetKeys = original;
  assert.ok(f.store.get("bots", f.a.id));
  assert.ok(f.store.get("botWorkspaces", f.a.botWorkspaceId));
  assert.equal(f.store.get("tasks", root.id).status, "cancelled");
  assert.equal(f.runtime.maintenanceBusy, false);
  await f.remove();
  assert.equal(f.store.get("tasks", root.id), null);
});

test("workspace cleanup interrupts residual media polling even when its owner task already ended", async (t) => {
  const f = await setup(t);
  const task = f.runtime.enqueue({
    botId: f.a.id,
    goal: "finished with pending media",
  });
  f.store.patch("tasks", task.id, { status: "completed" });
  const job = f.store.put("mediaJobs", {
    id: "old-media",
    taskId: task.id,
    botId: f.a.id,
    status: "pending",
  });
  const controller = new AbortController();
  let stopped = false;
  const promise = new Promise((resolve) =>
    controller.signal.addEventListener(
      "abort",
      () => {
        stopped = true;
        resolve();
      },
      { once: true },
    ),
  ).finally(() => f.runtime.media.inflight.delete(job.id));
  f.runtime.media.inflight.set(job.id, { controller, promise });
  await f.remove();
  assert.equal(stopped, true);
  assert.equal(f.store.get("mediaJobs", job.id), null);
  assert.equal(f.runtime.media.inflight.size, 0);
});
