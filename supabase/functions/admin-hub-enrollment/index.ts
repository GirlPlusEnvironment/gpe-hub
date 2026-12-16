import { assertAllowedOrigin, corsHeaders, jsonResponse } from "../_shared/cors.ts";
import { previewLifecycleEmail, sendLifecycleEmail } from "../_shared/lifecycle-email.ts";
import { getMemberships, hasEligibleMembership, safeError, supabaseFetch } from "../_shared/neon-membership.ts";
import { readJson } from "../_shared/validation.ts";

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (req: Request) => Response | Promise<Response>): void;
};
declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void };

type Json = Record<string, unknown>;
const templateKey = "existing-member-hub-invite";
const hub = "https://members.girlplusenvironment.org";

function variables(subject: string, introduction: string, firstName = "there", completeProfile = false) {
  return {
    subject, introduction, firstName,
    ctaLabel: completeProfile ? "Complete your Hub profile" : "Activate your Hub account",
    activationUrl: completeProfile ? `${hub}/profile` : `${hub}/login?mode=reset`,
  };
}

async function claimOrFinish(action: "claim" | "finish", campaignId: string, actor: string, input: Json = {}) {
  const response = await supabaseFetch("rpc/service_hub_enrollment_delivery", {
    method: "POST",
    body: JSON.stringify({ p_action: action, p_campaign_id: campaignId, p_actor: actor, p_input: input }),
  });
  if (!response.ok) throw new Error("Could not update campaign delivery status.");
  return await response.json() as Json | null;
}

async function queueBatch(campaignId: string, actor: string, authorization: string) {
  for (let index = 0; index < 20; index++) {
    const recipient = await claimOrFinish("claim", campaignId, actor);
    if (!recipient) return;
    const id = String(recipient.id);
    const claimId = recipient.claim_id;
    try {
      // Authenticated caller authorization is checked again by the enrollment RPC.
      const response = await supabaseFetch("rpc/admin_hub_enrollment_status", {
        method: "POST",
        headers: { Authorization: authorization },
        body: JSON.stringify({
          p_eligible_only: true, p_cooldown_days: recipient.cooldown_days, p_limit: 1,
          p_keys: [recipient.participant_key],
        }),
      });
      if (!response.ok) throw new Error("Could not recheck recipient eligibility.");
      const eligibility = await response.json() as { rows: Json[] };
      const member = eligibility.rows[0];
      if (!member || member.email !== recipient.email || member.neon_account_id !== recipient.neon_account_id) {
        await claimOrFinish("finish", campaignId, actor, { id, claimId, status: "skipped", reason: "Eligibility or identity changed before sending." });
        continue;
      }
      const memberships = await getMemberships(String(recipient.neon_account_id));
      if (!hasEligibleMembership(memberships)) {
        await claimOrFinish("finish", campaignId, actor, {
          id, claimId, status: "skipped", reason: "Neon no longer reports an eligible membership.",
        });
        continue;
      }
      const delivery = await sendLifecycleEmail({
        templateKey,
        recipientEmail: String(recipient.email),
        recipientUserId: typeof member.profile_id === "string" ? member.profile_id : null,
        neonAccountId: String(recipient.neon_account_id),
        eventType: "hub_enrollment_invitation", sourceType: "admin_enrollment", sourceId: campaignId,
        idempotencyKey: `hub-enrollment:${id}`, category: "hub_invitation",
        variables: variables(String(recipient.subject), String(recipient.introduction),
          typeof member.first_name === "string" && member.first_name.trim() ? member.first_name : "there",
          member.hub_status === "profile_incomplete" && member.hub_account_status === "confirmed"),
      });
      await claimOrFinish("finish", campaignId, actor, {
        id, claimId, status: delivery.status,
        reason: ["sent", "already_sent"].includes(delivery.status) ? null : delivery.status,
      });
    } catch (error) {
      console.error("admin-hub-enrollment delivery", safeError(error));
      await claimOrFinish("finish", campaignId, actor, { id, claimId, status: "failed", reason: "Delivery could not be confirmed." });
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  try {
    assertAllowedOrigin(origin);
    if (req.method !== "POST") return jsonResponse({ message: "Method not allowed." }, 405, origin);
    const authorization = req.headers.get("authorization") || "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const userResponse = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, {
      headers: { apikey: serviceKey, authorization },
    });
    const actor = userResponse.ok ? await userResponse.json() as { id: string; email?: string } : null;
    if (!actor?.id) return jsonResponse({ message: "Sign in as an administrator." }, 401, origin);
    const admin = await supabaseFetch("rpc/is_admin", { method: "POST", body: JSON.stringify({ check_user_id: actor.id }) });
    if (!admin.ok || await admin.json() !== true) return jsonResponse({ message: "Administrator access required." }, 403, origin);
    const body = await readJson(req, 16000) as Json;
    if (body.action === "process") {
      const campaignId = String(body.campaignId || "");
      if (!/^[a-f0-9-]{36}$/i.test(campaignId)) return jsonResponse({ message: "Invalid campaign." }, 400, origin);
      EdgeRuntime.waitUntil(queueBatch(campaignId, actor.id, authorization).catch((error) => {
        console.error("admin-hub-enrollment batch", safeError(error));
      }));
      return jsonResponse({ status: "processing" }, 202, origin);
    }
    const subject = String(body.subject || "").trim();
    const introduction = String(body.introduction || "").trim();
    if (!subject || subject.length > 200 || /[\r\n]/.test(subject) || !introduction || introduction.length > 3000) {
      return jsonResponse({ message: "Enter a subject and introduction within their character limits." }, 400, origin);
    }
    if (body.action === "preview") {
      return jsonResponse({ html: previewLifecycleEmail(templateKey, variables(subject, introduction, "Alex")) }, 200, origin);
    }
    if (body.action === "test" && body.confirmed === true && actor.email) {
      const result = await sendLifecycleEmail({
        templateKey, recipientEmail: actor.email, eventType: "hub_enrollment_test", sourceType: "admin_enrollment_test",
        idempotencyKey: `hub-enrollment-test:${actor.id}:${String(body.testId || "").slice(0, 45)}`,
        category: "hub_invitation", variables: variables(`[Test] ${subject}`, introduction),
      });
      return jsonResponse({ status: result.status }, result.ok ? 200 : 502, origin);
    }
    return jsonResponse({ message: "Unknown enrollment action." }, 400, origin);
  } catch (error) {
    if (error instanceof Response) return error;
    console.error("admin-hub-enrollment", safeError(error));
    return jsonResponse({ message: "Enrollment request failed." }, 500, origin);
  }
});
