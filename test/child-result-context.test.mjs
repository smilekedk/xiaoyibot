import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { controlFixture } from "./control-fixture.mjs";
import {
  executionReceipts,
  retainedHistoryResults,
} from "../server/context-receipts.mjs";
import { requestCharacters } from "../server/context.mjs";

function exchange(id, name, args, result) {
  return [
    {
      role: "assistant",
      _contextId: id * 2,
      reasoning_content: "earlier reasoning ".repeat(400),
      tool_calls: [
        {
          id: String(id),
          type: "function",
          function: {
            name,
            arguments: JSON.stringify(args),
          },
        },
      ],
    },
    {
      role: "tool",
      _contextId: id * 2 + 1,
      _toolName: name,
      tool_call_id: String(id),
      content: JSON.stringify(result),
    },
  ];
}

test("independent findings reach the coordinator intact, with bounded large reports and strict ownership", async (t) => {
  const f = controlFixture(t);
  f.runtime.saveBot({ id: f.bot.id, teamManagement: "enabled" });
  const root = f.root();
  const reviewer = await f.exec(root, "create_bot", {
    name: "Independent reviewer",
  });
  const draft = await f.exec(root, "file_write", {
    path: "draft.txt",
    content: "current draft",
    expectedHash: "",
  });
  assert.ok(draft.sha256, JSON.stringify(draft));
  const request = await f.exec(root, "request_content_review", {
    reviewerId: reviewer.botId,
    files: [{ path: draft.path, sha256: draft.sha256 }],
    criteria: "Check exact facts and quotations",
  });
  assert.ok(request.taskId, JSON.stringify(request));
  const child = f.store.get("tasks", request.taskId);
  const findings = [
    {
      id: "F1",
      category: "fact",
      level: "blocking",
      observed: "The body and source note name different texts.",
      evidence:
        "The submitted body quotes source A; the note attributes it to B.",
      requestedChange:
        "Correct only the source note to A, retaining the verified quotation.",
    },
  ];
  const review = await f.exec(child, "submit_content_review", {
    files: [{ path: draft.path, sha256: draft.sha256 }],
    summary: "Source attribution requires correction",
    findings,
  });
  assert.ok(review.id, JSON.stringify(review));
  f.store.patch("tasks", child.id, {
    status: "completed",
    result: "Review submitted",
  });
  const receipt = await f.exec(root, "wait_for_tasks", { taskIds: [child.id] });
  assert.deepEqual(receipt[0].contentReview.findings, findings);
  assert.equal(receipt[0].contentReview.findingsComplete, true);
  const protocol = [
    ...exchange(1, "wait_for_tasks", { taskIds: [child.id] }, receipt),
    ...exchange(2, "file_list", {}, { exists: true }),
  ];
  const projected = JSON.stringify(
    executionReceipts(protocol, 1, undefined, true),
  );
  assert.ok(projected.includes(findings[0].requestedChange));
  assert.ok(projected.includes("findingsComplete"));
  for (const field of ["taskId", "rootId", "botId"]) {
    f.store.patch("contentReviews", review.id, { [field]: "foreign" });
    assert.equal(
      f.runtime.agents.contentReviewReceipt(f.store.get("tasks", child.id)),
      undefined,
    );
    f.store.patch("contentReviews", review.id, { [field]: review[field] });
  }
  const large = [
    { ...findings[0], evidence: "Detailed source evidence ".repeat(350) },
  ];
  f.store.patch("contentReviews", review.id, { findings: large });
  const bounded = f.runtime.agents.contentReviewReceipt(
    f.store.get("tasks", child.id),
  );
  assert.equal(bounded.findingsComplete, false);
  assert.deepEqual(bounded.findings, [
    { id: "F1", category: "fact", level: "blocking" },
  ]);
  assert.ok(JSON.stringify(bounded).length < 2000);
  f.store.patch("contentReviews", review.id, { findings: null });
  assert.equal(
    f.runtime.agents.contentReviewReceipt(f.store.get("tasks", child.id))
      .findingsComplete,
    false,
  );
});

test("child result pages survive coordinator and editorial projections, deduplicate and invalidate old versions", () => {
  const full = "FIRST_FIX_62" + "context ".repeat(320) + "LAST_FIX_62";
  const result = (offset, size = 1800, version = "a".repeat(64)) => ({
    taskId: "review-task",
    status: "completed",
    resultSha256: version,
    content: full.slice(offset, offset + size),
    offset,
    totalCharacters: full.length,
    nextOffset: offset + size < full.length ? offset + size : null,
  });
  const first = exchange(
    1,
    "read_agent_result",
    { taskId: "review-task" },
    result(0),
  );
  delete first[1]._toolName; // Older protocols still carry the matching tool-call name.
  const last = exchange(
    2,
    "read_agent_result",
    { taskId: "review-task", offset: 1800 },
    result(1800),
  );
  const duplicate = exchange(
    3,
    "read_agent_result",
    { taskId: "review-task", offset: 1800 },
    result(1800),
  );
  const tail = exchange(4, "file_list", {}, { exists: true });
  const protocol = [...first, ...last, ...duplicate, ...tail];
  const original = JSON.stringify(protocol);
  const retained = retainedHistoryResults(protocol);
  assert.deepEqual([...retained], [first[1], duplicate[1]]);
  for (const editor of [false, true]) {
    const wire = JSON.stringify(
      executionReceipts(protocol, 1, undefined, !editor, editor),
    );
    assert.match(wire, /FIRST_FIX_62/);
    assert.match(wire, /LAST_FIX_62/);
    assert.ok(wire.length < original.length * 0.7);
  }
  const revised = exchange(
    5,
    "read_agent_result",
    {},
    result(0, 100, "b".repeat(64)),
  );
  assert.deepEqual(
    [...retainedHistoryResults([...protocol, ...revised])],
    [revised[1]],
  );
  assert.equal(JSON.stringify(protocol), original);
});

test("native child-result pagination is stable and survives budget compaction and restart without cross-root access", async (t) => {
  const f = controlFixture(t),
    root = f.root(),
    other = f.root();
  const worker = f.runtime.saveBot({ name: "Result worker" });
  const child = f.runtime.enqueue({
    botId: worker.id,
    parentId: root.id,
    source: "delegation",
    goal: "Return findings",
  });
  const full =
    "REVIEW_START_62" + "verified finding ".repeat(430) + "REVIEW_END_62";
  f.store.patch("tasks", child.id, { status: "completed", result: full });
  const expected = createHash("sha256").update(full).digest("hex");
  let offset = 0,
    id = 10;
  do {
    const args = { taskId: child.id, offset, limit: 4000 };
    const part = await f.exec(root, "read_agent_result", args);
    assert.equal(part.resultSha256, expected);
    assert.equal(part.content, full.slice(offset, offset + 4000));
    f.runtime.contexts.append(
      root.id,
      exchange(id++, "read_agent_result", args, part),
    );
    offset = part.nextOffset;
  } while (offset !== null);
  for (let i = 0; i < 14; i++)
    f.runtime.contexts.append(root.id, [
      {
        role: "assistant",
        content: "Unrelated earlier turn " + i + "x".repeat(6000),
      },
    ]);
  const prepare = () =>
    f.runtime.contexts.prepare(
      f.store.get("tasks", root.id),
      { ...f.bot, contextMode: "custom", contextBudget: 30000 },
      "Review the already returned findings",
      [],
    );
  const view = prepare();
  assert.ok(requestCharacters(view, []) <= 30000);
  assert.match(JSON.stringify(view), /REVIEW_START_62/);
  assert.match(JSON.stringify(view), /REVIEW_END_62/);
  assert.ok(f.store.get("tasks", root.id).contextState.compactions > 0);
  assert.match(
    (await f.exec(other, "read_agent_result", { taskId: child.id })).error,
    /只能读取/,
  );
  await f.restart();
  assert.match(JSON.stringify(prepare()), /REVIEW_END_62/);
  f.store.patch("tasks", child.id, { result: "new corrected result" });
  const changed = await f.exec(root, "read_agent_result", { taskId: child.id });
  assert.notEqual(changed.resultSha256, expected);
});

test("oversized child text is paginated at decoded offsets and keeps its exact immutable archive", async (t) => {
  const f = controlFixture(t),
    root = f.root();
  const worker = f.runtime.saveBot({ name: "Long result worker" });
  const child = f.runtime.enqueue({
    botId: worker.id,
    parentId: root.id,
    source: "delegation",
    goal: "Long result",
  });
  const full = '"\\\n'.repeat(4200) + "END_DECODED_62";
  f.store.patch("tasks", child.id, { status: "completed", result: full });
  const args = { taskId: child.id, offset: 0, limit: 10000 };
  const raw = await f.exec(root, "read_agent_result", args);
  f.runtime.contexts.append(
    root.id,
    exchange(100, "read_agent_result", args, raw),
  );
  const saved = f.store.get("tasks", root.id).protocol.at(-1);
  const visible = JSON.parse(saved.content);
  assert.equal(visible.viewTruncated, true);
  assert.equal(visible.content, full.slice(0, visible.nextOffset));
  assert.equal(visible.resultSha256, raw.resultSha256);
  assert.equal(visible.totalCharacters, full.length);
  const rest = await f.exec(root, "read_agent_result", {
    taskId: child.id,
    offset: visible.nextOffset,
  });
  assert.equal(visible.content + rest.content, full);
  assert.equal(
    f.store.contextEntry(saved._contextId).message.content,
    JSON.stringify(raw),
  );
});
