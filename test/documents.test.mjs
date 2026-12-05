import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Store } from "../server/store.mjs";
import { DocumentReader } from "../server/documents.mjs";
import { Runtime } from "../server/runtime.mjs";
import { Vault } from "../server/vault.mjs";
import { docx, xlsx, pptx, pdf, zip } from "./document-fixtures.mjs";

function fixture(t) {
  mkdirSync("test-output", { recursive: true });
  const directory = mkdtempSync(path.resolve("test-output/documents-"));
  const store = new Store(directory);
  const reader = new DocumentReader(store);
  t.after(async () => {
    await reader.close();
    store.close();
  });
  return { directory, store, reader };
}

test("built-in parsers extract real PDF, Chinese DOCX, XLSX coordinates/formulas and ordered PPTX notes", async (t) => {
  const { reader } = fixture(t);
  const word = await reader.read("资料.docx", docx());
  assert.equal(word.status, "ready", JSON.stringify(word.warnings));
  assert.match(word.text, /中文文档内容：茶文化与乡村生活/);
  assert.match(word.text, /合计[\s\S]*1250/);
  const book = await reader.read("预算.xlsx", await xlsx());
  assert.equal(book.status, "ready", JSON.stringify(book.warnings));
  assert.equal(book.sheets, 2);
  assert.match(book.text, /C3="1250"/);
  assert.match(book.text, /2500 \[公式: C3\*2\]/);
  assert.match(book.text, /无缓存结果/);
  assert.match(book.text, /2026-10-29/);
  assert.match(book.text, /备注（隐藏）[\s\S]*保留隐藏工作表/);
  const slides = await reader.read("计划.pptx", pptx());
  assert.equal(slides.status, "ready", JSON.stringify(slides.warnings));
  assert.equal(slides.slides, 2);
  assert.match(slides.text, /第一张：[\s\S]*核对历史来源[\s\S]*第二张：/);
  const document = await reader.read("资料.pdf", pdf());
  assert.equal(document.status, "ready", JSON.stringify(document.warnings));
  assert.equal(document.pages, 2);
  assert.match(
    document.text,
    /第 1 页[\s\S]*first page[\s\S]*第 2 页[\s\S]*second page/,
  );
});

test("empty, encrypted, malformed and legacy documents report honest readable states, with bounded ZIP expansion", async (t) => {
  const { reader } = fixture(t);
  const empty = await reader.read("空白.pdf", pdf([""]));
  assert.equal(empty.status, "empty");
  assert.match(empty.warnings.join(" "), /未提取到可识别文字/);
  const mixed = await reader.read("混合.pdf", pdf(["Text page", ""]));
  assert.equal(mixed.status, "partial");
  const locked = await reader.read("加密.pdf", pdf(["encrypted"], true));
  assert.equal(locked.status, "error");
  assert.match(locked.warnings.join(" "), /PDF 已加密/);
  for (const [name, bytes] of [
    ["损坏.pdf", Buffer.from("%PDF-1.4 broken")],
    ["不匹配.docx", pptx()],
    ["加密.docx", Buffer.from([208, 207, 17, 224, 161, 177, 26, 225])],
  ]) {
    assert.equal((await reader.read(name, bytes)).status, "error");
  }
  assert.equal(
    (await reader.read("旧版.doc", Buffer.from("legacy"))).status,
    "unsupported",
  );
  assert.equal(await reader.read("note.txt", Buffer.from("text")), null);
  const unsafe = zip({
    "word/document.xml":
      '<!DOCTYPE foo [<!ENTITY x SYSTEM "file:///C:/private">]><foo>&x;</foo>',
  });
  assert.match(
    (await reader.read("实体.docx", unsafe)).warnings.join(" "),
    /XML 实体/,
  );
  const large = zip({ "word/document.xml": "x".repeat(20_000_001) });
  assert.ok(large.length < 10_000_000);
  assert.match(
    (await reader.read("压缩异常.docx", large)).warnings.join(" "),
    /展开后过大/,
  );
});

test("long documents are explicitly partial, file_read paginates without binary overwrite, cache survives restart and revalidates bytes", async (t) => {
  const { directory, store, reader } = fixture(t);
  const bytes = docx("正文内容".repeat(130_000));
  const long = await reader.read("长文.docx", bytes);
  assert.equal(long.status, "partial");
  assert.equal(long.characters, 500_000);
  const runtime = new Runtime(store, new Vault(directory), {
    autostart: false,
    workspace: path.join(directory, "workspace"),
  });
  t.after(() => runtime.close());
  const file = path.join(runtime.workspace, "资料.docx");
  writeFileSync(file, docx("原始内容"));
  const tool = runtime.tools.get("file_read");
  const first = await tool.run({ path: "资料.docx", limit: 3 });
  assert.equal(first.content, "原始内");
  assert.equal(first.nextOffset, 3);
  assert.equal(first.hasMore, true);
  assert.equal(first.sha256, undefined);
  const rest = await tool.run({ path: "资料.docx", offset: first.nextOffset });
  assert.match(rest.content, /^容/);
  assert.equal(rest.nextOffset, null);
  await assert.rejects(
    runtime.tools.get("file_write").run({
      path: "资料.docx",
      content: "overwritten",
      expectedHash: first.sourceSha256,
    }),
    /不能用纯文本覆盖/,
  );
  const restarted = new DocumentReader(store);
  try {
    restarted.worker = () => {
      throw new Error("cache should not reparse");
    };
    assert.match(
      (await restarted.read("资料.docx", docx("原始内容"))).text,
      /原始内容/,
    );
  } finally {
    await restarted.close();
  }
  writeFileSync(file, docx("更改后的正文"));
  const changed = await tool.run({ path: "资料.docx" });
  assert.match(changed.content, /更改后的正文/);
  assert.notEqual(changed.sourceSha256, first.sourceSha256);
  await assert.rejects(tool.run({ path: "../outside.docx" }), /超出授权/);
});

test("parser timeouts and cancellation release workers so subsequent work remains usable", async (t) => {
  const { store, reader } = fixture(t);
  const short = new DocumentReader(store, { timeoutMs: 1 });
  try {
    const failed = await short.read("耗时.pdf", pdf());
    assert.equal(failed.status, "error");
    assert.equal(failed.retryable, true);
  } finally {
    await short.close();
  }
  const controller = new AbortController();
  const cancelled = reader.read("取消.docx", docx("cancel"), controller.signal);
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(reader.active, 0);
  assert.equal(
    (await reader.read("继续.docx", docx("continue"))).status,
    "ready",
  );
});
