import { assertAllowedOrigin, corsHeaders, jsonResponse } from "../_shared/cors.ts";
import {
  extractAccountId,
  extractRows,
  findNeonAccountsByEmail,
  getMemberships,
  isEligibleMembership,
  neonFetch,
  pickMembershipSummary,
  safeError,
  supabaseFetch,
  type Json,
} from "../_shared/neon-membership.ts";

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (req: Request) => Response | Promise<Response>): void;
};

type SyncMode = "participant" | "bulk_page" | "email_preview" | "email_apply";

type ParticipantRequest = {
  mode?: SyncMode;
  participantKey?: string;
  profileId?: string | null;
  email?: string | null;
  neonAccountId?: string | null;
  page?: number;
  pageSize?: number;
  expectedAuthEmail?: string;
  confirmed?: boolean;
};

function normalizeEmail(value: unknown) {
  return String(value || "").trim().toLowerCase();
}

function firstString(record: Json, keys: string[]) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number") return String(value);
    if (value && typeof value === "object") {
      const nested = value as Json;
      if (typeof nested.name === "string" && nested.name.trim()) return nested.name.trim();
      if (typeof nested.id === "string" && nested.id.trim()) return nested.id.trim();
    }
  }
  return "";
}

function membershipId(membership: Json | null | undefined) {
  if (!membership) return "";
  return firstString(membership, ["membershipId", "id", "membership_id"]);
}

async function authenticatedUser(req: Request) {
  const authorization = req.headers.get("authorization") || "";
  const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!token) return null;

  const base = Deno.env.get("SUPABASE_URL")?.replace(/\/$/, "");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!base || !serviceKey) throw new Error("Supabase Auth verification is not configured.");

  const res = await fetch(`${base}/auth/v1/user`, {
    method: "GET",
    headers: { apikey: serviceKey, authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const user = await res.json().catch(() => null) as { id?: string; email?: string } | null;
  return user?.id ? user : null;
}

async function isAdmin(userId: string) {
  const res = await supabaseFetch("rpc/is_admin", {
    method: "POST",
    body: JSON.stringify({ check_user_id: userId }),
  });
  if (!res.ok) return false;
  return Boolean(await res.json().catch(() => false));
}

async function accountById(accountId: string) {
  return await neonFetch(`/accounts/${encodeURIComponent(accountId)}`, { method: "GET" }, "admin_participant_account_by_id") as Json;
}

async function resolveAccount(args: { email?: string | null; neonAccountId?: string | null }) {
  if (args.neonAccountId) {
    const account = await accountById(args.neonAccountId);
    return { status: "matched_by_id", account, accountId: args.neonAccountId, ambiguous: false };
  }

  const email = normalizeEmail(args.email);
  if (!email) return { status: "missing_lookup_key", account: null, accountId: "", ambiguous: false };

  const matches = await findNeonAccountsByEmail(email);
  if (matches.length === 1) {
    const accountId = extractAccountId(matches[0]);
    return { status: "matched_by_email", account: matches[0], accountId, ambiguous: false };
  }
  if (matches.length > 1) return { status: "ambiguous_email", account: null, accountId: "", ambiguous: true, matchCount: matches.length };
  return { status: "not_found", account: null, accountId: "", ambiguous: false };
}

async function upsertMembershipCache(args: {
  profileId?: string | null;
  normalizedEmail?: string | null;
  neonAccountId: string;
  neonMembershipId?: string | null;
  active: boolean;
  membershipStatus?: string | null;
  membershipLevel?: string | null;
  membershipStartAt?: string | null;
  membershipEndAt?: string | null;
}) {
  const payload = {
    user_id: args.profileId || null,
    normalized_email: args.normalizedEmail || null,
    neon_account_id: args.neonAccountId,
    neon_membership_id: args.neonMembershipId || null,
    is_active: args.active,
    membership_level: args.membershipLevel || null,
    membership_status: args.membershipStatus || null,
    starts_at: args.membershipStartAt || null,
    expires_at: args.membershipEndAt || null,
    access_state: args.active ? "active" : "inactive",
    source: "neon",
    last_verified_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const res = await supabaseFetch("membership_access?on_conflict=neon_account_id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`membership_access upsert failed: ${(await res.text()).slice(0, 500)}`);
  return await res.json().catch(() => null);
}

async function patchProfile(args: {
  profileId?: string | null;
  neonAccountId?: string | null;
  active: boolean;
  membershipStatus?: string | null;
  membershipLevel?: string | null;
  membershipStartAt?: string | null;
  membershipEndAt?: string | null;
}) {
  if (!args.profileId) return null;
  const accessState = args.active ? "active" : "inactive";
  const res = await supabaseFetch(`profiles?id=eq.${encodeURIComponent(args.profileId)}`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      neon_account_id: args.neonAccountId || null,
      membership_access_state: accessState,
      member_status: accessState,
      membership_status: args.membershipStatus || null,
      membership_level: args.membershipLevel || null,
      membership_start_date: args.membershipStartAt || null,
      membership_end_date: args.membershipEndAt || null,
      membership_last_synced_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }),
  });
  if (!res.ok) throw new Error(`profile membership patch failed: ${(await res.text()).slice(0, 500)}`);
  return await res.json().catch(() => null);
}

async function refreshDirectory() {
  const res = await supabaseFetch("rpc/admin_refresh_hub_participant_directory", {
    method: "POST",
    body: JSON.stringify({}),
  });
  if (!res.ok) throw new Error(`directory refresh failed: ${(await res.text()).slice(0, 500)}`);
  return await res.json().catch(() => null);
}

async function syncParticipant(body: ParticipantRequest) {
  const participantKey = String(body.participantKey || "");
  if (!participantKey) throw new Error("A directory participant is required.");
  const params = new URLSearchParams({
    select: "participant_key,profile_id,normalized_email,neon_account_id,reconciliation_status",
    participant_key: `eq.${participantKey}`,
    limit: "1",
  });
  const response = await supabaseFetch(`hub_participant_directory?${params}`);
  if (!response.ok) throw new Error("Could not load the participant directory record.");
  const [participant] = await response.json() as Json[];
  if (!participant) throw new Error("Participant not found. Refresh the directory first.");
  if (participant.reconciliation_status === "needs_reconciliation") {
    return { ok: false, status: "needs_reconciliation", participantKey };
  }
  const normalizedEmail = normalizeEmail(participant.normalized_email);
  const profileId = firstString(participant, ["profile_id"]);
  const match = await resolveAccount({ email: normalizedEmail, neonAccountId: firstString(participant, ["neon_account_id"]) });
  if (!match.accountId || match.ambiguous) {
    return {
      ok: !match.ambiguous,
      status: match.status,
      participantKey: body.participantKey || null,
      matchCount: "matchCount" in match ? match.matchCount : 0,
    };
  }

  const memberships = await getMemberships(match.accountId);
  const summary = pickMembershipSummary(memberships);
  const activeMembership = memberships.find(isEligibleMembership);
  const neonMembershipId = membershipId(activeMembership || memberships[0]);
  const existing = await supabaseFetch(`membership_access?select=user_id&neon_account_id=eq.${encodeURIComponent(match.accountId)}&limit=1`);
  if (!existing.ok) throw new Error("Could not verify the existing Neon link.");
  const [cached] = await existing.json() as Json[];
  const previousLink = cached ? firstString(cached, ["user_id"]) : "";
  if (previousLink && profileId && previousLink !== profileId) {
    return { ok: false, status: "needs_reconciliation", participantKey };
  }

  const membershipCache = await upsertMembershipCache({
      profileId: profileId || previousLink || null,
      active: Boolean(activeMembership),
      normalizedEmail,
      neonAccountId: match.accountId,
      neonMembershipId,
      membershipStatus: summary.membershipStatus,
      membershipLevel: summary.membershipLevel,
      membershipStartAt: summary.membershipStartAt,
      membershipEndAt: summary.membershipEndAt,
    });
  const profilePatch = await patchProfile({
      profileId: profileId || null,
      active: Boolean(activeMembership),
      neonAccountId: match.accountId,
      membershipStatus: summary.membershipStatus,
      membershipLevel: summary.membershipLevel,
      membershipStartAt: summary.membershipStartAt,
      membershipEndAt: summary.membershipEndAt,
    });

  const directory = await refreshDirectory();

  return {
    ok: true,
    status: match.status,
    participantKey: body.participantKey || null,
    neonAccountId: match.accountId,
    neonMembershipId: neonMembershipId || null,
    membershipSummary: summary,
    membershipCount: memberships.length,
    membershipCache,
    profilePatch,
    directory,
  };
}

async function syncBulkPage(body: ParticipantRequest, adminId: string) {
  const page = Number(body.page || 1);
  const pageSize = 12;
  if (!Number.isSafeInteger(page) || page < 1) throw new Error("Invalid Neon page.");
  const result = await neonFetch("/accounts/search", {
    method: "POST",
    body: JSON.stringify({
      searchFields: [],
      outputFields: ["Account ID", "Email 1"],
      pagination: { currentPage: page, pageSize, sortColumn: "Account ID", sortDirection: "ASC" },
    }),
  }, "admin_participant_bulk_accounts_page") as Json;
  const rows = extractRows(result);
  const pagination = result.pagination as Json | undefined;
  const totalPages = Number(pagination?.totalPages);
  const lastPage = Number.isInteger(totalPages) && totalPages >= 0 ? page >= totalPages : rows.length < pageSize;
  if (!rows.length && !pagination && !Array.isArray(result.searchResults)) {
    throw new Error("Neon returned an unrecognized search page.");
  }

  const accounts = rows.map((row) => ({ id: extractAccountId(row), email: normalizeEmail(firstString(row, ["Email 1", "email", "email1"])) }));
  if (accounts.some((account) => !/^\d+$/.test(account.id))) {
    throw new Error("Neon search returned a record without a recognized account ID.");
  }
  const fresh = new Map<string, string>();
  if (accounts.length) {
    const cached = await supabaseFetch(`membership_access?select=neon_account_id,normalized_email,last_verified_at&source=eq.neon&neon_account_id=in.(${accounts.map((account) => account.id).join(",")})`);
    if (!cached.ok) throw new Error("Could not read cached Neon memberships.");
    for (const record of await cached.json() as Json[]) {
      if (Date.parse(String(record.last_verified_at)) >= Date.now() - 24 * 60 * 60 * 1000) {
        fresh.set(String(record.neon_account_id), normalizeEmail(record.normalized_email));
      }
    }
  }
  const updates: Json[] = [];
  let failures = 0;
  const checkedAt = new Date().toISOString();
  for (let start = 0; start < accounts.length; start += 3) {
    const group = accounts.slice(start, start + 3).filter((account) => fresh.get(account.id) !== account.email);
    const checked = await Promise.allSettled(group.map(async (account) => {
      const memberships = await getMemberships(account.id);
      const active = memberships.find(isEligibleMembership);
      const summary = pickMembershipSummary(memberships);
      return {
        neon_account_id: account.id,
        normalized_email: account.email || null,
        neon_membership_id: membershipId(active || memberships[0]) || null,
        is_active: Boolean(active),
        membership_level: summary.membershipLevel,
        membership_status: summary.membershipStatus,
        starts_at: summary.membershipStartAt,
        expires_at: summary.membershipEndAt,
        access_state: active ? "active" : "inactive",
        source: "neon",
        last_verified_at: checkedAt,
        updated_at: checkedAt,
      };
    }));
    for (const lookup of checked) {
      if (lookup.status === "fulfilled") updates.push(lookup.value);
      else failures++;
    }
  }
  if (updates.length) {
    // Omitting user_id preserves existing stable links during the merge.
    const write = await supabaseFetch("membership_access?on_conflict=neon_account_id", {
      method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal,missing=default" },
      body: JSON.stringify(updates),
    });
    if (!write.ok) throw new Error("Could not save the Neon membership page.");
  }
  let directory = null;
  if (!failures && lastPage) directory = await refreshDirectory();
  const status = failures ? "page_incomplete" : "page_synced";
  const audit = await supabaseFetch("admin_action_audit_log", {
    method: "POST",
    body: JSON.stringify({
      admin_id: adminId, action: "neon_membership_page_sync",
      new_state: { page, status, checkedAt, processed: updates.length, failures, lastPage, directoryRefreshed: Boolean(directory) },
    }),
  });
  if (!audit.ok) throw new Error("The Neon page could not be recorded in the audit log.");
  return { ok: failures === 0, status, page, rowCount: rows.length, failures, nextPage: failures ? page : lastPage ? null : page + 1, checkedAt };
}

async function changeHubEmail(body: ParticipantRequest, adminId: string) {
  const profileId = String(body.profileId || "");
  const email = normalizeEmail(body.email);
  if (!/^[a-f0-9-]{36}$/i.test(profileId) || email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new Error("Enter a valid profile and email address.");
  }
  const action = async (name: string) => {
    const response = await supabaseFetch("rpc/service_admin_hub_email_change", {
      method: "POST",
      body: JSON.stringify({
        p_action: name, p_actor: adminId, p_profile: profileId, p_target_email: email,
        p_expected_auth_email: body.expectedAuthEmail || null,
      }),
    });
    const result = await response.json().catch(() => ({})) as Json;
    if (!response.ok) throw new Error(firstString(result, ["message"]) || "The email change could not be verified.");
    return result;
  };
  const identity = await action("inspect");
  const neonId = firstString(identity, ["neonAccountId"]);
  let neonEmail = "";
  // If Auth already changed, finish the recorded operation without contacting Neon again.
  const needsAuthChange = identity.authEmail !== email;
  if (needsAuthChange || (body.mode === "email_preview" && !identity.pending)) {
    const matches = await findNeonAccountsByEmail(email);
    if (matches.some((account) => extractAccountId(account) !== neonId)) {
      throw new Error("The requested email belongs to a different Neon account. Review the identity before changing Hub access.");
    }
    if (neonId) {
      const account = await accountById(neonId);
      const individual = account.individualAccount as Json | undefined;
      const company = account.companyAccount as Json | undefined;
      const contact = company?.primaryContact as Json | undefined;
      neonEmail = normalizeEmail(firstString(individual || contact || account, ["email1", "email", "Email 1", "primaryEmail"]));
    }
  }
  if (body.mode === "email_preview") {
    return { ok: true, ...identity, neonEmail: neonEmail || null, neonNeedsReview: Boolean(neonId && neonEmail !== email) };
  }
  if (body.confirmed !== true) throw new Error("Confirm the authentication email change first.");
  if (identity.authEmail === email && identity.profileEmail === email && !identity.pending) return { ok: true, ...identity };
  await action("begin");
  if (needsAuthChange) {
    const base = Deno.env.get("SUPABASE_URL")?.replace(/\/$/, "");
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!base || !key) throw new Error("Auth administration is unavailable.");
    const authResponse = await fetch(`${base}/auth/v1/admin/users/${profileId}`, {
      method: "PUT",
      headers: { apikey: key, authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    if (!authResponse.ok) {
      throw new Error("Auth did not confirm the update. Preview and retry this same address after reviewing the Auth account.");
    }
  }
  try {
    return { ok: true, ...(await action("finish")), neonNeedsReview: Boolean(neonId && neonEmail !== email) };
  } catch {
    throw new Error("Auth may already use the new email. Preview and confirm this same address again to reconcile the Hub profile.");
  }
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  assertAllowedOrigin(origin);
  if (req.method !== "POST") return jsonResponse({ message: "Method not allowed." }, 405, origin);

  try {
    const user = await authenticatedUser(req);
    if (!user?.id || !(await isAdmin(user.id))) {
      return jsonResponse({ message: "Admin access required." }, 403, origin);
    }

    const body = await req.json().catch(() => ({})) as ParticipantRequest;
    const mode = body.mode || "participant";
    const result = mode === "bulk_page" ? await syncBulkPage(body, user.id)
      : mode === "email_preview" || mode === "email_apply" ? await changeHubEmail(body, user.id)
      : await syncParticipant(body);
    return jsonResponse(result, 200, origin);
  } catch (error) {
    console.error("admin-hub-participants-neon-sync", safeError(error));
    return jsonResponse({ ok: false, message: safeError(error) }, 500, origin);
  }
});
