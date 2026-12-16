import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { supabase } from "@/lib/supabaseClient";

type Transaction = { id: string; points_earned: number; source: string; occurred_at: string };

export function StaffPointReversal({ profileId, onSaved }: { profileId: string; onSaved: () => void }) {
  const [rows, setRows] = useState<Transaction[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const total = rows?.filter((row) => selected.includes(row.id)).reduce((sum, row) => sum + row.points_earned, 0) ?? 0;

  async function submit(confirm: boolean) {
    setBusy(true);
    setMessage("");
    try {
      const { data, error } = await supabase.rpc("admin_staff_point_reversal", {
        p_profile_id: profileId,
        ...(confirm ? { p_transaction_ids: selected, p_reason: reason.trim() } : {}),
      });
      if (error) throw new Error(error.message);
      if (confirm) {
        setRows(null);
        setSelected([]);
        setReason("");
        setMessage(`Reversed ${data.length} point transactions.`);
        onSaved();
      } else {
        setRows(data as Transaction[]);
        setSelected([]);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Point adjustment failed.");
    } finally {
      setBusy(false);
    }
  }

  return <div className="space-y-2">
    <Button size="sm" variant="outline" disabled={busy} onClick={() => void submit(false)}>Preview staff point reversals</Button>
    {message && <p role="status" className="text-sm">{message}</p>}
    {rows && <div className="space-y-2">
      {!rows.length && <p className="text-sm">No eligible point transactions.</p>}
      {rows.map((row) => (
        <label className="block text-sm" key={row.id}>
          <input type="checkbox" className="mr-2" disabled={busy} checked={selected.includes(row.id)}
            onChange={(event) => setSelected(event.target.checked ? [...selected, row.id] : selected.filter((id) => id !== row.id))} />
          {row.points_earned} points · {row.source} · {new Date(row.occurred_at).toLocaleDateString()}
        </label>
      ))}
      {rows.length > 0 && <>
        <Input aria-label="Reversal reason" placeholder="Reason for reversing points" value={reason} maxLength={1000}
          disabled={busy} onChange={(event) => setReason(event.target.value)} />
        <Button variant="destructive" disabled={busy || !total || !reason.trim()} onClick={() => void submit(true)}>
          Confirm reversal of {total} points
        </Button>
      </>}
    </div>}
  </div>;
}
