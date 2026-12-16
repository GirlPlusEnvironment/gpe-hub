import Excel from "exceljs-community";
import { importColumns, normalizeContentRows, type ImportKind } from "./admin-content-csv.ts";

const dateColumns = new Set(["date", "end_date", "application_deadline"]);
const timeColumns = new Set(["time", "end_time"]);
const choices: Record<string, string[]> = {
  status: ["draft", "published"],
  work_arrangement: ["remote", "hybrid", "on-site"],
};
const required = new Set(["title", "description", "date", "time", "timezone", "company", "application_url"]);

function checkWorkbookArchive(input: ArrayBuffer) {
  if (input.byteLength > 2_000_000) throw new Error("Excel files must be under 2 MB.");
  const zip = new DataView(input);
  let end = input.byteLength - 22;
  while (end >= Math.max(0, input.byteLength - 65557) && zip.getUint32(end, true) !== 0x06054b50) end--;
  if (end < Math.max(0, input.byteLength - 65557)) throw new Error("Upload a valid .xlsx workbook.");
  const count = zip.getUint16(end + 10, true);
  let position = zip.getUint32(end + 16, true);
  if (count > 300) throw new Error("This workbook contains too many files.");
  let expanded = 0;
  const decoder = new TextDecoder();
  for (let index = 0; index < count; index++) {
    if (position + 46 > end || zip.getUint32(position, true) !== 0x02014b50) throw new Error("Malformed workbook archive.");
    const nameLength = zip.getUint16(position + 28, true);
    const name = decoder.decode(input.slice(position + 46, position + 46 + nameLength));
    if (/vbaproject|macrosheets/i.test(name)) throw new Error("Macro-enabled workbooks are unsupported.");
    expanded += zip.getUint32(position + 24, true);
    if (expanded > 20_000_000) throw new Error("This workbook expands beyond the 20 MB processing limit.");
    position += 46 + nameLength + zip.getUint16(position + 30, true) + zip.getUint16(position + 32, true);
  }
}

export async function createContentWorkbook(kind: ImportKind) {
  const workbook = new Excel.Workbook();
  const content = workbook.addWorksheet("Upload");
  const instructions = workbook.addWorksheet("Instructions");
  content.columns = importColumns[kind].map((key) => ({
    header: required.has(key) ? `${key} (required)` : key,
    key,
    width: key === "description" ? 55 : key.endsWith("url") ? 40 : 24,
  }));
  content.views = [{ state: "frozen", ySplit: 1 }];
  content.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
  content.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF291523" } };
  instructions.columns = [{ header: "Field", width: 28 }, { header: "Guidance and examples", width: 90 }];
  instructions.getRow(1).font = { bold: true };
  instructions.addRow(["Upload", "Enter up to 100 records on the Upload sheet. This Instructions sheet is ignored by the importer."]);
  for (const key of importColumns[kind]) {
    const column = content.getColumn(key);
    if (dateColumns.has(key)) column.numFmt = "yyyy-mm-dd";
    else if (timeColumns.has(key)) column.numFmt = "hh:mm";
    if (key === "description") column.alignment = { wrapText: true, vertical: "top" };
    const values = choices[key];
    if (values) {
      for (let row = 2; row <= 101; row++) {
        content.getCell(row, column.number).dataValidation = {
          type: "list", allowBlank: true, formulae: [`"${values.join(",")}"`],
          showErrorMessage: true, errorTitle: "Choose a supported value", error: values.join(", "),
        };
      }
    }
    const example = values ? `Accepted values: ${values.join(", ")}.`
      : dateColumns.has(key) ? "Date: 2027-01-12 (YYYY-MM-DD)."
      : timeColumns.has(key) ? "24-hour time: 14:30 (HH:MM)."
      : key === "timezone" ? "IANA time zone: America/Chicago."
      : key.endsWith("url") ? "Full HTTP or HTTPS URL."
      : key === "description" ? "Text. Line breaks are preserved."
      : "Text.";
    instructions.addRow([key, `${required.has(key) ? "Required. " : ""}${example}${key === "status" ? " Blank defaults to draft." : ""}`]);
  }
  if (kind === "events") instructions.addRow(["Event location", "Provide either location or virtual_url. An end date requires an end time."]);
  return workbook.xlsx.writeBuffer();
}

export async function parseContentWorkbook(input: ArrayBuffer, kind: ImportKind) {
  checkWorkbookArchive(input);
  const workbook = new Excel.Workbook();
  try {
    await workbook.xlsx.load(input);
  } catch {
    throw new Error("This workbook could not be read. Save it as a standard .xlsx file and try again.");
  }
  const sheet = workbook.getWorksheet("Upload") ?? workbook.worksheets.find((item) => item.name !== "Instructions");
  if (!sheet || sheet.columnCount > 30 || sheet.rowCount > 5000) throw new Error("Use a worksheet with at most 30 columns and 5,000 row positions.");
  const rows: string[][] = [];
  let columns: string[] = [];
  sheet.eachRow((row) => {
    if (rows.length > 100) throw new Error("Upload between 1 and 100 content rows per file.");
    const cells: string[] = [];
    for (let index = 1; index <= sheet.columnCount; index++) {
      const cell = row.getCell(index);
      const value = cell.value;
      const column = columns[index - 1];
      if (cell.type === Excel.ValueType.Formula || cell.type === Excel.ValueType.Error) {
        throw new Error(`Cell ${cell.address} contains a formula or spreadsheet error. Replace it with a value.`);
      }
      let text: string;
      if (value instanceof Date) {
        const iso = value.toISOString();
        text = timeColumns.has(column) ? iso.slice(11, 16) : iso.slice(0, 10);
      } else if (typeof value === "number" && dateColumns.has(column)) {
        const days = Math.floor(value) - (workbook.properties.date1904 || value < 60 ? 0 : 1);
        text = new Date((workbook.properties.date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31)) + days * 86400000).toISOString().slice(0, 10);
      } else if (typeof value === "number" && timeColumns.has(column) && value >= 0 && value < 1) {
        const minutes = Math.floor(value * 1440 + 1e-7);
        text = `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
      } else if (value && typeof value === "object" && "hyperlink" in value && column?.endsWith("url")) {
        text = value.hyperlink;
      } else {
        text = cell.text;
      }
      cells.push(text.replace(/\r\n?/g, "\n").trim());
    }
    if (!cells.some(Boolean)) return;
    if (!rows.length) {
      columns = cells.map((value) => value.replace(/\s*\(required\)$/i, ""));
      while (columns[columns.length - 1] === "") columns.pop();
      rows.push(columns);
    } else {
      while (cells.length > columns.length && cells[cells.length - 1] === "") cells.pop();
      rows.push(cells);
    }
  });
  return normalizeContentRows(rows, kind);
}
