import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";
import {
  claimCompletionCue,
  completionCueSequence,
} from "../server/completion-cues.mjs";

test("completion sound follows committed root completion, never progress, child handoff or rollback", (t) => {
  const f = controlFixture(t),
    root = f.root(),
    child = f.root();
  f.store.patch("tasks", child.id, { parentId: root.id, status: "completed" });
  f.store.patch("tasks", root.id, { status: "waiting_children" });
  assert.equal(completionCueSequence(f.store), 0);
  assert.throws(() =>
    f.store.transaction(() => {
      f.store.patch("tasks", root.id, { status: "completed" });
      throw Error("rollback");
    }),
  );
  assert.equal(claimCompletionCue(f.store).play, false);
  f.store.patch("tasks", root.id, { status: "completed" });
  assert.equal(claimCompletionCue(f.store).play, true);
  assert.equal(
    claimCompletionCue(f.store).play,
    false,
    "second window/reload cannot replay",
  );
  f.store.patch("tasks", root.id, { result: "updated receipt" });
  assert.equal(claimCompletionCue(f.store).play, false);
});

test("mute, stale completions, deleted tasks and failed tasks do not play; simultaneous roots coalesce", (t) => {
  const f = controlFixture(t),
    finish = () => {
      const task = f.root();
      f.store.patch("tasks", task.id, { status: "completed" });
      return task;
    };
  finish();
  finish();
  assert.deepEqual(claimCompletionCue(f.store), {
    play: true,
    count: 2,
    volume: 0.35,
  });
  f.store.patch("settings", "global", { completionSound: false });
  finish();
  assert.equal(claimCompletionCue(f.store).play, false);
  f.store.patch("settings", "global", { completionSound: true });
  assert.equal(claimCompletionCue(f.store).play, false);
  const stale = f.root();
  f.store.patch("tasks", stale.id, {
    status: "completed",
    completedAt: "2020-01-01T00:00:00.000Z",
  });
  assert.equal(claimCompletionCue(f.store).play, false);
  const failed = f.root();
  f.store.patch("tasks", failed.id, { status: "failed" });
  assert.equal(claimCompletionCue(f.store).play, false);
  const gone = finish();
  f.store.db
    .prepare("DELETE FROM records WHERE kind='tasks' AND id=?")
    .run(gone.id);
  assert.equal(claimCompletionCue(f.store).play, false);
});

test("muted background completions and unclaimed pre-mute cues cannot ring after re-enabling sound", (t) => {
  const f = controlFixture(t);
  const first = f.root();
  f.store.patch("tasks", first.id, { status: "completed" });
  // No frontend is open to claim either cue while muted.
  f.store.patch("settings", "global", { completionSound: false });
  const muted = f.root();
  f.store.patch("tasks", muted.id, { status: "completed" });
  f.store.patch("settings", "global", { completionSound: true });
  assert.equal(claimCompletionCue(f.store).play, false);
  const fresh = f.root();
  f.store.patch("tasks", fresh.id, { status: "completed" });
  assert.equal(claimCompletionCue(f.store).count, 1);
});
