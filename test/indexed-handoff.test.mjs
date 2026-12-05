import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";

test("indexed handoff follows collected ancestry and explicit versions without decoding unrelated history", async (t) => {
  const f = controlFixture(t);
  const root = f.root(),
    other = f.root();
  const child = (id, parent, collected) =>
    f.store.put("tasks", {
      ...root,
      id,
      parentId: parent.id,
      rootId: root.id,
      status: "completed",
      agentResultCollected: collected,
      protocol: [],
    });
  const author = child("author", root, true),
    translator = child("translator", author, true),
    pending = child("uncollected", root, false),
    hidden = child("hidden-grandchild", pending, true);
  const artifact = (id, task, file, sha) =>
    f.store.put("artifacts", {
      id,
      taskId: task.id,
      botId: f.bot.id,
      workspace: f.runtime.workspace,
      path: file,
      sha256: sha.repeat(64),
      createdAt: "2026-01-01T00:00:00Z",
    });
  const old = artifact("original", other, "source.json", "a");
  const edited = artifact("author-edit", root, "source.json", "b");
  const delivered = artifact("explicit-update", other, "source.json", "c");
  artifact("unreceived-newest", other, "source.json", "d");
  const zh = artifact("zh", author, "zh.json", "e");
  const en = artifact("en", translator, "en.json", "f");
  const uncollected = artifact("not-received", pending, "ja.json", "1");
  artifact("hidden", hidden, "fr.json", "2");
  artifact("foreign", other, "unrelated.json", "3");
  f.store.put("mediaJobs", { id: "our-media", taskId: pending.id });
  f.store.put("mediaJobs", { id: "other-media", taskId: other.id });
  const initial = f.store.patch("tasks", root.id, {
    inputArtifacts: [old],
    handoffUpdates: [delivered],
  });
  // A large unrelated protocol must never be decoded by either path.
  f.store.patch("tasks", other.id, {
    protocol: [
      { role: "user", content: "unrelated long history ".repeat(100000) },
    ],
  });
  const all = f.store.all.bind(f.store);
  f.store.all = (kind) => {
    if (["tasks", "artifacts", "mediaJobs"].includes(kind))
      throw Error("Unbounded history scan: " + kind);
    return all(kind);
  };
  try {
    const handoff = f.runtime.handoffInputs(initial);
    assert.deepEqual(
      new Set(handoff.map((a) => a.id)),
      new Set([delivered.id, zh.id, en.id]),
    );
    assert.equal(
      handoff.find((a) => a.path === "source.json").receivedArtifactId,
      old.id,
    );
    const diagnostic = f.runtime.taskDeliveries(root.id);
    assert.ok(diagnostic.artifacts.some((a) => a.id === uncollected.id));
    assert.ok(diagnostic.artifacts.some((a) => a.id === old.id));
    assert.ok(diagnostic.artifacts.some((a) => a.id === edited.id));
    assert.ok(!diagnostic.artifacts.some((a) => a.id === "foreign"));
    assert.deepEqual(
      diagnostic.mediaJobs.map((a) => a.id),
      ["our-media"],
    );
    f.store.patch("tasks", author.id, { agentResultCollected: false });
    assert.deepEqual(
      f.runtime.handoffInputs(initial).map((a) => a.id),
      [delivered.id],
    );
  } finally {
    f.store.all = all;
  }
  await f.restart();
  assert.deepEqual(
    f.runtime.handoffInputs(f.store.get("tasks", root.id)).map((a) => a.id),
    [delivered.id],
  );
});

test("indexed task traversal terminates on malformed ancestry without selecting unrelated tasks", (t) => {
  const f = controlFixture(t),
    root = f.root(),
    other = f.root();
  f.store.patch("tasks", root.id, {
    parentId: root.id,
    status: "completed",
    agentResultCollected: true,
  });
  assert.deepEqual(f.store.taskTreeIds(root.id), [root.id]);
  assert.deepEqual(f.store.taskTreeIds(root.id, { collectedOnly: true }), [
    root.id,
  ]);
  assert.ok(!f.store.taskTreeIds(root.id).includes(other.id));
});
