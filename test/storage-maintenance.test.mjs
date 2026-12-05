import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { promises as fs } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { controlFixture } from "./control-fixture.mjs";
import { artifactSnapshot } from "../server/artifacts.mjs";

const old = new Date(Date.now() - 120 * 86400000);
async function file(f, folder, name, text = "fixture", age = old) {
  const dir = path.join(f.store.directory, folder);
  await fs.mkdir(dir, { recursive: true });
  const target = path.join(dir, name);
  await fs.writeFile(target, text);
  await fs.utimes(target, age, age);
  return target;
}
const backup = (i) =>
  `2026-01-0${i}T00-00-00.000Z-${randomUUID()}-clear_tasks.sqlite`;

test("preview protects referenced snapshots even without source, keeps latest backups/current log, only deletes old orphan caches", async (t) => {
  const f = controlFixture(t),
    body = "only remaining historical artifact";
  const sha = createHash("sha256").update(body).digest("hex");
  const keep = await file(f, "artifact-cache", sha, body);
  f.store.put("artifacts", {
    id: "keep",
    sha256: sha,
    path: "deleted-source.txt",
  });
  const orphan = await file(f, "artifact-cache", "a".repeat(64));
  const recent = await file(
    f,
    "artifact-cache",
    "b".repeat(64),
    "recent",
    new Date(),
  );
  const unsafe = await file(
    f,
    "artifact-cache",
    "user-notes.txt",
    "keep user notes",
  );
  const current = await file(f, "logs", "runtime-issues.jsonl");
  const archive = await file(
    f,
    "logs",
    `runtime-issues-${Date.now() - 120 * 86400000}-${randomUUID()}.jsonl`,
  );
  for (let i = 1; i <= 5; i++)
    await file(
      f,
      "maintenance-backups",
      backup(i),
      "backup",
      new Date(+old + i * 86400000),
    );
  f.store.put("documentTexts", { id: "parsed", text: "derived" });
  f.store.db.exec(
    "UPDATE records SET body=json_set(body,'$.updatedAt','2026-01-01T00:00:00Z') WHERE kind='documentTexts'",
  );
  const plain = await f.runtime.storageMaintenance.preview();
  assert.equal(
    plain.groups.find((g) => g.category === "backups").eligibleCount,
    0,
  );
  const plan = await f.runtime.storageMaintenance.preview({ backups: true });
  assert.equal(
    plan.groups.find((g) => g.category === "backups").eligibleCount,
    2,
  );
  assert.equal(
    plan.groups.find((g) => g.category === "snapshots").eligibleCount,
    1,
  );
  assert.equal(
    plan.groups.find((g) => g.category === "documents").eligibleCount,
    1,
  );
  const result = await f.runtime.storageMaintenance.execute({
    token: plan.token,
  });
  assert.equal(result.deletedFiles, 4);
  assert.equal(result.deletedDocumentCaches, 1);
  for (const p of [keep, recent, unsafe, current])
    assert((await fs.stat(p)).isFile());
  for (const p of [orphan, archive])
    await assert.rejects(fs.stat(p), { code: "ENOENT" });
  assert.equal(
    (await fs.readdir(path.join(f.store.directory, "maintenance-backups")))
      .length,
    3,
  );
  assert.equal(
    await artifactSnapshot(f.store, f.store.get("artifacts", "keep"), () => {
      throw Error("must not read deleted source");
    }),
    keep,
  );
  await assert.rejects(
    f.runtime.storageMaintenance.execute({ token: plan.token }),
    /过期/,
  );
});

test("cleanup rejects stale preview, newly referenced snapshots and active processing without deleting anything", async (t) => {
  const f = controlFixture(t),
    cache = await file(f, "artifact-cache", "c".repeat(64));
  let plan = await f.runtime.storageMaintenance.preview();
  await fs.appendFile(cache, "changed");
  await assert.rejects(
    f.runtime.storageMaintenance.execute({ token: plan.token }),
    /变化/,
  );
  await fs.utimes(cache, old, old);
  plan = await f.runtime.storageMaintenance.preview();
  f.store.put("artifacts", { id: "new-reference", sha256: "c".repeat(64) });
  await assert.rejects(
    f.runtime.storageMaintenance.execute({ token: plan.token }),
    /引用/,
  );
  f.store.delete("artifacts", "new-reference");
  f.runtime.uploads.busy.add("uploading");
  await assert.rejects(
    f.runtime.storageMaintenance.execute({ token: plan.token }),
    /空闲/,
  );
  f.runtime.uploads.busy.clear();
  f.runtime.active.set("work", {});
  await assert.rejects(
    f.runtime.storageMaintenance.execute({ token: plan.token }),
    /空闲/,
  );
  f.runtime.active.clear();
  assert((await fs.stat(cache)).isFile());
  assert(!f.runtime.maintenanceBusy);
});

test("cache folder retargeting cannot remove files outside the preview directory", async (t) => {
  const f = controlFixture(t),
    hash = "d".repeat(64);
  await file(f, "artifact-cache", hash);
  const plan = await f.runtime.storageMaintenance.preview();
  const folder = path.join(f.store.directory, "artifact-cache"),
    moved = path.join(f.store.directory, "original-cache"),
    outside = path.join(f.directory, "other-folder");
  await fs.rename(folder, moved);
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, hash), "must survive");
  await fs.symlink(
    outside,
    folder,
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(
    f.runtime.storageMaintenance.execute({ token: plan.token }),
    /链接|变化/,
  );
  assert.equal(
    await fs.readFile(path.join(outside, hash), "utf8"),
    "must survive",
  );
});

test("document cache touched since preview is retained, historical input artifacts remain referenced", async (t) => {
  const f = controlFixture(t),
    task = f.root(),
    sha = "e".repeat(64);
  await file(f, "artifact-cache", sha);
  f.store.patch("tasks", task.id, {
    status: "paused",
    inputArtifacts: [{ id: "removed-record", sha256: sha }],
  });
  f.store.put("documentTexts", {
    id: "used",
    text: "derived",
    lastUsedAt: old.toISOString(),
  });
  const plan = await f.runtime.storageMaintenance.preview();
  assert.equal(
    plan.groups.find((g) => g.category === "snapshots").eligibleCount,
    0,
  );
  f.store.patch("documentTexts", "used", {
    lastUsedAt: new Date().toISOString(),
  });
  await assert.rejects(
    f.runtime.storageMaintenance.execute({ token: plan.token }),
    /最近被使用/,
  );
  assert(f.store.get("documentTexts", "used"));
});

test("issue log rotation preserves current output and durable issues", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  await file(f, "logs", "runtime-issues.jsonl", "x".repeat(5_000_010));
  f.runtime.issues.report(task, {
    title: "rotation fixture",
    observed: "measured fixture",
    category: "software",
  });
  const names = await fs.readdir(path.join(f.store.directory, "logs"));
  assert.equal(names.filter((n) => /^runtime-issues-\d/.test(n)).length, 1);
  assert.match(
    await fs.readFile(
      path.join(f.store.directory, "logs", "runtime-issues.jsonl"),
      "utf8",
    ),
    /rotation fixture/,
  );
  assert.equal(f.store.all("runtimeIssues").length, 1);
});

test("a database cleanup failure reports partial results and keeps derived cache instead of hiding completed file deletions", async (t) => {
  const f = controlFixture(t);
  await file(f, "artifact-cache", "1".repeat(64));
  f.store.put("documentTexts", {
    id: "retain-on-failure",
    text: "derived",
    lastUsedAt: old.toISOString(),
  });
  const plan = await f.runtime.storageMaintenance.preview(),
    transaction = f.store.transaction;
  f.store.transaction = () => {
    throw Error("fixture database busy");
  };
  let result;
  try {
    result = await f.runtime.storageMaintenance.execute({ token: plan.token });
  } finally {
    f.store.transaction = transaction;
  }
  assert.equal(result.deletedFiles, 1);
  assert.equal(result.deletedDocumentCaches, 0);
  assert.equal(result.databaseReusableBytes, 0);
  assert.equal(result.failures[0].category, "documents");
  assert(f.store.get("documentTexts", "retain-on-failure"));
});

test("cleanup rechecks latest backup retention when other backups disappeared after preview", async (t) => {
  const f = controlFixture(t),
    files = [];
  for (let i = 1; i <= 5; i++)
    files.push(
      await file(
        f,
        "maintenance-backups",
        backup(i),
        "backup",
        new Date(+old + i * 86400000),
      ),
    );
  const plan = await f.runtime.storageMaintenance.preview({ backups: true });
  await fs.unlink(files[4]);
  await fs.unlink(files[3]);
  await assert.rejects(
    f.runtime.storageMaintenance.execute({ token: plan.token }),
    /最新 3 份/,
  );
  for (const name of files.slice(0, 3)) assert((await fs.stat(name)).isFile());
});
