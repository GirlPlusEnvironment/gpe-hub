import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { importColumns, parseContentCsv, type ImportKind, type ImportRow } from "@/lib/admin-content-csv";
import { supabase } from "@/lib/supabaseClient";

type Result = { row: number; status: "ready" | "invalid" | "duplicate" | "imported"; message?: string };
const labels = { events: "events", jobs: "jobs", posts: "community posts" };

export function BulkHubContent({ kind, onImported }: { kind: ImportKind; onImported: () => void }) {
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [results, setResults] = useState<Result[]>([]);
  const [excluded, setExcluded] = useState<Set<number>>(new Set());
  const [batch, setBatch] = useState("");
  const [publish, setPublish] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selected = results.filter((result) => result.status === "ready" && !excluded.has(result.row));
  const publishing = selected.filter((result) => rows[result.row - 1]?.status?.toLowerCase() === "published").length;

  function downloadFile(file: Blob, extension: string) {
    const url = URL.createObjectURL(file);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `hub-${kind}-template.${extension}`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function downloadExcel() {
    try {
      const { createContentWorkbook } = await import("@/lib/admin-content-excel");
      const buffer = await createContentWorkbook(kind);
      downloadFile(new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "xlsx");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not generate the Excel template.");
    }
  }

  async function request(input: ImportRow[], batchId: string, confirmed: boolean) {
    const { data, error: failure } = await supabase.rpc("admin_import_hub_content", {
      p_kind: kind, p_rows: input, p_batch_id: batchId, p_confirm: confirmed, p_publish: confirmed && publish,
    });
    if (failure) throw new Error(failure.message);
    return data as Result[];
  }

  async function preview(file: File) {
    setBusy(true);
    setRows([]);
    setResults([]);
    setError("");
    setPublish(false);
    setExcluded(new Set());
    try {
      const extension = file.name.split(".").pop()?.toLowerCase();
      if (extension !== "csv" && extension !== "xlsx") throw new Error("Choose a .csv or .xlsx file.");
      if (file.size > (extension === "csv" ? 500000 : 2000000)) throw new Error("CSV files must be under 500 KB and Excel files under 2 MB.");
      const input = extension === "xlsx"
        ? await (await import("@/lib/admin-content-excel")).parseContentWorkbook(await file.arrayBuffer(), kind)
        : parseContentCsv(await file.text(), kind);
      const batchId = crypto.randomUUID();
      const previewResults = await request(input, batchId, false);
      setRows(input);
      setResults(previewResults);
      setBatch(batchId);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Preview failed.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmImport() {
    setBusy(true);
    setError("");
    try {
      const outcome = await request(selected.map((result) => rows[result.row - 1]), batch, true);
      const mapped = new Map(outcome.map((result) => [selected[result.row - 1].row, result]));
      setResults(results.map((result) => mapped.has(result.row) ? { ...mapped.get(result.row)!, row: result.row } : result));
      if (outcome.some((result) => result.status === "imported")) onImported();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Import failed. You can retry this batch.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog>
      <DialogTrigger asChild><Button variant="outline">Bulk upload {labels[kind]}</Button></DialogTrigger>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Bulk upload {labels[kind]}</DialogTitle>
          <DialogDescription>Upload up to 100 rows. Leave status blank for drafts. Correct flagged rows in the file and upload it again, or import only the valid rows.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-end gap-3">
          <Button variant="outline" onClick={() => void downloadExcel()}>Download Excel Template (.xlsx)</Button>
          <Button variant="outline" onClick={() => downloadFile(new Blob([importColumns[kind].join(",") + "\r\n"], { type: "text/csv" }), "csv")}>Download CSV Template (.csv)</Button>
          <div>
            <Label htmlFor={`content-import-${kind}`}>Upload File</Label>
            <Input id={`content-import-${kind}`} type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={busy}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void preview(file);
              }} />
          </div>
        </div>
        {kind === "events" && <p className="text-sm">Use YYYY-MM-DD, 24-hour HH:MM, and an IANA time zone such as America/Chicago.</p>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {results.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead><tr><th>Include</th><th>Record</th><th>Content</th><th>Result</th></tr></thead>
              <tbody>{results.map((result) => (
                <tr key={result.row} className="border-t align-top">
                  <td className="p-2">
                    <input type="checkbox" aria-label={`Include record ${result.row + 1}`}
                      checked={result.status === "ready" && !excluded.has(result.row)}
                      disabled={busy || result.status !== "ready"}
                      onChange={(event) => {
                        const next = new Set(excluded);
                        if (event.target.checked) next.delete(result.row);
                        else next.add(result.row);
                        setExcluded(next);
                      }} />
                  </td>
                  <td className="p-2">{result.row + 1}</td>
                  <td className="p-2 [overflow-wrap:anywhere]">
                    <strong>{rows[result.row - 1]?.title || "Untitled"}</strong>
                    <details><summary>Preview fields</summary>
                      <dl>{Object.entries(rows[result.row - 1] || {}).map(([key, value]) => (
                        <div key={key}><dt className="font-medium">{key.replace(/_/g, " ")}</dt><dd className="whitespace-pre-wrap">{value || "—"}</dd></div>
                      ))}</dl>
                    </details>
                  </td>
                  <td className="p-2">{result.status}{result.message && <p>{result.message}</p>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {publishing > 0 && <label className="flex gap-2 text-sm">
          <input type="checkbox" checked={publish} disabled={busy} onChange={(event) => setPublish(event.target.checked)} />
          Publish {publishing} selected {publishing === 1 ? "record" : "records"} immediately
        </label>}
        <DialogFooter>
          <Button disabled={busy || !selected.length || (publishing > 0 && !publish)} onClick={() => void confirmImport()}>
            {busy ? "Working…" : `Confirm import (${selected.length})`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
