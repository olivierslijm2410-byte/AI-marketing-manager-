import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import { isKillswitchBlockMessage } from "../_shared/killswitch.mjs"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

interface ConfirmAdApprovalRequest {
  campaign_id: string
  approval_token: string
  decision: "goedkeuren" | "afwijzen"
  approved_value?: {
    name: string
    objective: string | null
    lifetime_budget: number
    daily_budget: number
    targeting_json: unknown
    website_url: string | null
  }
}

interface AdsCampaignRow {
  id: string
  user_id: string
  status: string
  name: string
  objective: string | null
  lifetime_budget: number
  daily_budget: number
  targeting_json: unknown
  website_url: string | null
}

interface AuditLogRow {
  id: string
  user_id: string
  ads_campaign_id: string
  approval_token_used_at: string | null
  approval_expires_at: string | null
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

// Canonieke vergelijking: sorteert object-keys, zodat key-volgorde in jsonb geen valse mismatch geeft.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

function buildProposedValueSnapshot(campaign: AdsCampaignRow) {
  return {
    name: campaign.name,
    objective: campaign.objective,
    lifetime_budget: campaign.lifetime_budget,
    daily_budget: campaign.daily_budget,
    targeting_json: campaign.targeting_json,
    website_url: campaign.website_url,
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders })
  }

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader) {
      return jsonResponse({ error: "Geen geldige sessie. Log opnieuw in." }, 401)
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!
    const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!

    const supabaseAuthClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    })

    const {
      data: { user },
      error: userError,
    } = await supabaseAuthClient.auth.getUser()

    if (userError || !user) {
      return jsonResponse({ error: "Geen geldige sessie. Log opnieuw in." }, 401)
    }

    const admin: SupabaseClient = createClient(supabaseUrl, supabaseServiceRoleKey)

    const { campaign_id, approval_token, decision, approved_value } = (await req.json().catch(() => ({}))) as Partial<ConfirmAdApprovalRequest>

    if (!campaign_id || !approval_token || !decision) {
      return jsonResponse({ error: "campaign_id, approval_token en decision zijn verplicht." }, 400)
    }
    if (decision !== "goedkeuren" && decision !== "afwijzen") {
      return jsonResponse({ error: "decision moet 'goedkeuren' of 'afwijzen' zijn." }, 400)
    }

    // Stap 1: token ophalen (alleen lezen).
    const { data: auditRow, error: auditFetchError } = await admin
      .from("ads_audit_log")
      .select("id, user_id, ads_campaign_id, approval_token_used_at, approval_expires_at")
      .eq("approval_token", approval_token)
      .eq("ads_campaign_id", campaign_id)
      .maybeSingle<AuditLogRow>()

    if (auditFetchError) return jsonResponse({ error: "Kon goedkeuringsaanvraag niet ophalen." }, 500)
    if (!auditRow || auditRow.user_id !== user.id) return jsonResponse({ error: "Ongeldig goedkeuringstoken." }, 403)
    if (auditRow.approval_token_used_at !== null) return jsonResponse({ error: "Dit goedkeuringstoken is al gebruikt." }, 409)
    if (!auditRow.approval_expires_at || new Date(auditRow.approval_expires_at).getTime() < Date.now()) {
      return jsonResponse({ error: "Dit goedkeuringstoken is verlopen. Vraag een nieuwe goedkeuring aan." }, 410)
    }

    // Stap 2: campagne moet nog in afwachting zijn.
    const { data: campaign, error: campaignError } = await admin
      .from("ads_campaigns")
      .select("id, user_id, status, name, objective, lifetime_budget, daily_budget, targeting_json, website_url")
      .eq("id", campaign_id)
      .eq("user_id", user.id)
      .maybeSingle<AdsCampaignRow>()

    if (campaignError) return jsonResponse({ error: "Kon campagne niet ophalen." }, 500)
    if (!campaign) return jsonResponse({ error: "Campagne niet gevonden." }, 404)
    if (campaign.status !== "wacht_op_goedkeuring") {
      return jsonResponse({ error: "Campagne staat niet (meer) in afwachting van goedkeuring." }, 400)
    }

    const snapshot = buildProposedValueSnapshot(campaign)

    if (decision === "goedkeuren") {
      if (!approved_value || canonicalJson(approved_value) !== canonicalJson(snapshot)) {
        await admin.from("ads_audit_log").insert({
          user_id: user.id,
          approved_by_user_id: user.id,
          ads_campaign_id: campaign.id,
          action: "mislukt",
          proposed_value: snapshot,
          approved_value: approved_value ?? null,
          result: "blocked",
        })
        return jsonResponse({ error: "De aangeboden waarden komen niet overeen met het huidige voorstel. Vraag een nieuwe goedkeuring aan." }, 409)
      }
      if (approved_value.daily_budget > approved_value.lifetime_budget) {
        return jsonResponse({ error: "daily_budget mag niet hoger zijn dan lifetime_budget." }, 400)
      }
    }

    // Stap 3: token ATOMISCH verbruiken. Geen rij bijgewerkt = al gebruikt door een gelijktijdig verzoek.
    const usedAt = new Date().toISOString()
    const { data: claimed, error: claimError } = await admin
      .from("ads_audit_log")
      .update({ approval_token_used_at: usedAt })
      .eq("id", auditRow.id)
      .is("approval_token_used_at", null)
      .select("id")
    if (claimError || !claimed || claimed.length !== 1) {
      return jsonResponse({ error: "Dit goedkeuringstoken is al gebruikt." }, 409)
    }

    if (decision === "afwijzen") {
      const { data: rejected, error: rejectError } = await admin
        .from("ads_campaigns")
        .update({ status: "voorstel", updated_at: new Date().toISOString() })
        .eq("id", campaign.id)
        .eq("user_id", user.id)
        .eq("status", "wacht_op_goedkeuring")
        .select("id")
      if (rejectError || !rejected || rejected.length !== 1) {
        return jsonResponse({ error: "Kon de afwijzing niet vastleggen. Probeer opnieuw." }, 500)
      }
      try {
        await admin.from("ads_audit_log").insert({
          user_id: user.id,
          approved_by_user_id: user.id,
          ads_campaign_id: campaign.id,
          action: "afgewezen",
          old_value: snapshot,
          result: "success",
        })
      } catch {
        console.error("Auditregel voor afwijzing kon niet worden weggeschreven")
      }
      return jsonResponse({ campaign_id: campaign.id, status: "afgewezen" }, 200)
    }

    // Stap 4: activatie via RPC. Vlagcontrole en statuswijziging in één transactie.
    const { error: activateError } = await admin.rpc("ads_claim_activation", {
      p_user_id: user.id,
      p_campaign_id: campaign.id,
      p_from_status: "wacht_op_goedkeuring",
      p_to_status: "goedgekeurd",
    })
    if (activateError) {
      // De activatie is niet gebeurd (de RPC is atomair), dus het token geven we weer vrij.
      // Zo blijft de flow niet vastlopen: na het opheffen van de noodstop kan de gebruiker binnen de geldigheid opnieuw bevestigen.
      const { error: releaseError } = await admin
        .from("ads_audit_log")
        .update({ approval_token_used_at: null })
        .eq("id", auditRow.id)
        .eq("approval_token_used_at", usedAt)
      if (releaseError) console.error("Goedkeuringstoken kon niet worden vrijgegeven")

      if (isKillswitchBlockMessage(activateError.message)) {
        return jsonResponse({ error: "De noodstop is actief. Schakel deze eerst uit en vraag daarna opnieuw goedkeuring aan." }, 423)
      }
      return jsonResponse({ error: "Campagne kon niet worden goedgekeurd. Vraag een nieuwe goedkeuring aan." }, 409)
    }

    try {
      await admin.from("ads_audit_log").insert({
        user_id: user.id,
        approved_by_user_id: user.id,
        ads_campaign_id: campaign.id,
        action: "goedgekeurd",
        approved_value: snapshot,
        result: "success",
      })
    } catch {
      console.error("Auditregel voor goedkeuring kon niet worden weggeschreven")
    }

    return jsonResponse({ campaign_id: campaign.id, status: "goedgekeurd" }, 200)
  } catch {
    console.error("confirm-ad-approval: onverwachte fout")
    return jsonResponse({ error: "Onverwachte fout." }, 500)
  }
})
