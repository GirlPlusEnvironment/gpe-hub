import assert from "node:assert/strict";
import Excel from "exceljs-community";
import { importColumns, parseContentCsv } from "../src/lib/admin-content-csv.ts";
import { createContentWorkbook, parseContentWorkbook } from "../src/lib/admin-content-excel.ts";

const data = {
  title: "Production QA fixture",
  description: "First line\nSecond line",
  date: "2027-01-12",
  time: "14:30",
  timezone: "America/Chicago",
  location: "Online",
  company: "Fixture",
  application_url: "https://example.test/apply",
  application_deadline: "2027-01-12",
  status: "draft",
};
const asArrayBuffer = (buffer) => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
for (const kind of ["events", "jobs", "posts"]) {
  const template = await createContentWorkbook(kind);
  await assert.rejects(parseContentWorkbook(asArrayBuffer(template), kind), /100/);
  const workbook = new Excel.Workbook();
  await workbook.xlsx.load(template);
  const sheet = workbook.getWorksheet("Upload");
  const values = {
    ...data,
    date: new Date("2027-01-12T00:00:00Z"),
    application_deadline: 46399,
    time: (14 * 60 + 30) / 1440,
    application_url: { text: "Apply", hyperlink: data.application_url },
  };
  sheet.getRow(2).values = importColumns[kind].map((key) => values[key] ?? null);
  if (kind === "jobs") {
    sheet.getCell("G2").numFmt = "0";
    sheet.getCell("G2").value = (Date.UTC(2027, 0, 12) - Date.UTC(1899, 11, 30)) / 86400000;
  }
  const csv = importColumns[kind].join(",") + "\n" + importColumns[kind].map((key) => JSON.stringify(data[key] || "").replace(/\\n/g, "\n")).join(",");
  assert.deepEqual(await parseContentWorkbook(asArrayBuffer(await workbook.xlsx.writeBuffer()), kind), parseContentCsv(csv, kind));
  sheet.getCell("A2").value = { formula: "1+1", result: 2 };
  await assert.rejects(parseContentWorkbook(asArrayBuffer(await workbook.xlsx.writeBuffer()), kind), /formula/);
}
await assert.rejects(parseContentWorkbook(new ArrayBuffer(6), "posts"), /valid/);
console.log("Excel templates, CSV equivalence, dates, times, URLs, formulas, and malformed workbook tests passed.");
