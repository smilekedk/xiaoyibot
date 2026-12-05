import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import { requestCharacters } from "../server/context.mjs";

function setup(
  t,
  { mode = "auto", goal = "发布一篇新文章", current = "" } = {},
) {
  const f = controlFixture(t);
  const task = f.root();
  f.store.patch("tasks", task.id, {
    goal,
    source: "chat",
    conversationId: "bot:" + task.botId,
    knowledgeContext: { siteOrigin: "https://example.test" },
  });
  const bot = {
    ...f.bot,
    contextMode: mode,
    contextBudget: 200000,
    model: "deepseek-flash",
    baseUrl: "https://api.deepseek.com/v1",
  };
  const messages = [
    {
      role: "user",
      content: "仅发布一次。最终稿必须经独立审核，不重发。" + current,
    },
    ...Array.from({ length: 100 }, (_, i) => ({
      role: "assistant",
      content: `已结束阶段 ${i}: ` + "旧的执行进展。".repeat(190),
    })),
    { role: "user", content: "用户补充/纠正：保留全部来源，使用已审核文件。" },
    {
      role: "assistant",
      content: "刚点击发布，先查回执。",
      tool_calls: [
        {
          id: "last-click",
          type: "function",
          function: {
            name: "browser_publish_reviewed",
            arguments: JSON.stringify({
              pageId: "current",
              slug: "current-article",
            }),
          },
        },
      ],
    },
    {
      role: "tool",
      _toolName: "browser_publish_reviewed",
      tool_call_id: "last-click",
      content: JSON.stringify({
        publication: { state: "pending", slug: "current-article" },
        note: "已提交；不可重复点击",
      }),
    },
  ];
  f.runtime.contexts.append(task.id, messages);
  const firstRef =
    "context:" +
    f.store
      .get("tasks", task.id)
      .protocol.find((m) => m.content?.startsWith("已结束阶段 0:"))._contextId;
  const prepare = (phase = "publish") =>
    f.runtime.contexts.prepare(
      f.store.get("tasks", task.id),
      bot,
      "系统权限保持不变",
      [],
      [],
      "当前审核哈希 a1；发布状态 pending，等待核验，禁止再提交。",
      { phase },
    );
  return { ...f, task, bot, prepare, firstRef };
}

test("automatic publication compacts settled history, keeps current instructions and the pending publish receipt, and archives exact originals", async (t) => {
  const f = setup(t);
  const wire = f.prepare();
  assert.ok(requestCharacters(wire, []) <= 90000);
  const text = JSON.stringify(wire);
  assert.match(text, /最终稿必须经独立审核/);
  assert.match(text, /保留全部来源/);
  assert.match(text, /发布状态 pending/);
  const last = wire.at(-1);
  assert.equal(last.role, "tool");
  assert.equal(last.tool_call_id, "last-click");
  assert.match(last.content, /不可重复点击/);
  assert.equal(wire.at(-2).tool_calls[0].id, "last-click");
  const saved = f.store.get("tasks", f.task.id);
  assert.equal(saved.contextState.budgetCharacters, 200000);
  assert.equal(saved.contextState.workingBudgetCharacters, 90000);
  assert.ok(saved.contextState.omittedMessages > 0);
  const archived = f.runtime.contexts.read({ ref: f.firstRef }, saved).content;
  assert.match(archived, /已结束阶段 0:/);
  await f.restart();
  assert.equal(
    f.runtime.contexts.read({ ref: f.firstRef }, saved).content,
    archived,
  );
});

test("explicit custom budgets and nonpublication phases do not use the smaller publishing window", (t) => {
  const custom = setup(t, { mode: "custom" });
  assert.ok(requestCharacters(custom.prepare(), []) > 90000);
  const research = setup(t);
  assert.ok(requestCharacters(research.prepare("assign"), []) > 90000);
  const unrelated = setup(t, { goal: "开发软件并检查数据库" });
  assert.ok(requestCharacters(unrelated.prepare("publish"), []) > 90000);
});

test("automatic economy target never truncates a large current user requirement or raises a new pause", (t) => {
  const requirement = "本次必须保留的完整限制。".repeat(9100);
  const f = setup(t, { current: requirement });
  const wire = f.prepare("verify");
  assert.ok(requestCharacters(wire, []) > 90000);
  assert.ok(requestCharacters(wire, []) <= 200000);
  assert.ok(
    wire.some((m) => m.role === "user" && m.content.includes(requirement)),
  );
  assert.equal(
    f.store.get("tasks", f.task.id).contextState.workingBudgetExceeded,
    true,
  );
  assert.equal(wire.at(-1).tool_call_id, "last-click");
});
