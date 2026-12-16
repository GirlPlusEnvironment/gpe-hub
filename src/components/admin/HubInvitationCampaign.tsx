import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/lib/supabaseClient";

const defaultSubject = "You're invited to join the Girl Plus Environment Hub!";
const defaultIntro = "As a Girl Plus Environment member, you have access to our online community Hub, where you can connect with other members, explore opportunities, participate in challenges, and stay engaged with the GPE community.\n\nActivate your Hub account to get started!";

type Campaign = { id: string; subject: string; created_at: string; cancelled_at: string | null };
type Status = { counts: Record<string, number>; activated: number; cancelled: boolean; failures: { email: string; status: string; failure_reason: string }[] };

export function HubInvitationCampaign({ keys, cooldown }: { keys: string[]; cooldown: number }) {
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState(defaultSubject);
  const [introduction, setIntroduction] = useState(defaultIntro);
  const [html, setHtml] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [testAddressConfirmed, setTestAddressConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [list, setList] = useState<Campaign[]>([]);
  const [campaign, setCampaign] = useState("");
  const [status, setStatus] = useState<Status | null>(null);
  const [campaignId, setCampaignId] = useState(() => crypto.randomUUID());

  async function campaignAction(action: string, id?: string, input?: object) {
    const result = await supabase.rpc("admin_hub_enrollment_campaign", { p_action: action, p_campaign_id: id, p_input: input });
    if (result.error) throw new Error(result.error.message);
    return result.data;
  }

  async function worker(action: "preview" | "test" | "process", id?: string) {
    const { data, error } = await supabase.functions.invoke("admin-hub-enrollment", {
      body: { action, subject, introduction, campaignId: id, confirmed: testAddressConfirmed, testId: crypto.randomUUID() },
    });
    if (error) throw new Error(error.message);
    return data;
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try {
      await action();
    } catch (failure) {
      setMessage(failure instanceof Error ? failure.message : "Campaign request failed.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    async function load() {
      const { data, error } = await supabase.rpc("admin_hub_enrollment_campaign", {
        p_action: campaign ? "status" : "list", p_campaign_id: campaign || undefined,
      });
      if (error) {
        setMessage(error.message);
      } else if (campaign) setStatus(data as Status);
      else setList(data as Campaign[]);
    }
    void load();
    const poll = campaign ? setInterval(() => void load(), 3000) : undefined;
    return () => clearInterval(poll);
  }, [open, campaign]);

  const queued = status?.counts.queued ?? 0;
  const failed = status?.counts.failed ?? 0;
  return <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
    <DialogTrigger asChild><Button variant="outline">Invitation campaigns ({keys.length} selected)</Button></DialogTrigger>
    <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
      <DialogHeader>
        <DialogTitle>Hub invitation campaigns</DialogTitle>
        <DialogDescription>Send membership account invitations through the Hub activation flow.</DialogDescription>
      </DialogHeader>
      {message && <p role="status" className="text-sm">{message}</p>}
      <div className="flex flex-wrap gap-2">
        <select aria-label="Previous campaign" value={campaign} onChange={(event) => {
          setCampaign(event.target.value); setStatus(null);
        }}>
          <option value="">Compose a new campaign</option>
          {list.map((item) => <option key={item.id} value={item.id}>{item.subject} · {new Date(item.created_at).toLocaleDateString()}</option>)}
          {campaign && !list.some((item) => item.id === campaign) && <option value={campaign}>Current campaign</option>}
        </select>
      </div>
      {campaign ? <>
        {status && <>
          <p className="text-sm">{Object.entries(status.counts).map(([label, value]) => `${value} ${label}`).join(" · ")} · {status.activated} activated</p>
          {status.failures.map((failure) => <p key={failure.email} className="text-sm">{failure.email} · {failure.failure_reason || failure.status}</p>)}
          <DialogFooter>
            <Button variant="outline" disabled={busy || status.cancelled || (!queued && !failed)} onClick={() => void run(async () => {
              await campaignAction("cancel", campaign); setMessage("Pending recipients cancelled.");
            })}>Cancel unsent</Button>
            <Button variant="outline" disabled={busy || status.cancelled || !failed} onClick={() => void run(async () => {
              await campaignAction("retry", campaign); await worker("process", campaign);
            })}>Retry failed deliveries</Button>
            <Button disabled={busy || status.cancelled || (!queued && !status.counts.sending)} onClick={() => void run(async () => {
              await worker("process", campaign); setMessage("Delivery batch requested.");
            })}>Process next batch</Button>
          </DialogFooter>
        </>}
      </> : <>
        <div className="space-y-1">
          <Label htmlFor="enrollment-subject">Subject</Label>
          <Input id="enrollment-subject" value={subject} maxLength={200} onChange={(event) => {
            setSubject(event.target.value); setHtml(""); setConfirmed(false);
          }} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="enrollment-intro">Introduction</Label>
          <Textarea id="enrollment-intro" rows={5} value={introduction} maxLength={3000} onChange={(event) => {
            setIntroduction(event.target.value); setHtml(""); setConfirmed(false);
          }} />
        </div>
        <Button variant="outline" disabled={busy || !subject.trim() || !introduction.trim()}
          onClick={() => void run(async () => setHtml((await worker("preview")).html))}>Preview email</Button>
        {html && <>
          <iframe className="h-80 w-full border" sandbox="" title="Invitation preview" srcDoc={html} />
          <label className="flex gap-2 text-sm">
            <input type="checkbox" checked={testAddressConfirmed} onChange={(event) => setTestAddressConfirmed(event.target.checked)} />
            Send the test only to my signed-in email
          </label>
          <Button variant="outline" disabled={busy || !testAddressConfirmed} onClick={() => void run(async () => {
            const result = await worker("test"); setMessage(`Test delivery ${result.status}.`); setTestAddressConfirmed(false);
          })}>Send test email</Button>
          <label className="flex gap-2 text-sm">
            <input type="checkbox" checked={confirmed} disabled={!keys.length} onChange={(event) => setConfirmed(event.target.checked)} />
            Confirm this invitation campaign for {keys.length} selected recipients
          </label>
          <DialogFooter>
            <Button disabled={busy || !confirmed || !keys.length} onClick={() => void run(async () => {
              await campaignAction("create", campaignId, { keys, cooldownDays: cooldown, subject, introduction, confirmed: true });
              setCampaign(campaignId);
              setCampaignId(crypto.randomUUID());
              setConfirmed(false);
              await worker("process", campaignId);
            })}>Queue invitations ({keys.length})</Button>
          </DialogFooter>
        </>}
      </>}
    </DialogContent>
  </Dialog>;
}
