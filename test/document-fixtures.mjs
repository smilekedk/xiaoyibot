import { crc32, deflateRawSync } from "node:zlib";

// Small real file containers, generated locally; no Office/Python/CLI required.
export function zip(entries) {
  const files = [];
  const directory = [];
  let offset = 0;
  for (const [name, value] of Object.entries(entries)) {
    const filename = Buffer.from(name);
    const bytes = Buffer.from(value);
    const compressed = deflateRawSync(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(filename.length, 26);
    files.push(local, filename, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 28);
    central.writeUInt32LE(offset, 42);
    directory.push(central, filename);
    offset += local.length + filename.length + compressed.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, central, end]);
}

const escape = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export function docx(body = "中文文档内容：茶文化与乡村生活。") {
  const p = (text) => `<w:p><w:r><w:t>${escape(text)}</w:t></w:r></w:p>`;
  return zip({
    "[Content_Types].xml":
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    "_rels/.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${p(body)}<w:tbl><w:tr><w:tc>${p("合计")}</w:tc><w:tc>${p("1250")}</w:tc></w:tr></w:tbl></w:body></w:document>`,
  });
}

export async function xlsx() {
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("预算");
  sheet.getCell("A1").value = "项目";
  sheet.getCell("C1").value = "金额";
  sheet.getCell("A3").value = "摄影";
  sheet.getCell("C3").value = 1250;
  sheet.getCell("C4").value = { formula: "C3*2", result: 2500 };
  sheet.getCell("D3").value = new Date("2026-10-29T00:00:00Z");
  sheet.getCell("D3").numFmt = "yyyy-mm-dd";
  sheet.getCell("C5").value = { formula: "C3+1" };
  const hidden = workbook.addWorksheet("备注", { state: "hidden" });
  hidden.getCell("B2").value = "保留隐藏工作表";
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export function pptx() {
  const slide = (s) =>
    `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${s}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  return zip({
    "ppt/presentation.xml":
      '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>',
    "ppt/_rels/presentation.xml.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="slides/slide20.xml"/><Relationship Id="rId2" Target="slides/slide3.xml"/></Relationships>',
    "ppt/slides/slide20.xml": slide("第一张：网站选题计划"),
    "ppt/slides/slide3.xml": slide("第二张：发布安排"),
    "ppt/slides/_rels/slide20.xml.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide7.xml"/><Relationship Id="external" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="https://example.invalid/private" TargetMode="External"/></Relationships>',
    "ppt/notesSlides/notesSlide7.xml": slide("备注：核对历史来源"),
  });
}

export function pdf(
  lines = ["PDF fixture first page", "PDF fixture second page"],
  encrypted = false,
) {
  const objects = [];
  const add = (value) => {
    objects.push(value);
    return objects.length;
  };
  add("<< /Type /Catalog /Pages 2 0 R >>");
  add("");
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const pages = [];
  for (const line of lines) {
    const stream = line
      ? `BT /F1 12 Tf 36 750 Td (${line.replace(/[()\\]/g, "\\$&")}) Tj ET`
      : "";
    const content = add(
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    );
    pages.push(
      add(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`,
      ),
    );
  }
  objects[1] = `<< /Type /Pages /Kids [${pages.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  const encryption = encrypted
    ? add(
        `<< /Filter /Standard /V 1 /R 2 /Length 40 /O <${"01".repeat(32)}> /U <${"02".repeat(32)}> /P -4 >>`,
      )
    : null;
  let output = "%PDF-1.4\n";
  const offsets = [0];
  for (const [i, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(output));
    output += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(output);
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((n) => `${String(n).padStart(10, "0")} 00000 n \n`)
    .join(
      "",
    )}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${encryption ? `/Encrypt ${encryption} 0 R /ID [<0123456789abcdef> <0123456789abcdef>]` : ""} >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(output);
}
