import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { controlFixture } from "./control-fixture.mjs";
import { hash } from "../server/runtime.mjs";

test("native image dimensions use verified workspace bytes without OCR or terminal", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  f.runtime.documents.read = () => {
    throw Error("OCR must not run");
  };
  for (const format of ["png", "jpeg", "webp"]) {
    const mime = "image/" + format;
    const buffer = createCanvas(160, 90).toBuffer(mime);
    const filename = "cover." + format;
    writeFileSync(path.join(f.runtime.workspace, filename), buffer);
    const result = await f.exec(task, "file_read", {
      path: filename,
      imageInfo: true,
    });
    assert.deepEqual(result.image, {
      mime,
      width: 160,
      height: 90,
      aspectRatio: 1.777778,
    });
    assert.equal(result.sha256, hash(buffer));
    assert.equal(result.size, buffer.length);
    assert.equal(result.readOnly, true);
  }
  writeFileSync(path.join(f.runtime.workspace, "invalid.png"), "not an image");
  const invalid = await f.exec(task, "file_read", {
    path: "invalid.png",
    imageInfo: true,
  });
  assert.ok(invalid.error);
  const mixed = await f.exec(task, "file_read", {
    path: "cover.png",
    imageInfo: true,
    offset: 0,
  });
  assert.ok(mixed.error);
  const outside = await f.exec(task, "file_read", {
    path: "../outside.png",
    imageInfo: true,
  });
  assert.ok(outside.error || outside.requiresApproval);
  assert.equal(
    f.store.calls(task.id).some((c) => c.name === "terminal_run"),
    false,
  );
});
