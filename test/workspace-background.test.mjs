import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, readFileSync, renameSync, symlinkSync } from "node:fs";
import { controlFixture } from "./control-fixture.mjs";
import { mediaApiFixture } from "./media-fixture.mjs";
import { triggerSchedule, webhookKeyId } from "../server/schedule-events.mjs";
import { serve } from "../server/http.mjs";

async function owners(t, options = {}) {
  const f = controlFixture(t, options);
  f.a = f.runtime.saveBot({ name: "A", botKind: "main" });
  f.b = f.runtime.saveBot({ name: "B", botKind: "main" });
  for (const bot of [f.a, f.b])
    await f.runtime.botWorkspaces.setDirectory(
      bot.botWorkspaceId,
      path.join(f.directory, bot.name),
    );
  f.store.patch("settings", "global", {
    allowLocalNetwork: true,
    operationPolicy: "workspace_auto",
  });
  return f;
}

async function video(f, t) {
  const provider = await mediaApiFixture();
  t.after(() => provider.close());
  const connection = f.runtime.media.save({
    provider: "ark-video",
    name: "隔离媒体验收",
    baseUrl: `${provider.base}/api/v3`,
    model: "fixture-video",
    apiKey: "isolated-media-fixture-key",
    allBots: true,
    botIds: [],
    confirm: false,
  });
  const task = f.runtime.enqueue({ botId: f.a.id, goal: "生成视频" });
  const job = await f.exec(task, "media_generate", {
    connectionId: connection.id,
    prompt: "owner A video",
  });
  assert.equal(job.status, "queued", JSON.stringify(job));
  f.store.patch("tasks", task.id, { status: "waiting_media" });
  provider.state.remoteStatus = "succeeded";
  return { provider, task, job };
}

test("background media polling uses the job owner workspace even when invoked from another task scope", async (t) => {
  const f = await owners(t);
  const { provider, task, job } = await video(f, t);
  const other = f.runtime.enqueue({ botId: f.b.id, goal: "B unrelated" });
  await f.runtime.botWorkspaces.runTask(other, () =>
    f.runtime.media.poll(job.id),
  );
  const done = f.store.get("mediaJobs", job.id);
  assert.equal(done.status, "completed", done.error);
  const artifact = f.store.get("artifacts", done.artifactIds[0]);
  assert.equal(artifact.workspace, task.workspace);
  assert.deepEqual(
    readFileSync(path.join(task.workspace, artifact.path)),
    provider.mp4,
  );
  assert.equal(existsSync(path.join(other.workspace, "generated")), false);
  assert.equal(existsSync(path.join(f.runtime._workspace, "generated")), false);
  assert.equal(provider.requests.filter((r) => r.method === "POST").length, 1);
});

test("media background tick completes configured owner work while the legacy default directory is unconfigured", async (t) => {
  const f = await owners(t, { workspace: undefined });
  assert.equal(f.runtime.workspaceReady, false);
  const { job } = await video(f, t);
  f.store.patch("mediaJobs", job.id, { nextPollAt: 0 });
  f.runtime.media.tick();
  await Promise.all(
    [...f.runtime.media.inflight.values()].map((v) => v.promise),
  );
  const done = f.store.get("mediaJobs", job.id);
  assert.equal(done.status, "completed", done.error);
});

test("webhook schedules use their owner's configured workspace and reject unavailable owner directories", async (t) => {
  const f = await owners(t, { workspace: undefined });
  f.store.put("schedules", {
    id: "owner-hook",
    kind: "webhook",
    enabled: true,
    botId: f.a.id,
    conversationId: `bot:${f.a.id}`,
    prompt: "整理传入事件",
  });
  const secret = "isolated-webhook-key";
  f.vault.set(webhookKeyId("owner-hook"), secret);
  const result = triggerSchedule(f.runtime, "owner-hook", secret, {
    eventId: "first",
  });
  assert.equal(result.code, 202, JSON.stringify(result.body));
  assert.equal(
    f.store.get("tasks", result.body.taskId).workspace,
    path.join(f.directory, "A"),
  );
  f.store.patch("tasks", result.body.taskId, { status: "completed" });
  renameSync(path.join(f.directory, "A"), path.join(f.directory, "A-original"));
  symlinkSync(
    path.join(f.directory, "B"),
    path.join(f.directory, "A"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const blocked = triggerSchedule(f.runtime, "owner-hook", secret, {
    eventId: "second",
  });
  assert.equal(blocked.code, 503);
  assert.equal(f.store.all("tasks").length, 1);
  assert.equal(f.store.all("scheduleEvents").length, 1);
});

test("read-only main bots cannot create persistent members through clone_bot", async (t) => {
  const f = await owners(t);
  f.runtime.saveBot({ id: f.a.id, accessMode: "read_only" });
  const task = f.runtime.enqueue({ botId: f.a.id, goal: "只读检查团队" });
  const before = f.store.all("bots").length;
  const result = await f.exec(task, "clone_bot", {
    sourceBotId: f.b.id,
    name: "不应被创建",
  });
  assert.match(result.error || "", /只读/);
  assert.equal(f.store.all("bots").length, before);
});

test("queued media restores the frozen owner directory after restart without resubmitting", async (t) => {
  const f = await owners(t, { workspace: undefined });
  const { provider, task, job } = await video(f, t);
  await f.restart();
  assert.equal(f.runtime.workspaceReady, false);
  await f.runtime.media.poll(job.id);
  const done = f.store.get("mediaJobs", job.id);
  assert.equal(done.status, "completed", done.error);
  assert.equal(
    f.store.get("artifacts", done.artifactIds[0]).workspace,
    task.workspace,
  );
  assert.equal(provider.requests.filter((r) => r.method === "POST").length, 1);
});

test("unavailable workspaces do not occupy media polling slots ahead of another owner", async (t) => {
  const f = await owners(t, { workspace: undefined });
  const blocked = f.runtime.enqueue({
    botId: f.b.id,
    goal: "B blocked directory",
  });
  for (let n = 0; n < 3; n++)
    f.store.put("mediaJobs", {
      id: `unavailable-${n}`,
      taskId: blocked.id,
      botId: f.b.id,
      status: "queued",
      remoteId: `missing-${n}`,
      nextPollAt: 0,
    });
  renameSync(
    path.join(f.directory, "B"),
    path.join(f.directory, "B-unavailable"),
  );
  const { provider, job } = await video(f, t);
  f.store.patch("mediaJobs", job.id, { nextPollAt: 0 });
  f.runtime.media.tick();
  await Promise.all(
    [...f.runtime.media.inflight.values()].map((v) => v.promise),
  );
  assert.equal(f.store.get("mediaJobs", job.id).status, "completed");
  for (let n = 0; n < 3; n++)
    assert.equal(
      f.store.get("mediaJobs", `unavailable-${n}`).pollFailures,
      undefined,
    );
  assert.equal(
    provider.requests.filter(
      (r) => r.method === "GET" && r.path.includes("/tasks/"),
    ).length,
    1,
  );
});

test("deleting a workspace removes only its webhook event receipts and credentials", async (t) => {
  const f = await owners(t);
  for (const bot of [f.a, f.b]) {
    f.store.put("schedules", {
      id: `hook-${bot.id}`,
      botId: bot.id,
      kind: "webhook",
      enabled: true,
    });
    f.store.put("scheduleEvents", {
      id: `event-${bot.id}`,
      scheduleId: `hook-${bot.id}`,
      taskId: `former-${bot.id}`,
    });
    f.vault.set(webhookKeyId(`hook-${bot.id}`), `isolated-${bot.id}`);
  }
  const preview = f.runtime.maintenance.preview(
    "delete_workspace",
    f.a.botWorkspaceId,
  );
  await f.runtime.maintenance.execute({
    action: "delete_workspace",
    targetId: f.a.botWorkspaceId,
    confirmation: preview.confirmation,
    previewToken: preview.previewToken,
  });
  assert.equal(f.store.get("schedules", `hook-${f.a.id}`), null);
  assert.equal(f.store.get("scheduleEvents", `event-${f.a.id}`), null);
  assert.equal(f.vault.has(webhookKeyId(`hook-${f.a.id}`)), false);
  assert.equal(f.store.all("scheduleEvents").length, 1);
  assert.ok(f.store.get("schedules", `hook-${f.b.id}`).enabled);
  assert.ok(f.vault.has(webhookKeyId(`hook-${f.b.id}`)));
});

test("a group webhook resolves its leader workspace through the authenticated HTTP setup", async (t) => {
  const f = await owners(t, { workspace: undefined });
  const member = f.runtime.saveBot({
    name: "A member",
    botKind: "member",
    botWorkspaceId: f.a.botWorkspaceId,
  });
  const group = f.runtime.saveGroup({
    name: "A group",
    members: [f.a.id, member.id],
    leaderId: f.a.id,
  });
  const server = await serve(f.runtime, { port: 0 });
  t.after(() => server.close());
  const headers = {
    Authorization: `Bearer ${server.token}`,
    "Content-Type": "application/json",
  };
  const saved = await fetch(`${server.url}/api/schedules`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      kind: "webhook",
      conversationId: `group:${group.id}`,
      prompt: "整理事件",
      enabled: true,
    }),
  });
  assert.equal(saved.status, 200);
  const schedule = await saved.json();
  const keyResponse = await fetch(
    `${server.url}/api/schedules/${schedule.id}/webhook-key`,
    { method: "POST", headers, body: "{}" },
  );
  assert.equal(keyResponse.status, 200);
  const { key, url } = await keyResponse.json();
  const eventHeaders = {
    "Content-Type": "application/json",
    "X-Xiaoyi-Trigger-Key": key,
  };
  const post = () =>
    fetch(url, {
      method: "POST",
      headers: eventHeaders,
      body: JSON.stringify({ eventId: "group-event-1" }),
    });
  const first = await post();
  assert.equal(first.status, 202, await first.clone().text());
  const result = await first.json();
  const task = f.store.get("tasks", result.taskId);
  assert.equal(task.botId, f.a.id);
  assert.equal(task.botWorkspaceId, f.a.botWorkspaceId);
  assert.equal(task.workspace, path.join(f.directory, "A"));
  assert.equal((await post()).status, 200);
  assert.equal(f.store.all("tasks").length, 1);
});
