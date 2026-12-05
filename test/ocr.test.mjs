import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { Vault } from "../server/vault.mjs";
import { Runtime } from "../server/runtime.mjs";
import { textImage, scannedPdf } from "./ocr-fixtures.mjs";

test("bundled OCR reads Chinese/English images and a real raster-only PDF, caches output and respects secure-input protection", async (t) => {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/ocr-"));
  const store = new Store(directory);
  const runtime = new Runtime(store, new Vault(directory), {
    autostart: false,
    workspace: path.join(directory, "workspace"),
  });
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  const image = textImage().toBuffer("image/png");
  const file = path.join(runtime.workspace, "订单.png");
  writeFileSync(file, image);
  const result = await runtime.tools.get("file_read").run({ path: "订单.png" });
  assert.equal(result.extraction.ocr, true);
  assert.equal(result.extraction.status, "ready");
  for (const word of ["订单", "12345", "Local OCR", "1250"])
    assert.ok(result.content.includes(word), result.content);
  const progress = [];
  const document = await runtime.documents.read(
    "扫描件.pdf",
    scannedPdf(),
    undefined,
    { onProgress: (value) => progress.push(value) },
  );
  assert.equal(document.status, "ready", document.warnings.join(" "));
  assert.equal(document.ocrPages, 1);
  assert.match(document.text, /Local OCR/);
  assert.match(document.text, /12345/);
  assert.equal(progress[0].stage, "ocr");
  const cache = await runtime.documents.read("同一图片.png", image);
  assert.ok(cache.text.includes("12345"));
  store.put("approvals", {
    id: "ocr-guard",
    type: "credential",
    status: "pending",
  });
  const blocked = await runtime.tools
    .get("file_read")
    .run({ path: "订单.png" });
  assert.equal(blocked.extraction.status, "blocked");
  assert.equal(blocked.content, "");
  const protectedPdf = await runtime.documents.read(
    "扫描件.pdf",
    scannedPdf(),
    undefined,
    { ocr: false },
  );
  assert.ok(!protectedPdf.text.includes("12345"));
  assert.match(protectedPdf.warnings.join(" "), /安全输入保护/);
});
