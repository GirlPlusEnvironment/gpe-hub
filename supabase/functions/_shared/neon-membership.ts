export type Json = Record<string, unknown>;

declare const Deno: {
  env: { get(name: string): string | undefined };
};

export type MembershipCheckOutcome =
  | "active_member_existing_hub_user"
  | "active_member_needs_hub_invite"
  | "inactive_or_expired_member"
  | "nonmember"
  | "ambiguous_account"
  | "lookup_failed";

export type PublicIdentityState =
  | "hub_user_active_member"
  | "hub_user_no_active_membership"
  | "neon_member_needs_hub_activation"
  | "expired_member"
  | "existing_constituent_no_membership"
  | "new_person"
  | "ambiguous_match"
  | "lookup_unavailable";

export type HubAccess = "allowed" | "invite_required" | "membership_required" | "manual_review" | "denied" | "unknown";

export type MembershipCheckResult = {
  matched: boolean;
  isActiveMember: boolean;
  neonAccountId: string | null;
  membershipStatus: string | null;
  membershipLevel: string | null;
  membershipStartAt?: string | null;
  membershipEndAt?: string | null;
  hubAccess: HubAccess;
  outcome: MembershipCheckOutcome;
  publicState: PublicIdentityState;
  hubUserLinked: boolean;
  requiresManualReview: boolean;
  reason?: string;
  databaseWriteFailed?: boolean;
  lookupSource?: "local_cache" | "neon_live" | "validation";
  cacheAgeSeconds?: number;
};

export type MembershipLookupInput = {
  email: string;
  firstName?: string;
  lastName?: string;
  neonAccountId?: string;
  authenticatedUserId?: string;
  authenticatedEmail?: string;
  bypassCache?: boolean;
  suppressTrace?: boolean;
  traceCollector?: (step: string, detail: MembershipTraceDetail) => void;
};

const DEFAULT_NEON_BASE_URL = "https://api.neoncrm.com/v2";
const NEON_API_VERSION = Deno.env.get("NEON_API_VERSION") || "2.11";

class NeonApiError extends Error {
  status: number;
  operation: string;

  constructor(operation: string, status: number, message: string) {
    super(`Neon ${operation} failed (${status}): ${message}`);
    this.name = "NeonApiError";
    this.status = status;
    this.operation = operation;
  }
}

class SupabaseRestError extends Error {
  status: number;
  operation: string;

  constructor(operation: string, status: number, message: string) {
    super(`Supabase ${operation} failed (${status}): ${message}`);
    this.name = "SupabaseRestError";
    this.status = status;
    this.operation = operation;
  }
}

export function normalizeEmail(value: unknown): string {
  return String(value || "").trim().toLowerCase();
}

export function sanitizeText(value: unknown, max = 500): string {
  return String(value ?? "")
    .split("")
    .map((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 ? " " : character;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function getEnv(name: string, required = true): string {
  const value = Deno.env.get(name);
  if (required && !value) throw new Error(`Missing required secret: ${name}`);
  return value || "";
}

export function safeError(error: unknown): string {
  if (error instanceof Error) return error.message.replace(/Basic\s+[A-Za-z0-9+/=]+/g, "Basic [redacted]").slice(0, 500);
  return "Unknown error";
}

function logDependencyFailure(operation: string, error: unknown) {
  const detail = error instanceof NeonApiError
    ? { operation, dependency: "neon_crm", upstreamStatus: error.status, message: safeError(error) }
    : error instanceof SupabaseRestError
    ? { operation, dependency: "supabase", upstreamStatus: error.status, message: safeError(error) }
    : { operation, message: safeError(error) };
  console.error("membership dependency failure", detail);
}

type MembershipTraceDetail = Record<string, unknown>;

function membershipTrace(traceId: string, step: string, detail: MembershipTraceDetail = {}, suppressTrace = false) {
  if (suppressTrace) return;
  console.info("neon-membership-check trace", {
    traceId,
    step,
    ...detail
  });
}

function neonBaseUrl() {
  const configured = Deno.env.get("NEON_API_BASE_URL") || Deno.env.get("NEON_BASE_URL") || DEFAULT_NEON_BASE_URL;
  const trimmed = configured.trim().replace(/\/+$/, "");
  if (/^https:\/\/api\.neoncrm\.com$/i.test(trimmed)) {
    return `${trimmed}/v2`;
  }
  return trimmed;
}

function serviceHeaders(extra: HeadersInit = {}): HeadersInit {
  const key = getEnv("SUPABASE_SERVICE_ROLE_KEY");
  return {
    "Content-Type": "application/json",
    "apikey": key,
    "Authorization": `Bearer ${key}`,
    ...extra
  };
}

export async function supabaseFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const base = getEnv("SUPABASE_URL").replace(/\/$/, "");
  return fetch(`${base}/rest/v1/${path}`, {
    ...init,
    headers: serviceHeaders(init.headers || {})
  });
}

async function assertSupabaseOk(res: Response, operation: string) {
  if (res.ok) return;
  const text = await res.text();
  throw new SupabaseRestError(operation, res.status, text.slice(0, 500));
}

async function supabaseRows<T = Json>(path: string, operation: string): Promise<T[]> {
  const res = await supabaseFetch(path);
  await assertSupabaseOk(res, operation);
  return await res.json();
}

function neonHeaders(): HeadersInit {
  const auth = btoa(`${getEnv("NEON_ORG_ID")}:${getEnv("NEON_API_KEY")}`);
  return {
    "Content-Type": "application/json",
    "Authorization": `Basic ${auth}`,
    "NEON-API-VERSION": NEON_API_VERSION
  };
}

export async function neonFetch(path: string, init: RequestInit = {}, operation = path) {
  const method = init.method || "GET";
  const requestBody = parseBodyForTrace(init.body);
  const startedAt = Date.now();
  const res = await fetch(`${neonBaseUrl()}${path}`, {
    ...init,
    headers: { ...neonHeaders(), ...(init.headers || {}) }
  });
  const responseText = await res.text();
  const responseBody = parseTextForTrace(responseText);
  const diagnostic = {
    operation,
    endpoint: path.replace(/email=[^&]+/i, "email=[redacted-email]"),
    method,
    durationMs: Date.now() - startedAt,
    status: res.status,
    ok: res.ok,
    requestBodyRedacted: requestBody ? redactForTrace(requestBody) : null,
    responseBodyRedacted: redactForTrace(responseBody),
    createdIds: neonCreatedIds(responseBody),
  };
  console.info("neon-api-write", diagnostic);
  if (!res.ok) {
    throw new NeonApiError(operation, res.status, responseText.slice(0, 220));
  }
  return responseBody;
}

function parseBodyForTrace(body: BodyInit | null | undefined): unknown {
  if (!body) return null;
  if (typeof body !== "string") return "[non-string-body]";
  return parseTextForTrace(body);
}

function parseTextForTrace(text: string): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (_) {
    return { rawText: text.slice(0, 1000) };
  }
}

function neonCreatedIds(value: unknown) {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
  return {
    id: nestedString(record.id) || null,
    accountId: extractAccountId(record) || null,
    activityId: nestedString(record.activityId) || nestedString(record.id) || null,
    membershipId: nestedString(record.membershipId) || nestedString(record.id) || null,
  };
}

export function extractRows(result: unknown): Json[] {
  const data = result as Json;
  const embedded = (data._embedded || {}) as Json;
  const candidates = [
    data.searchResults,
    data.results,
    data.accounts,
    data.memberships,
    data.data,
    embedded.accounts,
    embedded.memberships,
    embedded.items
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate as Json[];
  }
  return [];
}

function nestedString(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Json;
    return String(record.name || record.value || record.label || record.status || "").trim();
  }
  return "";
}

export function extractAccountId(record: Json): string {
  const account = (record.account || {}) as Json;
  return nestedString(record.accountId)
    || nestedString(record.accountID)
    || nestedString(record.id)
    || nestedString(record["Account ID"])
    || nestedString(record["Account Id"])
    || nestedString(record["Account Number"])
    || nestedString(account.id)
    || nestedString(account.accountId)
    || nestedString(account.accountID);
}

function lower(value: unknown): string {
  return String(value || "").trim().toLowerCase();
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function isLikelyEmailValueField(name: string): boolean {
  return /email/i.test(name) && !/block|opt[\s-]*out|consent|date|time|click|reminder/i.test(name);
}

function redactForTrace(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactForTrace);
  if (!value || typeof value !== "object") {
    if (typeof value === "string" && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value.trim())) return "[redacted-email]";
    return value;
  }
  const record = value as Json;
  const redacted: Json = {};
  for (const [key, item] of Object.entries(record)) {
    if (/email|first\s*name|last\s*name|name|address|phone|zip|postal|city|state|race|ethnicity|gender|pronoun|age|income|note|answer|survey|membership|profile|school|organization|profession|interest|referral|preference/i.test(key)) {
      redacted[key] = item ? "[redacted]" : item;
    } else {
      redacted[key] = redactForTrace(item);
    }
  }
  return redacted;
}

function redactedJson(value: unknown, max = 2400): string {
  return JSON.stringify(redactForTrace(value)).slice(0, max);
}

function redactEmail(value: string): string {
  const [local, domain = ""] = value.split("@");
  const [domainFirst = ""] = domain.split(".");
  return `${local.slice(0, 1) || "*"}***@${domainFirst.slice(0, 1) || "*"}***`;
}

function fieldName(field: unknown): string {
  if (typeof field === "string") return field.trim();
  if (!field || typeof field !== "object") return "";
  const record = field as Json;
  return nestedString(record.name)
    || nestedString(record.label)
    || nestedString(record.field)
    || nestedString(record.fieldName)
    || nestedString(record.key)
    || nestedString(record.value);
}

async function neonFetchTraceable(path: string, init: RequestInit, operation: string) {
  const result = await neonFetch(path, init, operation);
  return result;
}

async function accountSearchFields(): Promise<string[]> {
  if (cachedAccountSearchFields) return cachedAccountSearchFields;
  try {
    const result = await neonFetchTraceable("/accounts/search/searchFields?searchKey=email", { method: "GET" }, "account_search_fields_email");
    const data = result as Json;
    cachedAccountSearchFields = uniqueStrings([
      ...(((data.standardFields || []) as unknown[]).map(fieldName)),
      ...(((data.customFields || []) as unknown[]).map(fieldName))
    ]).filter(isLikelyEmailValueField);
    return cachedAccountSearchFields;
  } catch (error) {
    logDependencyFailure("account_search_fields_email", error);
    return [];
  }
}

async function accountOutputFields(): Promise<string[]> {
  if (cachedAccountOutputFields) return cachedAccountOutputFields;
  try {
    const result = await neonFetchTraceable("/accounts/search/outputFields?searchKey=email", { method: "GET" }, "account_output_fields_email");
    const data = result as Json;
    const fields = uniqueStrings([
      ...(((data.standardFields || []) as unknown[]).map(fieldName)),
      ...(((data.customFields || []) as unknown[]).map(fieldName))
    ]);
    const preferred = fields.filter((name) =>
      /account\s*id|first\s*name|last\s*name/i.test(name) || isLikelyEmailValueField(name)
    );
    cachedAccountOutputFields = preferred.length > 0 ? preferred : fields.slice(0, 12);
    return cachedAccountOutputFields;
  } catch (error) {
    logDependencyFailure("account_output_fields_email", error);
    return [];
  }
}

type NeonLookupTrace = (step: string, detail?: MembershipTraceDetail) => void;

let cachedAccountSearchFields: string[] | null = null;
let cachedAccountOutputFields: string[] | null = null;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function listNeonAccountsByEmail(email: string, trace?: NeonLookupTrace): Promise<Json[]> {
  const rowsWithIds: Json[] = [];
  for (const userType of ["INDIVIDUAL", "COMPANY", ""] as const) {
    const params = new URLSearchParams({
      email,
      pageSize: "10",
      currentPage: "0"
    });
    if (userType) params.set("userType", userType);
    const endpoint = `/accounts?${params.toString()}`;
    trace?.("neon_account_list_request", {
      endpoint: endpoint.replace(/email=[^&]+/i, "email=[redacted-email]"),
      method: "GET",
      query: {
        email: "[redacted-email]",
        pageSize: 10,
        currentPage: 0,
        userType: userType || undefined
      }
    });
    try {
      const result = await neonFetch(endpoint, { method: "GET" }, `account_list_by_email_${userType || "ANY"}`);
      const rows = extractRows(result);
      const matches = rows.filter((row) => extractAccountId(row));
      trace?.("neon_account_list_response", {
        endpoint: endpoint.replace(/email=[^&]+/i, "email=[redacted-email]"),
        userType: userType || undefined,
        rawJsonRedacted: redactedJson(result),
        rowCount: rows.length,
        rowsWithAccountIds: matches.length,
        accountIds: matches.map(extractAccountId)
      });
      rowsWithIds.push(...matches);
      if (matches.length > 0) break;
    } catch (error) {
      logDependencyFailure(`account_list_by_email_${userType || "ANY"}`, error);
      trace?.("neon_account_list_error", {
        endpoint: endpoint.replace(/email=[^&]+/i, "email=[redacted-email]"),
        userType: userType || undefined,
        message: safeError(error)
      });
      if (!(error instanceof NeonApiError) || ![400, 404].includes(error.status)) throw error;
    }
    await sleep(250);
  }
  return rowsWithIds;
}

export async function findNeonAccountsByEmail(email: string, trace?: NeonLookupTrace): Promise<Json[]> {
  const listMatches = await listNeonAccountsByEmail(email, trace);
  if (listMatches.length > 0) return listMatches;

  const exhaustiveSearch = /^true$/i.test(Deno.env.get("NEON_EXHAUSTIVE_ACCOUNT_SEARCH") || "");
  const discoveredSearchFields = await accountSearchFields();
  const discoveredOutputFields = await accountOutputFields();
  const searchFields = uniqueStrings([
    "Email",
    "Email 1",
    "Email Address",
    "Primary Email",
    "Individual Email",
    "Company Email",
    ...discoveredSearchFields
  ]).slice(0, exhaustiveSearch ? 16 : 6);
  const outputFields = uniqueStrings([
    ...discoveredOutputFields,
    "Account ID",
    "First Name",
    "Last Name",
    "Email 1"
  ]).slice(0, exhaustiveSearch ? 12 : 8);
  const searchBody = (emailField: string, operator: "EQUAL" | "CONTAIN") => ({
    searchFields: [{ field: emailField, operator: "EQUAL", value: email }],
    outputFields,
    pagination: { pageSize: 10, currentPage: 1 }
  });
  const initFor = (emailField: string, operator: "EQUAL" | "CONTAIN") => ({
    method: "POST",
    body: JSON.stringify({
      ...searchBody(emailField, operator),
      searchFields: [{ field: emailField, operator, value: email }]
    })
  });

  trace?.("neon_account_search_strategy_catalog", {
    endpoint: "/accounts/search/searchFields?searchKey=email",
    discoveredSearchFields: searchFields,
    discoveredOutputFields: outputFields
  });

  let lastError: unknown = null;
  const operators = exhaustiveSearch ? ["EQUAL", "CONTAIN"] as const : ["EQUAL"] as const;
  for (const operator of operators) {
    for (const field of searchFields) {
      const init = initFor(field, operator);
      const payload = JSON.parse(String(init.body));
      trace?.("neon_account_search_request", {
        endpoint: "/accounts/search",
        method: "POST",
        payload: redactForTrace(payload)
      });
      try {
        const result = await neonFetch("/accounts/search", init, `account_search_by_${field}_${operator}`);
        const rows = extractRows(result);
        const rowsWithIds = rows.filter((row) => extractAccountId(row));
        trace?.("neon_account_search_response", {
          endpoint: "/accounts/search",
          field,
          operator,
          rawJsonRedacted: redactedJson(result),
          rowCount: rows.length,
          rowsWithAccountIds: rowsWithIds.length,
          accountIds: rowsWithIds.map(extractAccountId)
        });
        if (rowsWithIds.length > 0) return rowsWithIds;
      } catch (error) {
        lastError = error;
        logDependencyFailure(`account_search_by_${field}_${operator}`, error);
        trace?.("neon_account_search_error", {
          endpoint: "/accounts/search",
          field,
          operator,
          message: safeError(error)
        });
        if (!(error instanceof NeonApiError) || ![400, 404].includes(error.status)) throw error;
      }
    }
  }
  if (lastError) {
    trace?.("neon_account_search_exhausted", { lastError: safeError(lastError) });
  }
  return [];
}

export function resolveAccountMatch(accounts: Json[], firstName?: string, lastName?: string) {
  if (accounts.length === 0) return { status: "none" as const, neonAccountId: null };
  if (accounts.length === 1) return { status: "matched" as const, neonAccountId: extractAccountId(accounts[0]) };

  const normalizedFirst = lower(firstName);
  const normalizedLast = lower(lastName);
  if (normalizedFirst && normalizedLast) {
    const sameName = accounts.filter((row) =>
      lower(row.firstName || row["First Name"]) === normalizedFirst &&
      lower(row.lastName || row["Last Name"]) === normalizedLast
    );
    if (sameName.length === 1) return { status: "matched" as const, neonAccountId: extractAccountId(sameName[0]) };
  }

  return { status: "ambiguous" as const, neonAccountId: null };
}

export async function getMemberships(accountId: string, trace?: NeonLookupTrace): Promise<Json[]> {
  const result = await neonFetch(`/accounts/${encodeURIComponent(accountId)}/memberships`, { method: "GET" }, "account_memberships");
  const rows = extractRows(result);
  trace?.("neon_membership_lookup_response", {
    endpoint: `/accounts/${encodeURIComponent(accountId)}/memberships`,
    method: "GET",
    rawJsonRedacted: redactedJson(result),
    membershipCount: rows.length,
    rawMembershipStatuses: rows.map(membershipStatus),
    rawMembershipLevels: rows.map(membershipLevel)
  });
  return rows;
}

function firstString(record: Json, keys: string[]): string {
  for (const key of keys) {
    const value = nestedString(record[key]);
    if (value) return value;
  }
  return "";
}

function membershipStatus(membership: Json): string {
  return firstString(membership, [
    "status",
    "membershipStatus",
    "currentMembershipStatus",
    "statusName",
    "membershipStatusName",
    "termStatus"
  ]);
}

function membershipLevel(membership: Json): string {
  return firstString(membership, [
    "level",
    "membershipLevel",
    "membershipLevelName",
    "levelName",
    "membershipName",
    "termLevel"
  ]);
}

function dateString(membership: Json, keys: string[]): string | null {
  for (const key of keys) {
    const value = nestedString(membership[key]);
    if (value) return value;
  }
  return null;
}

function membershipStartAt(membership: Json): string | null {
  return dateString(membership, [
    "startsAt",
    "startAt",
    "startDate",
    "membershipStartDate",
    "membership_start_date",
    "termStartDate",
    "joinDate",
    "joinedDate",
    "validFrom",
    "dateFrom"
  ]);
}

function membershipEndAt(membership: Json): string | null {
  return dateString(membership, [
    "expiresAt",
    "expirationDate",
    "expireDate",
    "expiryDate",
    "endAt",
    "endDate",
    "membershipExpirationDate",
    "membership_expiration_date",
    "membershipEndDate",
    "termEndDate",
    "validThrough",
    "dateTo"
  ]);
}

function parseDateMillis(value: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isoDate(value: string | null): string | null {
  const millis = parseDateMillis(value);
  if (millis === null) return null;
  return new Date(millis).toISOString().slice(0, 10);
}

export function pickMembershipSummary(memberships: Json[]) {
  const first = memberships[0] || {};
  const active = memberships.find(isEligibleMembership);
  const selected = active || first;
  return {
    membershipStatus: membershipStatus(selected) || (active ? "Active" : null),
    membershipLevel: membershipLevel(selected) || null,
    membershipStartAt: isoDate(membershipStartAt(selected)),
    membershipEndAt: isoDate(membershipEndAt(selected))
  };
}

export function isEligibleMembership(membership: Json): boolean {
  const eligibleLevels = (Deno.env.get("ELIGIBLE_MEMBERSHIP_LEVELS") || "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
  const eligibleStatuses = (Deno.env.get("ELIGIBLE_MEMBERSHIP_STATUSES") || "active,current").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
  const active = membership.isActive === true || membership.primaryActiveMembership === true;
  const level = membershipLevel(membership).toLowerCase();
  const status = membershipStatus(membership).toLowerCase();
  const inactiveStatus = ["expired", "inactive", "lapsed", "cancel", "canceled", "cancelled", "terminated", "suspended"].some((item) =>
    status.includes(item)
  );
  const startMillis = parseDateMillis(membershipStartAt(membership));
  const endMillis = parseDateMillis(membershipEndAt(membership));
  const now = Date.now();
  const levelOk = eligibleLevels.length === 0 || eligibleLevels.includes(level);
  const dateOk = (startMillis === null || startMillis <= now) && (endMillis === null || endMillis >= now);
  if (active) return !inactiveStatus && dateOk;

  const statusOk = !inactiveStatus && eligibleStatuses.some((item) => status.includes(item));
  return levelOk && statusOk && dateOk;
}

export function hasEligibleMembership(memberships: Json[]): boolean {
  return memberships.some(isEligibleMembership);
}

type HubProfileRecord = {
  id: string;
  email?: string | null;
  neon_account_id?: string | null;
  member_status?: string | null;
  membership_level?: string | null;
  membership_start_date?: string | null;
  membership_end_date?: string | null;
  membership_last_synced_at?: string | null;
  membership_access_state?: string | null;
};

const HUB_PROFILE_FIELDS = [
  "id",
  "email",
  "neon_account_id",
  "member_status",
  "membership_level",
  "membership_start_date",
  "membership_end_date",
  "membership_last_synced_at",
  "membership_access_state"
].join(",");

async function profileById(userId: string): Promise<HubProfileRecord | null> {
  const rows = await supabaseRows<HubProfileRecord>(
    `profiles?select=${HUB_PROFILE_FIELDS}&id=eq.${encodeURIComponent(userId)}&limit=1`,
    "profile_lookup_by_auth_user_id"
  );
  return rows[0]?.id ? rows[0] : null;
}

async function profileByEmail(email: string): Promise<HubProfileRecord | null> {
  const rows = await supabaseRows<HubProfileRecord>(
    `profiles?select=${HUB_PROFILE_FIELDS}&email=eq.${encodeURIComponent(email)}&limit=1`,
    "profile_lookup_by_email"
  );
  return rows[0]?.id ? rows[0] : null;
}

async function profileByNeonAccountId(accountId: string): Promise<HubProfileRecord | null> {
  const rows = await supabaseRows<HubProfileRecord>(
    `profiles?select=${HUB_PROFILE_FIELDS}&neon_account_id=eq.${encodeURIComponent(accountId)}&limit=1`,
    "profile_lookup_by_neon_account_id"
  );
  return rows[0]?.id ? rows[0] : null;
}

async function syncHubProfileMembership(args: {
  profile: HubProfileRecord;
  accountId: string;
  summary: ReturnType<typeof pickMembershipSummary>;
  isActive: boolean;
}) {
  const currentStatus = lower(args.profile.member_status);
  const protectedStatuses = new Set(["team", "admin", "staff", "moderator"]);
  const now = new Date().toISOString();
  const legacyBody: Json = {
    neon_account_id: args.accountId,
    updated_at: now
  };
  const body: Json = {
    ...legacyBody,
    membership_level: args.summary.membershipLevel,
    membership_start_date: args.summary.membershipStartAt,
    membership_end_date: args.summary.membershipEndAt,
    membership_last_synced_at: now,
    membership_access_state: args.isActive
      ? "active"
      : args.summary.membershipEndAt
      ? "expired"
      : "inactive",
    updated_at: now
  };
  if (args.isActive) {
    body.account_status = "active";
    body.membership_pending_started_at = null;
    body.membership_grace_expires_at = null;
    body.membership_reminder_sent_at = null;
    body.membership_deactivated_at = null;
    body.membership_deactivation_reason = null;
    body.membership_status = "active";
    body.membership_grace_started_at = null;
    body.membership_deadline_at = null;
    body.deletion_scheduled_at = null;
    body.deleted_at = null;
  }
  if (!protectedStatuses.has(currentStatus)) {
    legacyBody.member_status = args.isActive
      ? "active"
      : args.summary.membershipEndAt
      ? "expired"
      : "inactive";
    body.member_status = args.isActive
      ? "active"
      : args.summary.membershipEndAt
      ? "expired"
      : "inactive";
  }
  const res = await supabaseFetch(`profiles?id=eq.${encodeURIComponent(args.profile.id)}`, {
    method: "PATCH",
    body: JSON.stringify(body)
  });
  try {
    await assertSupabaseOk(res, "profile_membership_sync_update");
  } catch (error) {
    if (
      error instanceof SupabaseRestError &&
      /membership_(level|start_date|end_date|last_synced_at|access_state)|column/i.test(error.message)
    ) {
      const legacyRes = await supabaseFetch(`profiles?id=eq.${encodeURIComponent(args.profile.id)}`, {
        method: "PATCH",
        body: JSON.stringify(legacyBody)
      });
      await assertSupabaseOk(legacyRes, "profile_membership_legacy_sync_update");
      return;
    }
    throw error;
  }
}

async function syncHubProfileResolution(args: {
  profile: HubProfileRecord;
  accessState: "not_found" | "manual_review" | "sync_error";
}) {
  const currentStatus = lower(args.profile.member_status);
  const protectedStatuses = new Set(["team", "admin", "staff", "moderator"]);
  const now = new Date().toISOString();
  const body: Json = {
    membership_access_state: args.accessState,
    membership_last_synced_at: now,
    updated_at: now
  };
  if (!protectedStatuses.has(currentStatus)) {
    body.member_status = args.accessState === "manual_review" ? "pending_review" : "inactive";
  }
  const res = await supabaseFetch(`profiles?id=eq.${encodeURIComponent(args.profile.id)}`, {
    method: "PATCH",
    body: JSON.stringify(body)
  });
  try {
    await assertSupabaseOk(res, "profile_membership_resolution_update");
  } catch (error) {
    if (error instanceof SupabaseRestError && /membership_(last_synced_at|access_state)|column/i.test(error.message)) {
      return;
    }
    throw error;
  }
}

async function upsertMembershipAccess(args: {
  email: string;
  accountId: string;
  profile: HubProfileRecord | null;
  authenticatedUserId?: string;
  summary: ReturnType<typeof pickMembershipSummary>;
  isActive: boolean;
}) {
  const body = {
    user_id: args.profile?.id || args.authenticatedUserId || null,
    neon_account_id: args.accountId,
    normalized_email: args.email,
    is_active: args.isActive,
    access_state: args.isActive
      ? "active"
      : args.summary.membershipEndAt
      ? "expired"
      : "inactive",
    membership_level: args.summary.membershipLevel,
    membership_status: args.summary.membershipStatus,
    starts_at: args.summary.membershipStartAt,
    expires_at: args.summary.membershipEndAt,
    source: "neon",
    last_verified_at: new Date().toISOString()
  };
  const res = await supabaseFetch("membership_access?on_conflict=neon_account_id", {
    method: "POST",
    headers: { "Prefer": "resolution=merge-duplicates" },
    body: JSON.stringify(body)
  });
  try {
    await assertSupabaseOk(res, "membership_access_upsert");
  } catch (error) {
    if (error instanceof SupabaseRestError && /access_state|column/i.test(error.message)) {
      const { access_state: _accessState, ...legacyBody } = body;
      const legacyRes = await supabaseFetch("membership_access?on_conflict=neon_account_id", {
        method: "POST",
        headers: { "Prefer": "resolution=merge-duplicates" },
        body: JSON.stringify(legacyBody)
      });
      await assertSupabaseOk(legacyRes, "membership_access_legacy_upsert");
      return;
    }
    throw error;
  }
}

export async function existingHubAccess(
  email: string,
  accountId: string,
  summary?: ReturnType<typeof pickMembershipSummary>,
  traceId?: string,
  authenticatedUserId?: string,
  suppressTrace = false
) {
  const accountRows = await supabaseRows(
    `membership_access?select=*&neon_account_id=eq.${encodeURIComponent(accountId)}&limit=1`,
    "membership_access_lookup_by_neon_account_id"
  );
  membershipTrace(traceId || "unknown", "membership_access_lookup_by_neon_account_id", {
    found: Boolean(accountRows[0]),
    linkedUserId: Boolean(accountRows[0]?.user_id),
    isActive: Boolean(accountRows[0]?.is_active)
  }, suppressTrace);
  if (
    accountRows[0]?.user_id &&
    accountRows[0]?.is_active &&
    (!authenticatedUserId || accountRows[0].user_id === authenticatedUserId)
  ) {
    return accountRows[0];
  }

  const emailRows = await supabaseRows(
    `membership_access?select=*&normalized_email=eq.${encodeURIComponent(email)}&limit=1`,
    "membership_access_lookup_by_email"
  );
  membershipTrace(traceId || "unknown", "membership_access_lookup_by_email", {
    found: Boolean(emailRows[0]),
    linkedUserId: Boolean(emailRows[0]?.user_id),
    isActive: Boolean(emailRows[0]?.is_active)
  }, suppressTrace);
  if (
    emailRows[0]?.user_id &&
    emailRows[0]?.is_active &&
    (!authenticatedUserId || emailRows[0].user_id === authenticatedUserId)
  ) {
    return emailRows[0];
  }

  const profile = authenticatedUserId
    ? await profileById(authenticatedUserId) || await profileByNeonAccountId(accountId) || await profileByEmail(email)
    : await profileByNeonAccountId(accountId) || await profileByEmail(email);
  membershipTrace(traceId || "unknown", "hub_profile_lookup_for_linking", {
    found: Boolean(profile),
    matchedAuthenticatedUser: Boolean(authenticatedUserId && profile?.id === authenticatedUserId),
    profileHasNeonAccountId: Boolean(profile?.neon_account_id),
    memberStatus: profile?.member_status || null
  }, suppressTrace);
  if (!profile) {
    if (summary) {
      await upsertMembershipAccess({ email, accountId, profile: null, authenticatedUserId, summary, isActive: true });
      membershipTrace(traceId || "unknown", "membership_access_upsert", {
        succeeded: true,
        linkedUserId: false,
        isActive: true
      }, suppressTrace);
    }
    return null;
  }

  if (summary) {
    await syncHubProfileMembership({ profile, accountId, summary, isActive: true });
  }
  membershipTrace(traceId || "unknown", "profile_membership_sync_update", {
    succeeded: true,
    profileId: profile.id,
    neonAccountId: accountId
  }, suppressTrace);
  if (summary) {
    await upsertMembershipAccess({ email, accountId, profile, authenticatedUserId, summary, isActive: true });
    membershipTrace(traceId || "unknown", "membership_access_upsert", {
      succeeded: true,
      linkedUserId: true,
      isActive: true
    }, suppressTrace);
  }
  return { user_id: profile.id, is_active: true, neon_account_id: accountId, normalized_email: email };
}

export async function existingHubProfile(email: string) {
  return profileByEmail(email);
}

function configuredCacheMs(): number {
  const hours = Number(Deno.env.get("MEMBERSHIP_LOOKUP_CACHE_HOURS") || 6);
  if (!Number.isFinite(hours) || hours <= 0) return 0;
  return hours * 60 * 60 * 1000;
}

function configuredNegativeCacheMs(): number {
  const minutes = Number(Deno.env.get("MEMBERSHIP_LOOKUP_NEGATIVE_CACHE_MINUTES") || 30);
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  return minutes * 60 * 1000;
}

function freshAgeSeconds(value: unknown, maxAgeMs = configuredCacheMs()): number | null {
  if (maxAgeMs <= 0) return null;
  const timestamp = Date.parse(String(value || ""));
  if (!Number.isFinite(timestamp)) return null;
  const ageMs = Date.now() - timestamp;
  if (ageMs < 0 || ageMs > maxAgeMs) return null;
  return Math.max(0, Math.round(ageMs / 1000));
}

function cachedSummaryFromAccess(row: Json) {
  return {
    membershipStatus: nestedString(row.membership_status) || null,
    membershipLevel: nestedString(row.membership_level) || null,
    membershipStartAt: isoDate(nestedString(row.starts_at)),
    membershipEndAt: isoDate(nestedString(row.expires_at))
  };
}

function cachedSummaryFromProfile(profile: HubProfileRecord) {
  return {
    membershipStatus: profile.member_status || null,
    membershipLevel: profile.membership_level || null,
    membershipStartAt: isoDate(profile.membership_start_date || null),
    membershipEndAt: isoDate(profile.membership_end_date || null)
  };
}

function cachedOutcome(args: {
  email: string;
  neonAccountId: string | null;
  isActive: boolean;
  hasHubUser: boolean;
  summary: ReturnType<typeof cachedSummaryFromAccess>;
  cacheAgeSeconds: number;
}): MembershipCheckResult {
  const hasNeon = Boolean(args.neonAccountId);
  if (args.isActive) {
    return {
      matched: true,
      isActiveMember: true,
      neonAccountId: args.neonAccountId,
      membershipStatus: args.summary.membershipStatus || "Active",
      membershipLevel: args.summary.membershipLevel,
      membershipStartAt: args.summary.membershipStartAt,
      membershipEndAt: args.summary.membershipEndAt,
      hubAccess: args.hasHubUser ? "allowed" : "invite_required",
      outcome: args.hasHubUser ? "active_member_existing_hub_user" : "active_member_needs_hub_invite",
      publicState: args.hasHubUser ? "hub_user_active_member" : "neon_member_needs_hub_activation",
      hubUserLinked: args.hasHubUser,
      requiresManualReview: false,
      lookupSource: "local_cache",
      cacheAgeSeconds: args.cacheAgeSeconds
    };
  }
  return {
    matched: hasNeon,
    isActiveMember: false,
    neonAccountId: args.neonAccountId,
    membershipStatus: args.summary.membershipStatus,
    membershipLevel: args.summary.membershipLevel,
    membershipStartAt: args.summary.membershipStartAt,
    membershipEndAt: args.summary.membershipEndAt,
    hubAccess: "membership_required",
    outcome: args.summary.membershipEndAt ? "inactive_or_expired_member" : "nonmember",
    publicState: args.summary.membershipEndAt ? "expired_member" : args.hasHubUser ? "hub_user_no_active_membership" : "existing_constituent_no_membership",
    hubUserLinked: args.hasHubUser,
    requiresManualReview: false,
    lookupSource: "local_cache",
    cacheAgeSeconds: args.cacheAgeSeconds
  };
}

async function cachedMembershipByEmail(email: string, profile: HubProfileRecord | null, authenticatedUserId?: string, trace?: NeonLookupTrace): Promise<MembershipCheckResult | null> {
  const profileAge = profile ? freshAgeSeconds(profile.membership_last_synced_at) : null;
  if (profile && profile.neon_account_id && profileAge !== null) {
    const accessState = lower(profile.membership_access_state || profile.member_status);
    trace?.("local_membership_profile_cache_hit", {
      cacheAgeSeconds: profileAge,
      isActive: accessState === "active",
      hasHubUser: true
    });
    return cachedOutcome({
      email,
      neonAccountId: profile.neon_account_id,
      isActive: accessState === "active",
      hasHubUser: true,
      summary: cachedSummaryFromProfile(profile),
      cacheAgeSeconds: profileAge
    });
  }

  const rows = await supabaseRows<Json>(
    `membership_access?select=*&normalized_email=eq.${encodeURIComponent(email)}&order=last_verified_at.desc&limit=1`,
    "membership_access_cache_lookup_by_email"
  );
  const row = rows[0];
  const accessAge = row ? freshAgeSeconds(row.last_verified_at) : null;
  if (row && row.neon_account_id && accessAge !== null) {
    const rowUserId = nestedString(row.user_id) || null;
    const hasHubUser = Boolean(rowUserId && (!authenticatedUserId || rowUserId === authenticatedUserId));
    trace?.("local_membership_access_cache_hit", {
      cacheAgeSeconds: accessAge,
      isActive: Boolean(row.is_active),
      hasHubUser
    });
    return cachedOutcome({
      email,
      neonAccountId: nestedString(row.neon_account_id),
      isActive: Boolean(row.is_active),
      hasHubUser,
      summary: cachedSummaryFromAccess(row),
      cacheAgeSeconds: accessAge
    });
  }

  trace?.("local_membership_cache_miss", {
    profileFound: Boolean(profile),
    membershipAccessFound: Boolean(row),
    profileAgeSeconds: profileAge,
    accessAgeSeconds: accessAge
  });
  return null;
}

async function cachedLookupByEmail(email: string, trace?: NeonLookupTrace): Promise<MembershipCheckResult | null> {
  const rows = await supabaseRows<Json>(
    `membership_lookup_cache?select=*&normalized_email=eq.${encodeURIComponent(email)}&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&limit=1`,
    "membership_lookup_cache_lookup_by_email"
  ).catch((error) => {
    logDependencyFailure("membership_lookup_cache_lookup_by_email", error);
    return [];
  });
  const row = rows[0];
  if (!row) return null;
  const age = freshAgeSeconds(row.last_verified_at, Math.max(configuredCacheMs(), configuredNegativeCacheMs()));
  trace?.("membership_lookup_cache_hit", {
    cacheAgeSeconds: age,
    outcome: row.outcome,
    matched: row.matched
  });
  return {
    matched: Boolean(row.matched),
    isActiveMember: Boolean(row.is_active_member),
    neonAccountId: nestedString(row.neon_account_id) || null,
    membershipStatus: nestedString(row.membership_status) || null,
    membershipLevel: nestedString(row.membership_level) || null,
    membershipStartAt: isoDate(nestedString(row.membership_start_at)),
    membershipEndAt: isoDate(nestedString(row.membership_end_at)),
    hubAccess: (nestedString(row.hub_access) as HubAccess) || "membership_required",
    outcome: (nestedString(row.outcome) as MembershipCheckOutcome) || "nonmember",
    publicState: (nestedString(row.public_state) as PublicIdentityState) || "new_person",
    hubUserLinked: Boolean(row.hub_user_linked),
    requiresManualReview: Boolean(row.requires_manual_review),
    lookupSource: "local_cache",
    cacheAgeSeconds: age || undefined
  };
}

async function rememberLookup(email: string, result: MembershipCheckResult, trace?: NeonLookupTrace) {
  const ttlMs = result.matched ? configuredCacheMs() : configuredNegativeCacheMs();
  if (ttlMs <= 0 || result.outcome === "lookup_failed") return;
  const now = new Date();
  const body = {
    normalized_email: email,
    outcome: result.outcome,
    public_state: result.publicState,
    matched: result.matched,
    is_active_member: result.isActiveMember,
    neon_account_id: result.neonAccountId,
    membership_status: result.membershipStatus,
    membership_level: result.membershipLevel,
    membership_start_at: result.membershipStartAt,
    membership_end_at: result.membershipEndAt,
    hub_access: result.hubAccess,
    hub_user_linked: result.hubUserLinked,
    requires_manual_review: result.requiresManualReview,
    source: result.lookupSource || "neon_live",
    last_verified_at: now.toISOString(),
    expires_at: new Date(now.getTime() + ttlMs).toISOString(),
    metadata: {
      cache_ttl_seconds: Math.round(ttlMs / 1000)
    }
  };
  const res = await supabaseFetch("membership_lookup_cache?on_conflict=normalized_email", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates" },
    body: JSON.stringify(body)
  }).catch((error) => {
    logDependencyFailure("membership_lookup_cache_upsert", error);
    return null;
  });
  if (!res) return;
  if (!res.ok) {
    logDependencyFailure("membership_lookup_cache_upsert", new SupabaseRestError("membership_lookup_cache_upsert", res.status, await res.text().catch(() => "")));
    return;
  }
  trace?.("membership_lookup_cache_upsert", {
    ttlSeconds: Math.round(ttlMs / 1000),
    outcome: result.outcome,
    matched: result.matched
  });
}

export async function isRetiredHubIdentity(email: string, neonAccountId?: string): Promise<boolean> {
  const response = await supabaseFetch("rpc/is_retired_hub_identity", {
    method: "POST",
    body: JSON.stringify({ p_email: email || null, p_neon_id: neonAccountId || null }),
  });
  if (!response.ok) throw new Error("Hub identity availability could not be verified.");
  return await response.json() === true;
}

function retiredMembershipDecision(): MembershipCheckResult {
  return {
    matched: false,
    isActiveMember: false,
    neonAccountId: null,
    membershipStatus: null,
    membershipLevel: null,
    membershipStartAt: null,
    membershipEndAt: null,
    hubAccess: "manual_review",
    outcome: "ambiguous_account",
    publicState: "ambiguous_match",
    hubUserLinked: false,
    requiresManualReview: true,
    reason: "This Hub identity requires membership support.",
    lookupSource: "validation",
  };
}

export async function resolveMembership(input: MembershipLookupInput): Promise<MembershipCheckResult> {
  const traceId = crypto.randomUUID();
  const suppressTrace = Boolean(input.suppressTrace);
  const trace = (step: string, detail: MembershipTraceDetail = {}) => {
    membershipTrace(traceId, step, detail, suppressTrace);
    input.traceCollector?.(step, { traceId, ...detail });
  };
  const email = normalizeEmail(input.authenticatedEmail || input.email);
  const firstName = sanitizeText(input.firstName, 120);
  const lastName = sanitizeText(input.lastName, 120);
  const suppliedAccountId = sanitizeText(input.neonAccountId, 80);
  const authenticatedUserId = sanitizeText(input.authenticatedUserId, 80);
  const bypassCache = Boolean(input.bypassCache);

  trace("email_normalization", {
    receivedEmail: redactEmail(sanitizeText(input.email, 320)),
    normalizedEmail: redactEmail(email),
    hasFirstName: Boolean(firstName),
    hasLastName: Boolean(lastName),
    hasSuppliedNeonAccountId: Boolean(suppliedAccountId),
    hasAuthenticatedUser: Boolean(authenticatedUserId)
  });

  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    trace("final_decision", {
      outcome: "lookup_failed",
      hubAccess: "unknown",
      reason: "invalid_email"
    });
    return {
      matched: false,
      isActiveMember: false,
      neonAccountId: null,
      membershipStatus: null,
      membershipLevel: null,
      membershipStartAt: null,
      membershipEndAt: null,
      hubAccess: "unknown",
      outcome: "lookup_failed",
      publicState: "lookup_unavailable",
      hubUserLinked: false,
      requiresManualReview: false,
      reason: "A valid email is required.",
      lookupSource: "validation"
    };
  }

  try {
    if (await isRetiredHubIdentity(email, suppliedAccountId)) return retiredMembershipDecision();
    let hubProfile = null;
    try {
      hubProfile = authenticatedUserId
        ? await profileById(authenticatedUserId) || await existingHubProfile(email)
        : await existingHubProfile(email);
      trace(authenticatedUserId ? "hub_profile_lookup_by_auth_user_id_or_email" : "hub_profile_lookup_by_email", {
        found: Boolean(hubProfile),
        matchedAuthenticatedUser: Boolean(authenticatedUserId && hubProfile?.id === authenticatedUserId),
        profileHasNeonAccountId: Boolean(hubProfile?.neon_account_id),
        memberStatus: hubProfile?.member_status || null,
        membershipLastSyncedAt: hubProfile?.membership_last_synced_at || null
      });
    } catch (error) {
      logDependencyFailure("hub_profile_lookup", error);
      throw error;
    }

    if (!bypassCache) {
      const cached = await cachedMembershipByEmail(email, hubProfile, authenticatedUserId || undefined, trace);
      if (cached) {
        trace("final_decision", {
          outcome: cached.outcome,
          hubAccess: cached.hubAccess,
          source: "local_cache",
          cacheAgeSeconds: cached.cacheAgeSeconds
        });
        return cached;
      }

      const cachedLookup = await cachedLookupByEmail(email, trace);
      if (cachedLookup) {
        trace("final_decision", {
          outcome: cachedLookup.outcome,
          hubAccess: cachedLookup.hubAccess,
          source: "local_cache",
          cacheAgeSeconds: cachedLookup.cacheAgeSeconds
        });
        return cachedLookup;
      }
    } else {
      trace("local_membership_cache_bypassed", {
        reason: "fresh_lookup_required"
      });
    }

    const rememberAndReturn = async (decision: MembershipCheckResult) => {
      await rememberLookup(email, decision, trace);
      return decision;
    };

    let neonAccountId = suppliedAccountId;
    if (!neonAccountId) {
      let accounts: Json[] = [];
      try {
        accounts = await findNeonAccountsByEmail(email, trace);
        trace("neon_constituent_lookup", {
          found: accounts.length > 0,
          matchCount: accounts.length,
          accountIds: suppressTrace ? undefined : accounts.map(extractAccountId).filter(Boolean)
        });
      } catch (error) {
        logDependencyFailure("neon_account_search", error);
        throw error;
      }
      const match = resolveAccountMatch(accounts, firstName, lastName);
      trace("neon_constituent_match", {
        status: match.status,
        neonAccountId: suppressTrace ? undefined : match.neonAccountId
      });
      if (match.status === "none") {
        let databaseWriteFailed = false;
        if (hubProfile) {
          try {
            await syncHubProfileResolution({ profile: hubProfile, accessState: "not_found" });
          } catch (error) {
            databaseWriteFailed = true;
            logDependencyFailure("profile_membership_not_found_update", error);
          }
        }
        trace("final_decision", {
          outcome: "nonmember",
          hubAccess: "membership_required",
          reason: "no_neon_constituent_found",
          liveLookupCompleted: true,
          databaseWriteFailed
        });
        return await rememberAndReturn({
          matched: false,
          isActiveMember: false,
          neonAccountId: null,
          membershipStatus: null,
          membershipLevel: null,
          membershipStartAt: null,
          membershipEndAt: null,
          hubAccess: "membership_required",
          outcome: "nonmember",
          publicState: hubProfile ? "hub_user_no_active_membership" : "new_person",
          hubUserLinked: Boolean(hubProfile),
          requiresManualReview: false,
          databaseWriteFailed,
          lookupSource: "neon_live"
        });
      }
      if (match.status === "ambiguous") {
        let databaseWriteFailed = false;
        if (hubProfile) {
          try {
            await syncHubProfileResolution({ profile: hubProfile, accessState: "manual_review" });
          } catch (error) {
            databaseWriteFailed = true;
            logDependencyFailure("profile_membership_manual_review_update", error);
          }
        }
        trace("final_decision", {
          outcome: "ambiguous_account",
          hubAccess: "manual_review",
          reason: "multiple_neon_constituents_found",
          liveLookupCompleted: true,
          databaseWriteFailed
        });
        return await rememberAndReturn({
          matched: true,
          isActiveMember: false,
          neonAccountId: null,
          membershipStatus: null,
          membershipLevel: null,
          membershipStartAt: null,
          membershipEndAt: null,
          hubAccess: "manual_review",
          outcome: "ambiguous_account",
          publicState: "ambiguous_match",
          hubUserLinked: Boolean(hubProfile),
          requiresManualReview: true,
          databaseWriteFailed,
          reason: "Multiple Neon accounts matched the submitted email.",
          lookupSource: "neon_live"
        });
      }
      neonAccountId = match.neonAccountId || "";
    }

    if (!neonAccountId) throw new Error("Neon account could not be resolved.");
    if (!suppliedAccountId && await isRetiredHubIdentity("", neonAccountId)) return retiredMembershipDecision();

    let memberships: Json[] = [];
    try {
      memberships = await getMemberships(neonAccountId, suppressTrace ? undefined : trace);
      trace("neon_membership_lookup", {
        neonAccountId: suppressTrace ? undefined : neonAccountId,
        membershipCount: memberships.length,
        rawMembershipStatuses: memberships.map(membershipStatus),
        rawMembershipLevels: memberships.map(membershipLevel)
      });
    } catch (error) {
      logDependencyFailure("neon_membership_lookup", error);
      throw error;
    }
    const isActiveMember = hasEligibleMembership(memberships);
    const summary = pickMembershipSummary(memberships);
    trace("eligibility_evaluation", {
      isActiveMember,
      membershipStatus: summary.membershipStatus,
      membershipLevel: summary.membershipLevel,
      membershipStartAt: summary.membershipStartAt,
      membershipEndAt: summary.membershipEndAt,
      eligibleMembershipCount: memberships.filter(isEligibleMembership).length
    });
    if (!isActiveMember) {
      let databaseWriteFailed = false;
      try {
        if (hubProfile) {
          await syncHubProfileMembership({ profile: hubProfile, accountId: neonAccountId, summary, isActive: false });
          trace("profile_membership_sync_update", {
            succeeded: true,
            profileId: hubProfile.id,
            isActive: false
          });
        }
        await upsertMembershipAccess({ email, accountId: neonAccountId, profile: hubProfile, authenticatedUserId: authenticatedUserId || undefined, summary, isActive: false });
        trace("membership_access_upsert", {
          succeeded: true,
          linkedUserId: Boolean(hubProfile),
          isActive: false
        });
      } catch (error) {
        databaseWriteFailed = true;
        logDependencyFailure("membership_access_cache_update", error);
        trace("membership_access_upsert", {
          succeeded: false,
          isActive: false,
          error: safeError(error)
        });
      }
      trace("final_decision", {
        outcome: memberships.length > 0 ? "inactive_or_expired_member" : "nonmember",
        hubAccess: "membership_required",
        liveLookupCompleted: true,
        databaseWriteFailed
      });
      return await rememberAndReturn({
        matched: true,
        isActiveMember: false,
        neonAccountId,
        membershipStatus: summary.membershipStatus,
        membershipLevel: summary.membershipLevel,
        membershipStartAt: summary.membershipStartAt,
        membershipEndAt: summary.membershipEndAt,
        hubAccess: "membership_required",
        outcome: memberships.length > 0 ? "inactive_or_expired_member" : "nonmember",
        publicState: memberships.length > 0 ? "expired_member" : hubProfile ? "hub_user_no_active_membership" : "existing_constituent_no_membership",
        hubUserLinked: Boolean(hubProfile),
        requiresManualReview: false,
        databaseWriteFailed,
        lookupSource: "neon_live"
      });
    }

    let hubAccess = null;
    try {
      hubAccess = await existingHubAccess(email, neonAccountId, summary, traceId, authenticatedUserId || undefined, suppressTrace);
    } catch (error) {
      logDependencyFailure("hub_access_lookup", error);
      throw error;
    }
    trace("final_decision", {
      outcome: hubAccess ? "active_member_existing_hub_user" : "active_member_needs_hub_invite",
      hubAccess: hubAccess ? "allowed" : "invite_required",
      liveLookupCompleted: true,
      hubUserLinked: Boolean(hubAccess || hubProfile)
    });
    return await rememberAndReturn({
      matched: true,
      isActiveMember: true,
      neonAccountId,
      membershipStatus: summary.membershipStatus || "Active",
      membershipLevel: summary.membershipLevel,
      membershipStartAt: summary.membershipStartAt,
      membershipEndAt: summary.membershipEndAt,
      hubAccess: hubAccess ? "allowed" : "invite_required",
      outcome: hubAccess ? "active_member_existing_hub_user" : "active_member_needs_hub_invite",
      publicState: hubAccess ? "hub_user_active_member" : "neon_member_needs_hub_activation",
      hubUserLinked: Boolean(hubAccess || hubProfile),
      requiresManualReview: false,
      lookupSource: "neon_live"
    });
  } catch (error) {
    console.error("neon-membership-resolver", safeError(error));
    const reason = error instanceof NeonApiError
      ? `Neon CRM ${error.operation} returned HTTP ${error.status}.`
      : error instanceof SupabaseRestError
      ? `Supabase ${error.operation} returned HTTP ${error.status}.`
      : "Membership lookup failed.";
    trace("final_decision", {
      outcome: "lookup_failed",
      hubAccess: "unknown",
      error: safeError(error)
    });
    return {
      matched: false,
      isActiveMember: false,
      neonAccountId: null,
      membershipStatus: null,
      membershipLevel: null,
      membershipStartAt: null,
      membershipEndAt: null,
      hubAccess: "unknown",
      outcome: "lookup_failed",
      publicState: "lookup_unavailable",
      hubUserLinked: false,
      requiresManualReview: false,
      reason,
      lookupSource: "neon_live"
    };
  }
}
