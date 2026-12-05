// Offline replay of the already archived r28 evidence. No model/API/browser,
// no production database, and no modification of the original evidence.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { PublicationPlan } from "../server/publication-plan.mjs";
import { executionReceipts } from "../server/context-receipts.mjs";

const directory = path.resolve("test-output/088-r28-diagnostic-20261114");
const read = (name) =>
  JSON.parse(fs.readFileSync(path.join(directory, name), "utf8"));
const evidence = read("evidence.json"),
  profiles = read("role-profiles.json");
const root = evidence.tasks.find((t) => t.id === evidence.rootId);
const author = evidence.tasks.find(
  (t) => t.id === "task_de60321b-f64b-4ea4-b2a3-f84ef501d2dc",
);
const source = evidence.artifacts.find(
  (a) =>
    a.taskId === author.id &&
    a.sha256 ===
      "1aece4fc5ce8609a1965d5a0a16cde6df094561fbcb4c3e46fc0153f0e693285",
);
assert.ok(source);
const memoryStore = {
  db: { prepare: () => ({ all: () => [] }) },
  get: (_kind, id) => evidence.tasks.find((t) => t.id === id),
  taskSummary: (id) => evidence.tasks.find((t) => t.id === id),
  all: () => [],
};
const runtime = {
  store: memoryStore,
  getBot: (id) => profiles.find((b) => b.id === id),
  groups: { peers: () => profiles.filter((b) => b.id !== root.botId) },
  handoffInputs: () => [source],
  editorial: { authorTask: (_root, t) => t.id === author.id },
};
const plan = new PublicationPlan(runtime);
plan.get = () => root.publicationPlan;
plan.children = () => [
  { ...author, status: "completed", agentResultCollected: true },
];
const selected = plan.translation(root);
assert.equal(
  selected?.name,
  "spawn_agent",
  "untyped saved personas cannot become automatic translators",
);
assert.equal(selected.args.deliveryContract.work.kind, "translation");
assert.deepEqual(selected.args.artifactIds, [source.id]);

const projection = (task, phase) =>
  executionReceipts(
    task.protocol || [],
    1,
    task.workspace,
    false,
    true,
    task.id,
    phase,
  );
const before = JSON.stringify(projection(author, "research_draft"));
const after = JSON.stringify(projection(author, "deliver"));
assert.ok(after.length <= before.length);
// Original protocol is evidence, never replaced by a compact projection.
const evidenceAfter = read("evidence.json");
assert.deepEqual(
  evidenceAfter.tasks.find((t) => t.id === author.id).protocol,
  author.protocol,
);
const out = path.resolve("test-output/089-offline-replay.json");
fs.writeFileSync(
  out,
  JSON.stringify(
    {
      at: new Date().toISOString(),
      mode: "offline archived evidence replay; no paid run",
      selected: {
        tool: selected.name,
        work: selected.args.deliveryContract.work,
        artifactId: source.id,
      },
      context: {
        unit: "serialized characters, NOT Tokens",
        priorProjection: before.length,
        deliveryProjection: after.length,
        savedCharacters: before.length - after.length,
      },
      originalEvidenceUnchanged: true,
      apiCalls: 0,
    },
    null,
    2,
  ),
);
console.log(fs.readFileSync(out, "utf8"));
