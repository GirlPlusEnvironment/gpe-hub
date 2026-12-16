import assert from "node:assert/strict";
import { importColumns, parseContentCsv } from "../src/lib/admin-content-csv.ts";

for (const kind of ["events", "jobs", "posts"]) {
  const header = importColumns[kind];
  const row = header.map((column) => column === "title" ? '"A title, with a comma"'
    : column === "description" ? '"Line one\nLine ""two"""' : "").join(",");
  const [parsed] = parseContentCsv(`\uFEFF${header.join(",")}\r\n${row}\r\n`, kind);
  assert.equal(parsed.title, "A title, with a comma");
  assert.equal(parsed.description, 'Line one\nLine "two"');
}
assert.throws(() => parseContentCsv('title,description\n"Unclosed', "posts"), /closing quote/);
assert.throws(() => parseContentCsv("title,title,description\na,b,c", "posts"), /template/);
assert.match(parseContentCsv("title,description\na,b,c", "posts")[0].csv_error, /number of fields/);
assert.throws(() => parseContentCsv(`title,description\n${"a,b\n".repeat(101)}`, "posts"), /100/);
console.log("Admin content CSV tests passed.");
