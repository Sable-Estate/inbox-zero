// Makes the empty Word, Excel and PowerPoint files that "New" in Raven Drive
// starts from, and writes them to utils/collabora/blank-templates.ts.
//
//   node scripts/make-office-templates.mjs
//
// Every file is built here from plain text, stored without compression.
import { crc32 } from "node:zlib";
import { writeFileSync } from "node:fs";

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_R =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT = "http://schemas.openxmlformats.org/package/2006/content-types";
const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const P = "http://schemas.openxmlformats.org/presentationml/2006/main";

function rels(items) {
  return `${XML}<Relationships xmlns="${REL}">${items
    .map(
      ([id, type, target]) =>
        `<Relationship Id="${id}" Type="${NS_R}/${type}" Target="${target}"/>`,
    )
    .join("")}</Relationships>`;
}

function types(overrides) {
  return `${XML}<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides
    .map(
      ([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`,
    )
    .join("")}</Types>`;
}

const OD = "application/vnd.openxmlformats-officedocument";

const docx = {
  "[Content_Types].xml": types([
    ["/word/document.xml", `${OD}.wordprocessingml.document.main+xml`],
  ]),
  "_rels/.rels": rels([["rId1", "officeDocument", "word/document.xml"]]),
  "word/document.xml": `${XML}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p/><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`,
};

const xlsx = {
  "[Content_Types].xml": types([
    ["/xl/workbook.xml", `${OD}.spreadsheetml.sheet.main+xml`],
    ["/xl/worksheets/sheet1.xml", `${OD}.spreadsheetml.worksheet+xml`],
  ]),
  "_rels/.rels": rels([["rId1", "officeDocument", "xl/workbook.xml"]]),
  "xl/workbook.xml": `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${NS_R}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": rels([
    ["rId1", "worksheet", "worksheets/sheet1.xml"],
  ]),
  "xl/worksheets/sheet1.xml": `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>`,
};

const color = (n, v) => `<a:${n}><a:srgbClr val="${v}"/></a:${n}>`;
const fonts = (n) =>
  `<a:${n}><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:${n}>`;
const line = `<a:ln w="6350"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln>`;
const fill = `<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>`;
const theme = `${XML}<a:theme xmlns:a="${A}" name="Office"><a:themeElements><a:clrScheme name="Office">${color("dk1", "000000")}${color("lt1", "FFFFFF")}${color("dk2", "44546A")}${color("lt2", "E7E6E6")}${[
  "4472C4",
  "ED7D31",
  "A5A5A5",
  "FFC000",
  "5B9BD5",
  "70AD47",
]
  .map((v, i) => color(`accent${i + 1}`, v))
  .join(
    "",
  )}${color("hlink", "0563C1")}${color("folHlink", "954F72")}</a:clrScheme><a:fontScheme name="Office">${fonts("majorFont")}${fonts("minorFont")}</a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst>${fill}${fill}${fill}</a:fillStyleLst><a:lnStyleLst>${line}${line}${line}</a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst>${fill}${fill}${fill}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;

const emptyTree = `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>`;
const pptx = {
  "[Content_Types].xml": types([
    ["/ppt/presentation.xml", `${OD}.presentationml.presentation.main+xml`],
    [
      "/ppt/slideMasters/slideMaster1.xml",
      `${OD}.presentationml.slideMaster+xml`,
    ],
    [
      "/ppt/slideLayouts/slideLayout1.xml",
      `${OD}.presentationml.slideLayout+xml`,
    ],
    ["/ppt/slides/slide1.xml", `${OD}.presentationml.slide+xml`],
    ["/ppt/theme/theme1.xml", `${OD}.theme+xml`],
  ]),
  "_rels/.rels": rels([["rId1", "officeDocument", "ppt/presentation.xml"]]),
  "ppt/presentation.xml": `${XML}<p:presentation xmlns:a="${A}" xmlns:r="${NS_R}" xmlns:p="${P}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
  "ppt/_rels/presentation.xml.rels": rels([
    ["rId1", "slideMaster", "slideMasters/slideMaster1.xml"],
    ["rId2", "slide", "slides/slide1.xml"],
    ["rId3", "theme", "theme/theme1.xml"],
  ]),
  "ppt/slideMasters/slideMaster1.xml": `${XML}<p:sldMaster xmlns:a="${A}" xmlns:r="${NS_R}" xmlns:p="${P}">${emptyTree}<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
  "ppt/slideMasters/_rels/slideMaster1.xml.rels": rels([
    ["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"],
    ["rId2", "theme", "../theme/theme1.xml"],
  ]),
  "ppt/slideLayouts/slideLayout1.xml": `${XML}<p:sldLayout xmlns:a="${A}" xmlns:r="${NS_R}" xmlns:p="${P}" type="blank">${emptyTree}</p:sldLayout>`,
  "ppt/slideLayouts/_rels/slideLayout1.xml.rels": rels([
    ["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"],
  ]),
  "ppt/slides/slide1.xml": `${XML}<p:sld xmlns:a="${A}" xmlns:r="${NS_R}" xmlns:p="${P}">${emptyTree}</p:sld>`,
  "ppt/slides/_rels/slide1.xml.rels": rels([
    ["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"],
  ]),
  "ppt/theme/theme1.xml": theme,
};

function zip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(text);
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04_03_4b_50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBytes.length, 26);
    local.push(head, nameBytes, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02_01_4b_50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += head.length + nameBytes.length + data.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06_05_4b_50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBytes, end]);
}

const out = { docx, xlsx, pptx };
const lines = Object.entries(out).map(
  ([kind, files]) => `  ${kind}: "${zip(files).toString("base64")}",`,
);
writeFileSync(
  new URL("../utils/collabora/blank-templates.ts", import.meta.url),
  `// Made by scripts/make-office-templates.mjs. Do not edit by hand.\nexport const BLANK_TEMPLATES_BASE64 = {\n${lines.join("\n")}\n} as const;\n`,
);
