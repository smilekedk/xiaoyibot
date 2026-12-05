import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { controlFixture } from "./control-fixture.mjs";

const say = (content) => ({ role: "assistant", content });
const calls = (...items) => ({
  role: "assistant",
  content: null,
  tool_calls: items.map(([name, args], index) => ({
    id: `planned-${index}`,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  })),
});

test("a coworker's correction arriving during generation is read before executing stale actions", async (t) => {
  let f,
    root,
    work,
    turns = 0;
  f = controlFixture(t, {
    complete: async (_bot, messages) => {
      if (++turns === 1) {
        await f.exec(root, "send_task_message", {
          taskId: work.id,
          content:
            "审核发现原方案有误：请改写 corrected.txt，不要写 stale.txt。",
        });
        return calls([
          "file_write",
          { path: "stale.txt", content: "old plan", expectedHash: "" },
        ]);
      }
      assert.match(JSON.stringify(messages), /审核发现原方案有误/);
      assert.equal(
        existsSync(path.join(f.runtime.workspace, "stale.txt")),
        false,
      );
      if (turns === 2)
        return calls([
          "file_write",
          { path: "corrected.txt", content: "new plan", expectedHash: "" },
        ]);
      const final = JSON.parse(
        messages.filter((m) => m.role === "tool").at(-1).content,
      );
      assert.ok(final.id, JSON.stringify(final));
      return say("已根据新材料交付。");
    },
  });
  root = f.root();
  const worker = f.runtime.saveBot({ name: "写作" });
  work = f.runtime.enqueue({
    botId: worker.id,
    parentId: root.id,
    source: "delegation",
    goal: "按协作材料写文件",
  });
  await f.runtime.run(work.id, new AbortController().signal);
  assert.equal(
    f.store.get("tasks", work.id).status,
    "completed",
    f.store.get("tasks", work.id).error,
  );
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, "corrected.txt"), "utf8"),
    "new plan",
  );
  assert.equal(existsSync(path.join(f.runtime.workspace, "stale.txt")), false);
});

test("a message between batch actions preserves the committed prefix and skips remaining old actions", async (t) => {
  let f,
    root,
    work,
    turns = 0;
  f = controlFixture(t, {
    complete: async (_bot, messages) => {
      if (++turns === 1)
        return calls(
          [
            "file_write",
            { path: "committed.txt", content: "keep this", expectedHash: "" },
          ],
          [
            "file_write",
            {
              path: "obsolete.txt",
              content: "must not happen",
              expectedHash: "",
            },
          ],
        );
      assert.match(JSON.stringify(messages), /保留第一步/);
      assert.equal(
        existsSync(path.join(f.runtime.workspace, "obsolete.txt")),
        false,
      );
      return say("第一步保留，未执行第二步。");
    },
  });
  root = f.root();
  work = f.runtime.enqueue({
    botId: f.runtime.saveBot({ name: "worker" }).id,
    parentId: root.id,
    source: "delegation",
    goal: "Two steps",
  });
  const tool = f.runtime.tools.get("file_write"),
    original = tool.run;
  tool.run = async (args, ctx) => {
    const result = await original(args, ctx);
    if (args.path === "committed.txt")
      await f.exec(root, "send_task_message", {
        taskId: work.id,
        content: "保留第一步，第二步先不要做。",
      });
    return result;
  };
  await f.runtime.run(work.id, new AbortController().signal);
  assert.equal(
    f.store.get("tasks", work.id).status,
    "completed",
    f.store.get("tasks", work.id).error,
  );
  assert.equal(
    readFileSync(path.join(f.runtime.workspace, "committed.txt"), "utf8"),
    "keep this",
  );
  const journal = f.store.calls(work.id);
  assert.equal(journal.length, 2);
  assert.ok(JSON.parse(journal[0].result).sha256);
  assert.equal(JSON.parse(journal[1].result).interrupted_by_team, true);
});

test("a message during authorization preparation prevents committing a stale write", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const work = f.runtime.enqueue({
    botId: f.runtime.saveBot({ name: "worker" }).id,
    parentId: root.id,
    source: "delegation",
    goal: "Write a draft",
  });
  const tool = f.runtime.tools.get("file_write"),
    authorize = tool.authorize;
  tool.authorize = async (args, ctx) => {
    await authorize?.(args, ctx);
    await f.exec(root, "send_task_message", {
      taskId: work.id,
      content: "审核提供了新材料，请先查看。",
    });
  };
  const result = await f.exec(work, "file_write", {
    path: "stale.txt",
    content: "old draft",
    expectedHash: "",
  });
  assert.equal(result.interrupted_by_team, true);
  assert.equal(existsSync(path.join(f.runtime.workspace, "stale.txt")), false);
  assert.equal(f.store.get("tasks", work.id).attentionCall, undefined);
});

test("reused provider call IDs on successive interrupted turns keep independent not-executed receipts", async (t) => {
  let f,
    root,
    work,
    turns = 0;
  f = controlFixture(t, {
    complete: async (_bot, messages) => {
      if (++turns <= 2) {
        await f.exec(root, "send_task_message", {
          taskId: work.id,
          content: `新材料 ${turns}`,
        });
        return calls([
          "file_write",
          {
            path: `stale-${turns}.txt`,
            content: "old draft",
            expectedHash: "",
          },
        ]);
      }
      assert.match(JSON.stringify(messages), /新材料 2/);
      return say("已整合两次新材料。");
    },
  });
  root = f.root();
  work = f.runtime.enqueue({
    botId: f.runtime.saveBot({ name: "worker" }).id,
    parentId: root.id,
    source: "delegation",
    goal: "Handle updates",
  });
  await f.runtime.run(work.id, new AbortController().signal);
  assert.equal(
    f.store.get("tasks", work.id).status,
    "completed",
    f.store.get("tasks", work.id).error,
  );
  const journal = f.store.calls(work.id);
  assert.equal(journal.length, 2);
  assert.ok(journal.every((c) => JSON.parse(c.result).interrupted_by_team));
  assert.equal(new Set(journal.map((c) => c.id)).size, 2);
  assert.equal(
    existsSync(path.join(f.runtime.workspace, "stale-1.txt")),
    false,
  );
  assert.equal(
    existsSync(path.join(f.runtime.workspace, "stale-2.txt")),
    false,
  );
});

for (const temporary of [false, true])
  test(`completed ${temporary ? "temporary" : "fixed"} worker followup keeps original materials and uses the newly delivered revision`, async (t) => {
    const f = controlFixture(t),
      root = f.root();
    const fact = await f.exec(root, "file_write", {
      path: "facts.md",
      content: "date is Tuesday",
      expectedHash: "",
    });
    const draft = await f.exec(root, "file_write", {
      path: "draft.md",
      content: "old draft",
      expectedHash: "",
    });
    assert.ok(fact.id, JSON.stringify(fact));
    assert.ok(draft.id, JSON.stringify(draft));
    const initial = await f.runtime.handoffArtifacts(root, [fact.id, draft.id]);
    let old;
    if (temporary) {
      f.store.patch("tasks", root.id, { inputArtifacts: initial });
      const spawned = await f.exec(root, "spawn_agent", {
        name: "review",
        role: "review",
        task: "Review facts and draft",
      });
      old = f.store.get("tasks", spawned.taskId);
      // Later material held by the coordinator is not part of this review.
      const unrelated = await f.exec(root, "file_write", {
        path: "next-story.md",
        content: "another story",
        expectedHash: "",
      });
      f.store.patch("tasks", root.id, { handoffUpdates: [unrelated] });
    } else {
      old = f.runtime.enqueue({
        botId: f.runtime.saveBot({ name: "review" }).id,
        parentId: root.id,
        source: "delegation",
        goal: "Review facts and draft",
        inputArtifacts: initial,
      });
    }
    const note = await f.exec(old, "file_write", {
      path: "review-notes.md",
      content: "one correction",
      expectedHash: "",
    });
    f.store.patch("tasks", old.id, {
      status: "completed",
      result: "Fix the draft; retain the original fact standard.",
    });
    if (temporary)
      await f.runtime.agents.release(f.store.get("agents", old.botId));
    const corrected = await f.exec(root, "file_write", {
      path: draft.path,
      content: "corrected draft",
      expectedHash: draft.sha256,
    });
    const sent = await f.exec(root, "send_task_message", {
      taskId: old.id,
      content: "Only recheck the correction.",
      artifactIds: [corrected.id],
    });
    assert.ok(sent.followupCreated, JSON.stringify(sent));
    const next = f.store.get("tasks", sent.taskId),
      inputs = f.runtime.handoffInputs(next);
    assert.equal(inputs.find((a) => a.path === fact.path)?.sha256, fact.sha256);
    assert.equal(
      inputs.find((a) => a.path === draft.path)?.sha256,
      corrected.sha256,
    );
    assert.equal(inputs.find((a) => a.path === note.path)?.sha256, note.sha256);
    assert.equal(
      inputs.some((a) => a.path === "next-story.md"),
      false,
    );
    assert.equal(f.store.get("tasks", old.id).status, "completed");
    await f.restart();
    assert.equal(
      (await f.exec(next, "file_read", { path: fact.path })).content,
      "date is Tuesday",
    );
    assert.equal(
      (await f.exec(next, "file_read", { path: draft.path })).content,
      "corrected draft",
    );
  });
