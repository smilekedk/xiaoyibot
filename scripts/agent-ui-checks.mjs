import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export async function agentState(page) {
  return page.evaluate(async () => {
    const { token } = await (await fetch("/api/bootstrap")).json();
    return (
      await fetch("/api/state", {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
  });
}
export async function verifyAgentWorkflow(page, release, prefix = "agents") {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page
    .getByLabel("给 Bot 发消息", { exact: true })
    .fill(
      "请根据任务临时创建研究和编辑助手，收取它们的文件后汇总，完成后自动回收。",
    );
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page
    .locator(".task-card .agent-badge")
    .nth(1)
    .waitFor({ timeout: 30000 });
  assert.equal(await page.locator(".bot-nav").count(), 1);
  await page.reload();
  await page.locator(".task-card .agent-badge").nth(1).waitFor();
  let state = await agentState(page);
  assert.equal(state.bots.length, 1);
  assert.equal(state.agents.length, 2);
  assert.ok(state.agents.every((a) => a.status === "active"));
  await page.screenshot({
    path: `test-output/${prefix}-running.png`,
    fullPage: true,
  });
  release();
  await page
    .locator(".message-scroll")
    .getByText(
      "已汇总两位临时 Agent 的成果，文件：temporary-agent-summary.md。",
      { exact: true },
    )
    .waitFor({ timeout: 45000 });
  await page
    .locator(".task-card .agent-badge")
    .filter({ hasText: "已回收" })
    .nth(1)
    .waitFor({ timeout: 15000 });
  state = await agentState(page);
  assert.ok(state.tasks.every((task) => task.status === "completed"));
  assert.ok(state.agents.every((agent) => agent.status === "released"));
  assert.equal(state.artifacts.length, 3);
  assert.equal(await page.locator(".bot-nav").count(), 1);
  assert.equal(
    await page
      .getByText("过早回复，执行器应先收取子任务成果。", { exact: true })
      .count(),
    0,
  );
  await page.screenshot({
    path: `test-output/${prefix}-complete.png`,
    fullPage: true,
  });
  await page
    .locator(".task-card")
    .filter({ hasText: "临时研究员" })
    .locator(".task-title")
    .click();
  const dialog = page.getByRole("dialog", { name: "任务详情", exact: true });
  await dialog
    .getByRole("heading", { name: "交付结果", exact: true })
    .waitFor();
  await dialog.getByText("临时 Agent · 已回收", { exact: true }).waitFor();
  await page.screenshot({
    path: `test-output/${prefix}-detail.png`,
    fullPage: true,
  });
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await page.getByRole("button", { name: /^成果/ }).click();
  const link = page.getByRole("link", { name: /temporary-agent-summary\.md/ });
  if (await page.evaluate(() => Boolean(window.xiaoyiDesktop))) {
    const file = await page.evaluate(
      async (href) => {
        const response = await fetch(href);
        return {
          ok: response.ok,
          disposition: response.headers.get("content-disposition"),
          text: await response.text(),
        };
      },
      await link.getAttribute("href"),
    );
    assert.equal(file.ok, true);
    assert.match(file.disposition, /attachment/);
    assert.match(file.text, /茶文化.*\n.*primary sources/s);
  } else {
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      link.click(),
    ]);
    assert.match(
      readFileSync(await download.path(), "utf8"),
      /茶文化.*\n.*primary sources/s,
    );
  }
  await page.reload();
  await page.locator(".bot-nav").waitFor();
  assert.equal(
    (await agentState(page)).agents.filter((a) => a.status === "released")
      .length,
    2,
  );
  assert.deepEqual(errors, []);
  return state;
}
