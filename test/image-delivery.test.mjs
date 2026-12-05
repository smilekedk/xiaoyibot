import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createCanvas } from "@napi-rs/canvas";
import { controlFixture } from "./control-fixture.mjs";
import { imageMime, imageMetadata } from "../server/image-format.mjs";
import { generatedImageOrigin } from "../server/editorial-images.mjs";
const hash = (b) => createHash("sha256").update(b).digest("hex");

async function fixture(t) {
  const f = controlFixture(t),
    task = f.root();
  const canvas = createCanvas(160, 90),
    context = canvas.getContext("2d");
  context.fillStyle = "#db9140";
  context.fillRect(0, 0, 160, 90);
  const bytes = await canvas.encode("jpeg", 100),
    source = "generated-original.jpg";
  fs.writeFileSync(path.join(f.runtime.workspace, source), bytes);
  const artifact = f.store.put("artifacts", {
    id: "generated-image",
    path: source,
    workspace: f.runtime.workspace,
    taskId: task.id,
    botId: task.botId,
    sha256: hash(bytes),
    mediaKind: "image",
    mediaJobId: "generated-job",
    image: await imageMetadata(bytes),
  });
  f.store.put("mediaJobs", {
    id: "generated-job",
    taskId: task.id,
    botId: task.botId,
    kind: "image",
    status: "completed",
    artifactIds: [artifact.id],
  });
  return Object.assign(f, { task, source, bytes, artifact });
}

test("file_copy performs real local conversion once and hands off a verifiable new version with its generated origin", async (t) => {
  const f = await fixture(t),
    args = {
      source: f.source,
      destination: "cover.png",
      expectedHash: f.artifact.sha256,
      imageFormat: "png",
    };
  const result = await f.exec(f.task, "file_copy", args, "convert-cover");
  assert.ok(result.artifactId, JSON.stringify(result));
  const bytes = fs.readFileSync(path.join(f.runtime.workspace, "cover.png"));
  assert.equal(imageMime(bytes), "image/png");
  assert.equal(hash(bytes), result.sha256);
  assert.notEqual(result.sha256, f.artifact.sha256);
  assert.deepEqual([result.image.width, result.image.height], [160, 90]);
  assert.ok(
    fs.readFileSync(path.join(f.runtime.workspace, f.source)).equals(f.bytes),
  );
  const converted = f.store.get("artifacts", result.artifactId);
  assert.equal(
    generatedImageOrigin(f.runtime, f.task, converted).id,
    f.artifact.id,
  );
  assert.equal(converted.imageTransform.sourceSha256, f.artifact.sha256);
  await f.restart();
  const again = await f.exec(
    f.store.get("tasks", f.task.id),
    "file_copy",
    args,
    "convert-cover",
  );
  assert.equal(again.artifactId, result.artifactId);
  assert.equal(f.store.all("artifacts").length, 2);
  assert.equal(f.store.all("mediaJobs").length, 1);
  assert.equal(f.store.all("approvals").length, 0);
  const copied = await f.exec(f.task, "file_copy", {
    source: "cover.png",
    destination: "second.png",
    expectedHash: result.sha256,
  });
  assert.equal(copied.sha256, result.sha256);
  assert.equal(
    generatedImageOrigin(
      f.runtime,
      f.task,
      f.store.get("artifacts", copied.artifactId),
    ).id,
    f.artifact.id,
  );
  f.store.patch("artifacts", result.artifactId, {
    imageTransform: {
      ...converted.imageTransform,
      sourceSha256: "f".repeat(64),
    },
  });
  assert.equal(
    generatedImageOrigin(
      f.runtime,
      f.task,
      f.store.get("artifacts", copied.artifactId),
    ),
    undefined,
  );
});

test("renaming is not conversion, and stale sources, existing targets and other roots cannot acquire a generated-image pass", async (t) => {
  const f = await fixture(t),
    args = {
      source: f.source,
      destination: "cover.png",
      expectedHash: f.artifact.sha256,
    };
  assert.match(
    (await f.exec(f.task, "file_copy", args)).error,
    /实际格式不一致/,
  );
  assert.equal(
    fs.existsSync(path.join(f.runtime.workspace, "cover.png")),
    false,
  );
  assert.match(
    (await f.exec(f.task, "file_copy", { ...args, imageFormat: "webp" })).error,
    /扩展名/,
  );
  fs.writeFileSync(
    path.join(f.runtime.workspace, "cover.png"),
    "Keep this existing file",
  );
  assert.match(
    (await f.exec(f.task, "file_copy", { ...args, imageFormat: "png" })).error,
    /目标必须不存在/,
  );
  assert.equal(
    fs.readFileSync(path.join(f.runtime.workspace, "cover.png"), "utf8"),
    "Keep this existing file",
  );
  fs.appendFileSync(path.join(f.runtime.workspace, f.source), "changed");
  assert.match(
    (
      await f.exec(f.task, "file_copy", {
        ...args,
        destination: "new.png",
        imageFormat: "png",
      })
    ).error,
    /已变化/,
  );
  assert.equal(fs.existsSync(path.join(f.runtime.workspace, "new.png")), false);
  const other = f.root();
  assert.equal(generatedImageOrigin(f.runtime, other, f.artifact), undefined);
});

test("article delivery rejects a legacy JPEG renamed to PNG and accepts a verified conversion with the original lineage", async (t) => {
  const f = await fixture(t);
  const outputs = [
    { path: "article.json", language: "en" },
    { path: "cover.png" },
  ];
  const task = f.store.patch("tasks", f.task.id, {
    deliveryContract: { outputs, languages: ["en"], imageRequired: true },
    workContract: {
      kind: "writing",
      media: "self",
      outputs,
      languages: ["en"],
    },
  });
  fs.writeFileSync(path.join(f.runtime.workspace, "cover.png"), f.bytes);
  f.store.put("artifacts", {
    ...f.artifact,
    id: "legacy-renamed-image",
    mediaJobId: undefined,
    path: "cover.png",
    sourceArtifactId: f.artifact.id,
  });
  const written = await f.exec(task, "file_write", {
    path: "article.json",
    expectedHash: "",
    content: JSON.stringify({
      en: {
        title: "A researched account",
        body: "A concrete account based on the material and its original evidence.",
      },
    }),
  });
  assert.ok(written.id, JSON.stringify(written));
  const before = await f.runtime.deliveries.prepare(
    f.store.get("tasks", task.id),
    { content: "Use the actual saved text and image files." },
  );
  assert.ok(
    before.gaps.some((g) => g.includes("实际格式")),
    JSON.stringify(before.gaps),
  );
  const fixedOutputs = [outputs[0], { path: "converted.png" }];
  f.store.patch("tasks", task.id, {
    deliveryContract: { ...task.deliveryContract, outputs: fixedOutputs },
    workContract: { ...task.workContract, outputs: fixedOutputs },
  });
  const converted = await f.exec(task, "file_copy", {
    source: f.source,
    destination: "converted.png",
    expectedHash: f.artifact.sha256,
    imageFormat: "png",
  });
  assert.ok(converted.artifactId, JSON.stringify(converted));
  const after = await f.runtime.deliveries.prepare(
    f.store.get("tasks", task.id),
    { content: "Use the verified converted image and saved final text." },
  );
  assert.deepEqual(after.gaps, []);
});

test("conversion keeps the ordinary authorization gate and cannot write in read-only mode", async (t) => {
  const f = await fixture(t),
    args = {
      source: f.source,
      destination: "never.png",
      expectedHash: f.artifact.sha256,
      imageFormat: "png",
    };
  f.runtime.saveBot({ id: f.bot.id, accessMode: "read_only" });
  assert.ok((await f.exec(f.task, "file_copy", args)).error);
  assert.equal(
    fs.existsSync(path.join(f.runtime.workspace, "never.png")),
    false,
  );
  f.runtime.saveBot({ id: f.bot.id, accessMode: "workspace" });
  f.store.patch("settings", "global", { operationPolicy: "ask_all" });
  await assert.rejects(
    f.exec(f.task, "file_copy", args),
    (e) => e.status === "waiting_approval",
  );
  assert.equal(
    fs.existsSync(path.join(f.runtime.workspace, "never.png")),
    false,
  );
});
