import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { controlFixture } from "./control-fixture.mjs";
import { serve } from "../server/http.mjs";

test("clear tasks drains active work, backs up, pauses schedules, preserves configuration and files, and stays cleared after restart", async (t) => {
  let started, finish;
  const began = new Promise((resolve) => {
    started = resolve;
  });
  const f = controlFixture(t, {
    complete: async (_b, _m, _t, _k, signal) => {
      started();
      await new Promise((resolve) => {
        finish = resolve;
        signal.addEventListener("abort", () => setTimeout(resolve, 20), {
          once: true,
        });
      });
      return {
        role: "assistant",
        content: "late response must not recreate deleted work",
      };
    },
  });
  const group = f.runtime.saveGroup({
    name: "保留群",
    members: [f.bot.id],
    leaderId: f.bot.id,
  });
  f.store.put("schedules", {
    id: "daily",
    botId: f.bot.id,
    conversationId: `group:${group.id}`,
    enabled: true,
    nextRunAt: Date.now() + 100000,
  });
  f.store.put("websites", {
    id: "site",
    botId: f.bot.id,
    origin: "https://site.test",
  });
  f.store.put("memories", {
    id: "personal",
    scope: `bot:${f.bot.id}`,
    content: "长期偏好",
  });
  f.store.put("memories", {
    id: "temporary",
    scope: "task:old",
    content: "临时要求",
  });
  f.vault.set("shared-api", "secret-retained");
  const file = path.join(f.runtime.workspace, "article.md");
  writeFileSync(file, "真实稿件保留");
  const task = f.root();
  f.store.put("artifacts", {
    id: "artifact",
    taskId: task.id,
    path: "article.md",
  });
  await assert.rejects(
    () =>
      f.runtime.maintenance.execute({
        action: "clear_tasks",
        confirmation: "wrong",
      }),
    /确认/,
  );
  assert.equal(f.store.get("tasks", task.id).status, "queued");
  f.runtime.tick();
  await began;
  const pending = f.runtime.maintenance.execute({
    action: "clear_tasks",
    confirmation: "清空全部任务",
  });
  assert.throws(() => f.root(), /正在清理/);
  const result = await pending;
  finish();
  assert.equal(f.runtime.active.size, 0);
  assert.equal(f.store.all("tasks").length, 0);
  assert.equal(f.store.messages(`bot:${f.bot.id}`).length, 0);
  assert.equal(f.store.all("schedules")[0].enabled, false);
  assert.equal(f.store.all("groups").length, 1);
  assert.equal(f.store.all("websites").length, 1);
  assert.equal(f.store.all("memories").length, 1);
  assert.equal(f.vault.get("shared-api"), "secret-retained");
  assert.equal(readFileSync(file, "utf8"), "真实稿件保留");
  assert.equal(f.store.all("artifacts").length, 1);
  assert.ok(existsSync(result.backupPath));
  const backup = new DatabaseSync(result.backupPath, { readOnly: true });
  assert.equal(
    JSON.parse(
      backup
        .prepare("SELECT body FROM records WHERE kind='tasks' AND id=?")
        .get(task.id).body,
    ).status,
    "cancelled",
  );
  backup.close();
  await f.restart();
  f.runtime.tick();
  assert.equal(f.store.all("tasks").length, 0);
});

test("deleting a Bot stops its entire relay, removes membership, retains other work and shared API, and deleting the last Bot does not resurrect it", async (t) => {
  const f = controlFixture(t),
    worker = f.runtime.saveBot({ name: "写作" });
  const group = f.runtime.saveGroup({
    name: "团队",
    members: [f.bot.id, worker.id],
    leaderId: worker.id,
    reviewerId: worker.id,
  });
  const root = f.root();
  const child = f.runtime.enqueue({
    botId: worker.id,
    parentId: root.id,
    goal: "write",
    source: "delegation",
  });
  const separate = f.root();
  f.vault.set("shared-api", "preserved");
  f.vault.set(`browser-login:${worker.id}:old-chat`, "deleted-private-session");
  f.vault.set(`browser-task:${child.id}`, "deleted-task-session");
  f.vault.set(`browser-login:${f.bot.id}:my-chat`, "unrelated-session");
  f.store.put("connections", { id: "conn", botIds: [f.bot.id, worker.id] });
  await f.runtime.maintenance.execute({
    action: "delete_bot",
    targetId: worker.id,
    confirmation: worker.name,
  });
  assert.equal(f.store.get("bots", worker.id), null);
  assert.equal(f.store.get("tasks", root.id).status, "cancelled");
  assert.equal(f.store.get("tasks", child.id).status, "cancelled");
  assert.equal(f.store.get("tasks", separate.id).status, "queued");
  assert.deepEqual(f.store.get("groups", group.id).members, [f.bot.id]);
  assert.equal(f.store.get("groups", group.id).reviewerId, "");
  assert.deepEqual(f.store.get("connections", "conn").botIds, [f.bot.id]);
  assert.equal(f.vault.get("shared-api"), "preserved");
  assert.equal(f.vault.has(`browser-login:${worker.id}:old-chat`), false);
  assert.equal(f.vault.has(`browser-task:${child.id}`), false);
  assert.equal(f.vault.has(`browser-login:${f.bot.id}:my-chat`), true);
  await f.runtime.maintenance.execute({
    action: "delete_bot",
    targetId: f.bot.id,
    confirmation: f.bot.name,
  });
  await f.restart();
  assert.equal(f.store.all("bots").length, 0);
  assert.equal(f.store.get("groups", group.id).members.length, 0);
});

test("deleting a group cancels delegated work but keeps members, other groups and unrelated schedules", async (t) => {
  const f = controlFixture(t),
    worker = f.runtime.saveBot({ name: "群外" });
  const group = f.runtime.saveGroup({
    name: "删除群",
    members: [f.bot.id],
    leaderId: f.bot.id,
  });
  const retained = f.runtime.saveGroup({
    name: "保留群",
    members: [worker.id],
    leaderId: worker.id,
  });
  const root = f.runtime.enqueue({
    botId: f.bot.id,
    conversationId: `group:${group.id}`,
    goal: "group work",
  });
  const child = f.runtime.enqueue({
    botId: worker.id,
    parentId: root.id,
    source: "delegation",
    goal: "outside group",
  });
  f.store.put("schedules", {
    id: "one",
    enabled: true,
    botId: f.bot.id,
    conversationId: `group:${group.id}`,
  });
  f.store.put("schedules", {
    id: "two",
    enabled: true,
    botId: worker.id,
    conversationId: `group:${retained.id}`,
  });
  await f.runtime.maintenance.execute({
    action: "delete_group",
    targetId: group.id,
    confirmation: group.name,
  });
  assert.equal(f.store.all("bots").length, 2);
  assert.equal(f.store.get("groups", group.id), null);
  assert.ok(f.store.get("groups", retained.id));
  assert.equal(f.store.get("tasks", child.id).status, "cancelled");
  assert.equal(f.store.get("schedules", "one").enabled, false);
  assert.equal(f.store.get("schedules", "two").enabled, true);
});

test("maintenance HTTP requires authentication and exact confirmation; active maintenance rejects concurrent mutations", async (t) => {
  const f = controlFixture(t);
  f.root();
  const server = await serve(f.runtime, { port: 0, token: "test-auth" });
  t.after(() => server.close());
  const url = `${server.url}/api/maintenance`;
  assert.equal((await fetch(url, { method: "POST" })).status, 401);
  const headers = {
    Authorization: "Bearer test-auth",
    "Content-Type": "application/json",
  };
  const bad = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "clear_tasks" }),
  });
  assert.equal(bad.status, 400);
  assert.equal(f.store.all("tasks").length, 1);
  f.runtime.maintenanceBusy = true;
  assert.equal(
    (
      await fetch(`${server.url}/api/chat`, {
        method: "POST",
        headers,
        body: "{}",
      })
    ).status,
    409,
  );
  f.runtime.maintenanceBusy = false;
  const result = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      action: "clear_tasks",
      confirmation: "清空全部任务",
    }),
  });
  assert.equal(result.status, 200);
  assert.equal(f.store.all("tasks").length, 0);
});
