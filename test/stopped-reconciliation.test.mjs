import test from "node:test";
import assert from "node:assert/strict";
import { controlFixture } from "./control-fixture.mjs";

for (const stop of ["pause", "cancel"]) {
  for (const retry of [true, false]) {
    test(`${stop}: explicit reconciliation releases ownership without starting stopped work (${retry})`, async (t) => {
      const f = controlFixture(t);
      const owner = f.root(),
        next = f.root();
      const resource = "site:https://one.example";
      const callId = `${owner.id}:uncertain`;
      f.runtime.botWork.acquire(owner, f.bot, [resource]);
      f.store.saveCall({
        id: callId,
        taskId: owner.id,
        status: "started",
        effect: true,
        name: "http_request",
        args: { url: "https://one.example/save", method: "POST" },
      });
      f.store.patch("tasks", owner.id, {
        status: "needs_attention",
        attentionCall: callId,
      });
      f.runtime.control(owner.id, stop);
      await f.restart();
      const claim = f.runtime.botWork.acquire(next, f.bot, [resource]);
      assert.equal(
        claim.rootId,
        owner.id,
        "pausing/cancelling must not discard an unknown effect",
      );
      assert.equal(f.runtime.botWork.unresolved(claim).id, owner.id);
      if (stop === "pause") {
        assert.throws(() => f.runtime.control(owner.id, "resume"), /先核对/);
        assert.equal(f.store.get("tasks", owner.id).status, "paused");
      }
      f.runtime.resolveUncertain(owner.id, retry, "已核对实际页面");
      assert.equal(
        f.store.get("tasks", owner.id).status,
        stop === "pause" ? "paused" : "cancelled",
      );
      assert.equal(f.store.get("tasks", owner.id).attentionCall, null);
      assert.equal(
        f.store.call(callId).status,
        retry && stop === "pause" ? "pending" : "done",
      );
      assert.equal(f.runtime.botWork.acquire(next, f.bot, [resource]), null);
      assert.equal(f.runtime.active.size, 0);
      assert.throws(
        () => f.runtime.resolveUncertain(owner.id, retry),
        /待核对/,
      );
    });
  }
}

test("reconciliation rejects foreign, settled and non-effect calls, leaving ownership intact", (t) => {
  const f = controlFixture(t),
    owner = f.root(),
    other = f.root();
  for (const variant of [
    { taskId: other.id, status: "started", effect: true },
    { taskId: owner.id, status: "done", effect: true },
    { taskId: owner.id, status: "started", effect: false },
  ]) {
    f.store.saveCall({ id: "not-current", name: "http_request", ...variant });
    f.store.patch("tasks", owner.id, {
      status: "paused",
      attentionCall: "not-current",
    });
    assert.throws(
      () => f.runtime.resolveUncertain(owner.id, false, "bad"),
      /待核对/,
    );
    assert.equal(f.store.get("tasks", owner.id).attentionCall, "not-current");
    assert.equal(f.store.call("not-current").status, variant.status);
  }
});
