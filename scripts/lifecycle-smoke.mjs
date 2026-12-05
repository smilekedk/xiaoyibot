import { _electron as electron } from "playwright";
import {
  mkdirSync,
  mkdtempSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";

mkdirSync("test-output", { recursive: true });
const directory = mkdtempSync(path.resolve("test-output/lifecycle-"));
const executablePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : undefined;
const report = {
  executable: executablePath || "development",
  directory,
  startedAt: new Date().toISOString(),
  checks: [],
};
const requests = new Map();
const gates = new Map();
let app, page, baseUrl, token;
function gate(marker) {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  gates.set(marker, { promise, release });
}
function release(marker) {
  gates.get(marker)?.release();
  gates.delete(marker);
}
function record(check, evidence) {
  report.checks.push({ check, evidence, at: new Date().toISOString() });
  console.log(`PASS ${check}: ${JSON.stringify(evidence)}`);
}
async function until(read, predicate, label, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}; last state: ${JSON.stringify(value)}`);
}
async function api(endpoint, body) {
  const response = await fetch(`${baseUrl}/api/${endpoint}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(5000),
  });
  const value = await response.json();
  assert.ok(response.ok, `${endpoint}: ${JSON.stringify(value)}`);
  return value;
}
const state = () => api("state");
async function completed(taskId) {
  const value = await until(
    () => api(`tasks/${taskId}`),
    (entry) =>
      ["completed", "failed", "needs_attention"].includes(entry.task.status),
    `task ${taskId}`,
  );
  assert.equal(value.task.status, "completed", value.task.error);
  for (const call of value.calls) {
    assert.equal(call.status, "done");
    assert.equal(Boolean(JSON.parse(call.result).error), false, call.result);
  }
  return value;
}
const fixtureServer = http.createServer(async (request, response) => {
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    const goal = input.messages
      .find((message) => message.role === "user")
      .content.split("当前目标：\n")
      .at(-1);
    const marker = /^\[([a-z_]+)\]/.exec(goal)?.[1];
    assert.ok(marker, `Unknown fixture task: ${goal}`);
    let message;
    if (input.messages.some((entry) => entry.role === "tool")) {
      message = { role: "assistant", content: `${marker} 验证完成` };
    } else {
      const count = (requests.get(marker) || 0) + 1;
      requests.set(marker, count);
      await gates.get(marker)?.promise;
      const name = marker === "plan" ? "schedule_create" : "file_write";
      const args =
        marker === "plan"
          ? {
              name: "聊天创建的每日计划",
              prompt: "[daily_plan] 生成每日记录",
              kind: "daily",
              time: "09:00",
              minutes: 60,
            }
          : {
              path: `lifecycle/${marker}-${count}.md`,
              content: `# ${marker}\n\n真实文件工具执行：${count}\n`,
              expectedHash: "",
            };
      message = {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `${marker}-${count}`,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      };
    }
    if (!response.destroyed) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message }] }));
    }
  } catch (error) {
    if (!response.destroyed) {
      response.writeHead(500);
      response.end(String(error));
    }
  }
});
await new Promise((resolve) => fixtureServer.listen(0, "127.0.0.1", resolve));
async function launch() {
  app = await electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: ["."] }),
    env: { ...process.env, XIAOYI_DESKTOP_DATA: directory },
    timeout: 45000,
  });
  page = await app.firstWindow();
  await page
    .locator(".workspace-onboarding, .app-shell")
    .waitFor({ timeout: 45000 });
  if (
    await page
      .getByRole("button", { name: "保存并进入工作台", exact: true })
      .isVisible()
  )
    await page
      .getByRole("button", { name: "保存并进入工作台", exact: true })
      .click();
  await page
    .getByRole("button", { name: "自动化", exact: true })
    .waitFor({ timeout: 45000 });
  baseUrl = new URL(page.url()).origin;
  const bootstrap = await (await fetch(`${baseUrl}/api/bootstrap`)).json();
  token = bootstrap.token;
  report.version = bootstrap.version;
}
try {
  await launch();
  const original = (await state()).bots[0];
  const bot = await api("bots", {
    id: original.id,
    provider: "custom",
    baseUrl: `http://127.0.0.1:${fixtureServer.address().port}/v1`,
    model: "local-lifecycle-fixture",
    avatarStyle: "star",
    color: "#f52845",
  });
  const conversationId = `bot:${bot.id}`;
  const send = (content) =>
    api("chat", { botId: bot.id, conversationId, content });

  gate("refresh");
  const refreshTask = await send("[refresh] 刷新界面时继续生成文件");
  await until(
    () => requests.get("refresh"),
    (count) => count === 1,
    "model started before reload",
  );
  const engineBefore = JSON.parse(
    readFileSync(path.join(directory, "data/executor.lock")),
  ).pid;
  await page.reload();
  await page.getByRole("button", { name: "自动化", exact: true }).waitFor();
  assert.equal((await api(`tasks/${refreshTask.id}`)).task.status, "running");
  assert.equal(requests.get("refresh"), 1);
  assert.equal(
    JSON.parse(readFileSync(path.join(directory, "data/executor.lock"))).pid,
    engineBefore,
  );
  release("refresh");
  await completed(refreshTask.id);
  assert.ok(
    existsSync(path.join(directory, "data/workspace/lifecycle/refresh-1.md")),
  );
  record("reload_keeps_task_running", {
    sameTask: refreshTask.id,
    sameEngine: engineBefore,
    fileWritten: true,
  });

  await page.getByRole("button", { name: "自动化", exact: true }).click();
  await page.getByRole("button", { name: "创建自动任务", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("任务名称").fill("托盘常驻验证");
  await dialog
    .getByLabel("任务目标")
    .fill("[tray_schedule] 写入后台定时执行记录");
  await dialog.getByLabel("执行频率").selectOption("interval");
  await dialog.getByLabel("间隔分钟").fill("1");
  await dialog
    .getByRole("button", { name: "保存自动任务", exact: true })
    .click();
  await dialog.waitFor({ state: "hidden" });
  let schedule = (await state()).schedules.find(
    (entry) => entry.name === "托盘常驻验证",
  );
  assert.equal(schedule.minutes, 1);
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].close(),
  );
  assert.equal(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].isVisible(),
    ),
    false,
  );
  console.log(
    `Waiting for real one-minute timer while window is hidden: ${new Date(schedule.nextRunAt).toISOString()}`,
  );
  let scheduledTask = await until(
    async () =>
      (await state()).tasks.find(
        (task) => task.source === `schedule:${schedule.id}`,
      ),
    Boolean,
    "tray schedule fired",
    75000,
  );
  await completed(scheduledTask.id);
  assert.equal(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].isVisible(),
    ),
    false,
  );
  record("window_close_keeps_scheduler_running", {
    hidden: true,
    task: scheduledTask.id,
    plannedAt: schedule.nextRunAt,
    createdAt: scheduledTask.createdAt,
  });
  schedule = await api("schedules", { ...schedule, enabled: false });

  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].show(),
  );
  const planTask = await send("[plan] 请安排每天北京时间 09:00 生成每日记录");
  await completed(planTask.id);
  const daily = (await state()).schedules.find(
    (entry) => entry.name === "聊天创建的每日计划",
  );
  assert.equal(daily.kind, "daily");
  assert.equal(daily.time, "09:00");
  record("model_tool_creates_daily_plan", {
    schedule: daily.id,
    time: daily.time,
    timeZone: daily.timeZone,
  });

  const paused = await api("schedules", {
    name: "暂停计划验证",
    conversationId,
    botId: bot.id,
    prompt: "[paused_schedule] 此任务不应执行",
    kind: "interval",
    minutes: 1,
    enabled: false,
  });
  schedule = await api("schedules", { ...schedule, enabled: true });
  gate("restart");
  const restartTask = await send("[restart] 退出后重新启动，继续生成文件");
  await until(
    () => requests.get("restart"),
    (count) => count === 1,
    "model started before quit",
  );
  const oldUrl = baseUrl;
  await app.close();
  app = null;
  assert.equal(existsSync(path.join(directory, "data/executor.lock")), false);
  await assert.rejects(
    fetch(`${oldUrl}/api/bootstrap`, { signal: AbortSignal.timeout(1500) }),
  );
  const beforeOffline = requests.get("tray_schedule");
  console.log(
    `Fully quit. Waiting across the next real schedule time: ${new Date(schedule.nextRunAt).toISOString()}`,
  );
  await until(
    () => Date.now(),
    (stamp) => stamp > schedule.nextRunAt + 750,
    "deadline elapsed while quit",
    75000,
  );
  assert.equal(requests.get("tray_schedule"), beforeOffline);
  assert.equal(requests.get("paused_schedule"), undefined);
  record("full_quit_stops_executor", {
    endpointClosed: true,
    lockReleased: true,
    noTimerRanWhileQuit: true,
  });
  release("restart");
  await launch();
  await completed(restartTask.id);
  scheduledTask = await until(
    async () =>
      (await state()).tasks.find(
        (task) =>
          task.source === `schedule:${schedule.id}` &&
          task.id !== scheduledTask.id,
      ),
    Boolean,
    "missed schedule recovered",
  );
  await completed(scheduledTask.id);
  let restored = await state();
  assert.equal(
    restored.tasks.filter((task) => task.source === `schedule:${schedule.id}`)
      .length,
    2,
  );
  assert.equal(
    restored.tasks.filter((task) => task.goal.startsWith("[restart]")).length,
    1,
  );
  assert.equal(restored.bots[0].id, bot.id);
  assert.equal(restored.bots[0].model, "local-lifecycle-fixture");
  assert.equal(restored.bots[0].avatarStyle, "star");
  assert.equal(
    restored.schedules.find((entry) => entry.id === daily.id).time,
    "09:00",
  );
  assert.equal(
    restored.schedules.find((entry) => entry.id === paused.id).enabled,
    false,
  );
  assert.equal(requests.get("paused_schedule"), undefined);
  assert.ok(
    restored.schedules.find((entry) => entry.id === schedule.id).nextRunAt >
      Date.now(),
  );
  record("restart_restores_bot_tasks_and_schedules", {
    sameBot: bot.id,
    resumedTask: restartTask.id,
    missedRunsCoalesced: 1,
    pausedScheduleStayedPaused: true,
    schedules: restored.schedules.length,
  });
  await api("schedules", { ...schedule, enabled: false });
  await page.getByRole("button", { name: "自动化", exact: true }).click();
  await page.getByText("聊天创建的每日计划", { exact: true }).waitFor();
  await page.screenshot({
    path: "test-output/lifecycle-schedules.png",
    fullPage: true,
  });
  report.passed = true;
  console.log(
    "Lifecycle smoke passed. Isolated data and local model fixture; no external API calls.",
  );
} catch (error) {
  report.passed = false;
  report.error = String(error.stack || error);
  throw error;
} finally {
  for (const marker of gates.keys()) release(marker);
  await app?.close();
  fixtureServer.closeAllConnections();
  await new Promise((resolve) => fixtureServer.close(resolve));
  report.finishedAt = new Date().toISOString();
  writeFileSync(
    "test-output/lifecycle-report.json",
    JSON.stringify(report, null, 2),
  );
}
