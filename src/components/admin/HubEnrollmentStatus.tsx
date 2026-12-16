import { HubInvitationCampaign } from "./HubInvitationCampaign";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { supabase } from "@/lib/supabaseClient";

const hubStatuses = {
  not_registered: ["Not Registered", "No linked Hub Auth account or profile."],
  invite_pending: ["Invite Pending", "An invitation was sent and Auth has not confirmed activation."],
  account_created: ["Account Created", "Auth account exists and a Hub profile is missing."],
  profile_incomplete: ["Profile Incomplete", "A profile exists and confirmation, display name, or username is missing."],
  hub_active: ["Hub Active", "Confirmed Auth account with a display name and username."],
  suspended: ["Suspended", "Hub or Auth access is restricted."],
  needs_reconciliation: ["Needs Reconciliation", "Conflicting identity evidence needs staff review."],
} as const;
const neonStatuses = {
  active: "Active Neon Member",
  inactive: "Inactive Neon Member",
  account_only: "Neon Account Only",
  missing_neon: "Missing Neon Record",
  unknown: "Unknown / Not Yet Synced",
} as const;
const pageSize = 25;

type Row = {
  participant_key: string;
  display_name: string;
  email: string | null;
  neon_account_id: string | null;
  neon_membership_id: string | null;
  neon_status: keyof typeof neonStatuses;
  hub_status: keyof typeof hubStatuses;
  hub_account_status: string;
  invitation_status: string | null;
  last_invitation_at: string | null;
  joined_at: string | null;
  last_activity_at: string | null;
  reconciliation_status: string;
  current_hub_points: number;
  petition_count: number;
  eligible: boolean;
};
type Report = {
  rows: Row[];
  total: number;
  summary: {
    activeNeon: number;
    activeNeonHubActive: number;
    activeNeonNotRegistered: number;
    registered: number;
    eligibleUnregistered: number;
    pending: number;
    incomplete: number;
    conflicts: number;
    sent: number;
    activated: number;
    failures: number;
    lastSyncedPage: string | null;
    lastVerified: string | null;
  };
};

function date(value: string | null) {
  return value ? new Date(value).toLocaleDateString() : "—";
}

export function HubEnrollmentStatus({ showRoster = false, invitations = false }: { showRoster?: boolean; invitations?: boolean }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [selectionBusy, setSelectionBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [hub, setHub] = useState("all");
  const [neon, setNeon] = useState("all");
  const [invitation, setInvitation] = useState("all");
  const [invitedBefore, setInvitedBefore] = useState("");
  const [eligible, setEligible] = useState(false);
  const [cooldown, setCooldown] = useState(7);
  const [page, setPage] = useState(0);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    let active = true;
    const timer = setTimeout(async () => {
      setError("");
      setLoading(true);
      const { data, error: failure } = await supabase.rpc("admin_hub_enrollment_status", {
        p_query: query, p_hub_status: hub, p_neon_status: neon, p_invite_status: invitation, p_invited_before: invitedBefore || null,
        p_eligible_only: eligible, p_cooldown_days: cooldown, p_limit: showRoster ? pageSize : 1,
        p_offset: page * pageSize,
      });
      if (!active) return;
      setReport(failure ? null : data as Report);
      setError(failure?.message || "");
      setLoading(false);
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [open, query, hub, neon, invitation, invitedBefore, eligible, cooldown, page, showRoster]);

  async function selectAll() {
    setError("");
    setSelectionBusy(true);
    try {
      const keys: string[] = [];
      for (let offset = 0; offset < 5000; offset += 100) {
        const { data, error } = await supabase.rpc("admin_hub_enrollment_status", {
          p_query: query, p_hub_status: hub, p_neon_status: neon, p_invite_status: invitation, p_invited_before: invitedBefore || null,
          p_eligible_only: true, p_cooldown_days: cooldown, p_limit: 100, p_offset: offset,
        });
        if (error) throw new Error(error.message);
        const pageResult = data as Report;
        if (pageResult.total > 5000) throw new Error("Narrow the cohort to 5,000 eligible recipients or fewer.");
        keys.push(...pageResult.rows.map((row) => row.participant_key));
        if (keys.length >= pageResult.total || pageResult.rows.length < 100) break;
      }
      setSelected([...new Set(keys)]);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Selection failed.");
    } finally {
      setSelectionBusy(false);
    }
  }
  const summary = report?.summary;
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-4">
        <CardTitle>Hub Enrollment</CardTitle>
        <Button variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide enrollment" : "View enrollment"}</Button>
      </CardHeader>
      {open && <CardContent className="space-y-4">
        {error && <p role="alert">{error}</p>}
        {loading && <p role="status">Loading enrollment…</p>}
        {summary && <>
          <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[
              ["Active Neon members", summary.activeNeon],
              ["Registered Hub accounts", summary.registered],
              ["Active Neon · Hub Active", summary.activeNeonHubActive],
              ["Active Neon · Not Registered", summary.activeNeonNotRegistered],
              ["Eligible unregistered", summary.eligibleUnregistered],
              ["Invited members", summary.sent],
              ["Invitations pending", summary.pending],
              ["Delivery failures", summary.failures],
              ["Incomplete profiles", summary.incomplete],
              ["Identity conflicts", summary.conflicts],
              ["Activated after invitation", summary.activated],
            ].map(([label, value]) => <div key={label}><dt className="text-sm">{label}</dt><dd className="font-bold">{value}</dd></div>)}
          </dl>
          <p className="text-sm">Invitation activation rate {summary.sent ? `${Math.round(summary.activated / summary.sent * 100)}%` : "—"}. Counts confirmed Auth accounts after the last recorded invitation.</p>
          <p className="text-sm">Latest verified membership record {date(summary.lastVerified)}. Most recent successful Neon page {date(summary.lastSyncedPage)}.</p>
        </>}
        <details>
          <summary className="cursor-pointer font-semibold">Hub status glossary</summary>
          <dl className="mt-2 space-y-1 text-sm">{Object.values(hubStatuses).map(([label, definition]) => (
            <div key={label}><dt className="inline font-semibold">{label}. </dt><dd className="inline">{definition}</dd></div>
          ))}</dl>
        </details>
        {showRoster && <>
          <div className="flex flex-wrap items-center gap-3">
            <Input aria-label="Search enrollment records" placeholder="Name or email" className="w-60" value={query}
              onChange={(event) => { setQuery(event.target.value); setPage(0); }} />
            <select aria-label="Hub status" value={hub} onChange={(event) => { setHub(event.target.value); setPage(0); }}>
              <option value="all">All Hub statuses</option>
              {Object.entries(hubStatuses).map(([key, [label]]) => <option key={key} value={key}>{label}</option>)}
            </select>
            <select aria-label="Neon membership status" value={neon} onChange={(event) => { setNeon(event.target.value); setPage(0); }}>
              <option value="all">All Neon statuses</option>
              {Object.entries(neonStatuses).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
            <select aria-label="Invitation status" value={invitation} onChange={(event) => { setInvitation(event.target.value); setPage(0); }}>
              <option value="all">All invitation statuses</option>
              {["none", "pending", "sent", "accepted", "failed"].map((status) => <option key={status}>{status}</option>)}
            </select>
            <label className="flex items-center gap-2">Invited on or before
              <Input className="w-40" type="date" value={invitedBefore} onChange={(event) => {
                setInvitedBefore(event.target.value); setPage(0);
              }} />
            </label>
            <label className="flex items-center gap-2"><input type="checkbox" checked={eligible}
              onChange={(event) => { setEligible(event.target.checked); setPage(0); }} /> Eligible only</label>
            <label className="flex items-center gap-2">Cooldown (days)
              <Input className="w-20" type="number" min={1} max={90} value={cooldown} onChange={(event) => {
                setCooldown(Math.min(90, Math.max(1, Number(event.target.value)))); setPage(0);
              }} />
            </label>
          </div>
          {invitations && <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" disabled={loading || selectionBusy || !report}
              onClick={() => setSelected([...new Set([...selected, ...(report?.rows.filter((row) => row.eligible).map((row) => row.participant_key) || [])])])}>
              Select eligible on page
            </Button>
            <Button variant="outline" size="sm" disabled={loading || selectionBusy} onClick={() => void selectAll()}>Select all eligible matches</Button>
            <Button variant="ghost" size="sm" disabled={selectionBusy || !selected.length} onClick={() => setSelected([])}>Clear selection</Button>
            <HubInvitationCampaign keys={selected} cooldown={cooldown} />
          </div>}
          {report && <div className="max-w-full overflow-x-auto">
            <table className="w-full min-w-[68rem] text-left text-sm">
              <thead><tr>{invitations && <th className="p-2">Select</th>}{["Name and email", "Neon IDs", "Membership", "Hub account", "Hub profile", "Invitation", "Joined", "Last activity", "Reconciliation", "Petitions", "Points"].map((label) => (
                <th key={label} className="p-2">{label}</th>
              ))}</tr></thead>
              <tbody>{report.rows.map((row) => (
                <tr key={row.participant_key} className="border-t align-top">
                  {invitations && <td className="p-2">
                    <input aria-label={`Select ${row.display_name}`} type="checkbox" checked={selected.includes(row.participant_key)}
                      disabled={selectionBusy || (!row.eligible && !selected.includes(row.participant_key))}
                      onChange={(event) => setSelected(event.target.checked ? [...selected, row.participant_key]
                        : selected.filter((key) => key !== row.participant_key))} />
                  </td>}
                  <td className="p-2"><strong>{row.display_name}</strong><br />{row.email || "—"}</td>
                  <td className="p-2">{row.neon_account_id || "—"}<br />{row.neon_membership_id || "—"}</td>
                  <td className="p-2">{neonStatuses[row.neon_status]}</td>
                  <td className="p-2">{row.hub_account_status.replace(/_/g, " ")}</td>
                  <td className="p-2" title={hubStatuses[row.hub_status]?.[1]}>{hubStatuses[row.hub_status]?.[0]}</td>
                  <td className="p-2">{row.invitation_status || "—"}<br />{date(row.last_invitation_at)}</td>
                  <td className="p-2">{date(row.joined_at)}</td>
                  <td className="p-2">{date(row.last_activity_at)}</td>
                  <td className="p-2">{row.reconciliation_status === "missing_hub" && row.hub_status === "not_registered" ? "Not enrolled" : row.reconciliation_status.replace(/_/g, " ")}</td>
                  <td className="p-2">{row.petition_count}</td>
                  <td className="p-2">{row.current_hub_points}</td>
                </tr>
              ))}</tbody>
            </table>
            <div className="mt-3 flex items-center gap-3">
              <Button size="sm" variant="outline" disabled={loading || page === 0} onClick={() => setPage(page - 1)}>Previous</Button>
              <span>{report.total} matching records</span>
              <Button size="sm" variant="outline" disabled={loading || (page + 1) * pageSize >= report.total} onClick={() => setPage(page + 1)}>Next</Button>
            </div>
          </div>}
        </>}
      </CardContent>}
    </Card>
  );
}
