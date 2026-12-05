import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { controlFixture } from "./control-fixture.mjs";

test("an authorized removal retains the exact bytes, even while an editor still owns the file", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  f.store.patch("settings", "global", { operationPolicy: "workspace_auto" });
  const name = "saved.txt",
    target = path.join(f.runtime.workspace, name),
    content = "original",
    updated = "updated through open handle";
  fs.writeFileSync(target, content);
  const fd = fs.openSync(target, "r+");
  try {
    const result = await f.exec(task, "file_delete", {
      path: name,
      expectedHash: createHash("sha256").update(content).digest("hex"),
    });
    assert.equal(result.deleted, true);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readFileSync(result.recoveryPath, "utf8"), content);
    fs.writeSync(fd, updated, 0, "utf8");
    assert.equal(fs.readFileSync(result.recoveryPath, "utf8"), updated);
  } finally {
    fs.closeSync(fd);
  }
});

test("file_delete preserves an edit by another process after reading the authorized version", async (t) => {
  const f = controlFixture(t),
    task = f.root();
  f.store.patch("settings", "global", { operationPolicy: "workspace_auto" });
  const name = "draft.txt",
    target = path.join(f.runtime.workspace, name);
  const old = "approved bytes",
    changed = "an editor has saved a new revision";
  fs.writeFileSync(target, old);
  const expectedHash = createHash("sha256").update(old).digest("hex");
  const tool = f.runtime.tools.get("file_delete"),
    run = tool.run,
    read = fs.promises.readFile;
  let inside = false,
    changedOnDisk = false;
  tool.run = async (...args) => {
    inside = true;
    try {
      return await run(...args);
    } finally {
      inside = false;
    }
  };
  fs.promises.readFile = async (file, ...args) => {
    const bytes = await read(file, ...args);
    if (inside && !changedOnDisk && file === target) {
      const child = spawnSync(
        process.execPath,
        [
          "-e",
          "require('node:fs').writeFileSync(process.argv[1],process.argv[2])",
          target,
          changed,
        ],
        { windowsHide: true },
      );
      assert.equal(child.status, 0);
      changedOnDisk = fs.readFileSync(target, "utf8") === changed;
    }
    return bytes;
  };
  try {
    const result = await f.exec(task, "file_delete", {
      path: name,
      expectedHash,
    });
    assert.equal(changedOnDisk, true);
    assert.notEqual(result.deleted, true);
    assert.equal(fs.readFileSync(target, "utf8"), changed);
  } finally {
    fs.promises.readFile = read;
    tool.run = run;
  }
});
