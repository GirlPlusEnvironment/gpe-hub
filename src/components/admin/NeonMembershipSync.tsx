import { useState } from "react";
import { Button } from "@/components/ui/button";
import { supabase } from "@/lib/supabaseClient";

export function NeonMembershipSync({ onRefreshed }: { onRefreshed: () => void }) {
  const [page, setPage] = useState<number | null>(1);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function sync() {
    if (page === null) return;
    setBusy(true);
    setMessage("");
    try {
      const { data, error } = await supabase.functions.invoke("admin-hub-participants-neon-sync", {
        body: { mode: "bulk_page", page },
      });
      if (error) throw new Error(error.message);
      if (!data?.ok) {
        setMessage(`Neon page ${page} was incomplete. ${data?.failures || 0} membership lookups failed. Retry this page to continue.`);
        return;
      }
      setPage(data.nextPage);
      setMessage(data.nextPage
        ? `Neon page ${page} checked at ${new Date(data.checkedAt).toLocaleString()}.`
        : "Neon scan reached the last page and refreshed the directory. Identity conflicts still require review.");
      if (!data.nextPage) onRefreshed();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not synchronize the Neon page.");
    } finally {
      setBusy(false);
    }
  }

  return <div className="flex flex-wrap items-center gap-3">
    <Button variant="outline" disabled={busy} onClick={() => page === null ? setPage(1) : void sync()}>
      {busy ? "Checking Neon…" : page === null ? "Start another Neon scan" : `Sync Neon page ${page}`}
    </Button>
    {message && <p role="status" className="text-sm">{message}</p>}
  </div>;
}
