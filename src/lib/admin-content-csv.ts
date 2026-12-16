export const importColumns = {
  events: ["title", "description", "date", "time", "end_date", "end_time", "timezone", "location", "virtual_url", "registration_url", "status"],
  jobs: ["title", "description", "company", "location", "work_arrangement", "application_url", "application_deadline", "status"],
  posts: ["title", "description", "image_url", "status"],
} as const;

export type ImportKind = keyof typeof importColumns;
export type ImportRow = Record<string, string>;

export function parseContentCsv(input: string, kind: ImportKind): ImportRow[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  const csv = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  function finishField() {
    row.push(field.trim());
    field = "";
    closed = false;
  }
  function finishRow() {
    finishField();
    if (row.some(Boolean)) rows.push(row);
    row = [];
  }
  for (let index = 0; index < csv.length; index++) {
    const char = csv[index];
    if (quoted) {
      if (char !== '"') field += char;
      else if (csv[index + 1] === '"') {
        field += char;
        index++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (char === ",") finishField();
    else if (char === "\n") finishRow();
    else if (char === '"' && !field && !closed) quoted = true;
    else if (closed || char === '"') throw new Error(`Unexpected character after a quoted field in record ${rows.length + 1}.`);
    else field += char;
  }
  if (quoted) throw new Error("A quoted field is missing its closing quote.");
  finishRow();
  return normalizeContentRows(rows, kind);
}

export function normalizeContentRows(rows: string[][], kind: ImportKind): ImportRow[] {
  const [header, ...records] = rows.filter((row) => row.some(Boolean));
  const columns = importColumns[kind] as readonly string[];
  if (!header || !["title", "description"].every((column) => header.includes(column))
    || new Set(header).size !== header.length || header.some((column) => !columns.includes(column))) {
    throw new Error("Use the template’s column names. Title and description are required.");
  }
  if (records.length < 1 || records.length > 100) throw new Error("Upload between 1 and 100 content rows per file.");
  return records.map((values, index) => values.length === header.length
    ? Object.fromEntries(header.map((key, column) => [key, values[column]]))
    : { csv_error: `Record ${index + 2} has a different number of fields than the header.` });
}
