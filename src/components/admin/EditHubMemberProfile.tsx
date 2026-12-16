import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { supabase } from "@/lib/supabaseClient";
import { validateContent } from "@/lib/profanityFilter";

const fields = [
  ["first_name", "First name"],
  ["last_name", "Last name"],
  ["full_name", "Display name"],
  ["username", "Username"],
] as const;
type Values = Record<(typeof fields)[number][0], string | null>;
type EmailPreview = {
  authEmail: string;
  profileEmail: string | null;
  targetEmail: string;
  neonAccountId: string | null;
  neonEmail: string | null;
  neonNeedsReview: boolean;
  pending: boolean;
};
type Profile = Values & { auth_email: string | null; profile_email: string | null; neon_account_id: string | null };

export function EditHubMemberProfile({ profileId, onClose, onSaved }: {
  profileId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [values, setValues] = useState<Values | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [email, setEmail] = useState("");
  const [emailPreview, setEmailPreview] = useState<EmailPreview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [emailMessage, setEmailMessage] = useState("");

  useEffect(() => {
    let active = true;
    void supabase.rpc("admin_hub_member_profile", { p_profile_id: profileId }).then(({ data, error }) => {
      if (!active) return;
      if (error) {
        setError(error.message);
        return;
      }
      const loaded = data as Profile;
      setProfile(loaded);
      setEmail(loaded.auth_email || "");
      setValues(Object.fromEntries(fields.map(([key]) => [key, loaded[key]])) as Values);
    });
    return () => { active = false; };
  }, [profileId]);

  async function save() {
    if (!profile || !values) return;
    setSaving(true);
    setError("");
    try {
      for (const value of Object.values(values)) if (value?.trim()) validateContent(value);
      const { error: saveError } = await supabase.rpc("admin_hub_member_profile", {
        p_profile_id: profileId,
        p_changes: values,
        p_expected: Object.fromEntries(fields.map(([key]) => [key, profile[key]])),
      });
      if (saveError) {
        setError(saveError.message);
        return;
      }
      onSaved();
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Profile update failed.");
    } finally {
      setSaving(false);
    }
  }

  async function changeEmail(apply: boolean) {
    setSaving(true);
    setError("");
    setEmailMessage("");
    try {
      const { data, error: failure } = await supabase.functions.invoke("admin-hub-participants-neon-sync", {
        body: {
          mode: apply ? "email_apply" : "email_preview",
          profileId, email: email.trim().toLowerCase(),
          expectedAuthEmail: emailPreview?.authEmail, confirmed,
        },
      });
      if (failure) {
        const payload = failure.context instanceof Response ? await failure.context.json().catch(() => null) : null;
        throw new Error(payload?.message || failure.message);
      }
      if (apply) {
        setProfile((current) => current && { ...current, auth_email: data.authEmail, profile_email: data.profileEmail });
        setEmailPreview(null);
        setConfirmed(false);
        setEmailMessage(data.neonNeedsReview ? "Hub email updated. Review the linked email in Neon." : "Hub email updated.");
        onSaved();
      } else {
        setEmailPreview(data as EmailPreview);
        setConfirmed(false);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Email update failed.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Edit Profile</DialogTitle>
          <DialogDescription>Update the member’s profile or review a change to their sign-in email.</DialogDescription>
        </DialogHeader>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {!profile && !error && <p role="status">Loading profile…</p>}
        {profile && values && (
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
            {fields.map(([key, label]) => (
              <div key={key} className="space-y-1">
                <Label htmlFor={`member-edit-${key}`}>{label}</Label>
                <Input id={`member-edit-${key}`} value={values[key] ?? ""} maxLength={key === "username" ? 20 : 120}
                  disabled={saving} onChange={(event) => setValues({ ...values, [key]: event.target.value })} />
              </div>
            ))}
            <DialogFooter><Button type="submit" disabled={saving}>{saving ? "Saving…" : "Save profile"}</Button></DialogFooter>
          </form>
        )}
        {profile && <details className="border-t pt-3">
          <summary className="cursor-pointer font-semibold">Change sign-in email</summary>
          <div className="mt-3 space-y-3">
            <dl className="text-sm">
              <dt>Hub authentication email</dt><dd>{profile.auth_email || "Unavailable"}</dd>
              <dt>Hub profile email</dt><dd>{profile.profile_email || "Unavailable"}</dd>
              <dt>Neon account</dt><dd>{profile.neon_account_id || "Unlinked"}</dd>
            </dl>
            {emailMessage && <p role="status" className="text-sm">{emailMessage}</p>}
            <Label htmlFor="hub-new-email">New email</Label>
            <Input id="hub-new-email" type="email" value={email} maxLength={254} disabled={saving} onChange={(event) => {
              setEmail(event.target.value); setEmailPreview(null); setConfirmed(false);
            }} />
            <Button variant="outline" disabled={saving || !email.trim()} onClick={() => void changeEmail(false)}>Preview email change</Button>
            {emailPreview && <div className="space-y-2 text-sm">
              <p>Hub Auth {emailPreview.authEmail} → {emailPreview.targetEmail}</p>
              <p>Hub profile {emailPreview.profileEmail || "Unspecified"} → {emailPreview.targetEmail}</p>
              <p>Neon email {emailPreview.neonEmail || "Unavailable"}{emailPreview.neonNeedsReview ? " · Review in Neon" : ""}</p>
              {emailPreview.pending && <p>There is a recorded email change to reconcile.</p>}
              <label className="flex gap-2">
                <input type="checkbox" checked={confirmed} disabled={saving} onChange={(event) => setConfirmed(event.target.checked)} />
                Confirm changing the account’s Hub sign-in email
              </label>
              <Button disabled={!confirmed || saving} onClick={() => void changeEmail(true)}>Apply Hub email change</Button>
            </div>}
          </div>
        </details>}
      </DialogContent>
    </Dialog>
  );
}
