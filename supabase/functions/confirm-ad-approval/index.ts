import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import { isKillswitchActive } from "../_shared/killswitch.mjs"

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
}

interface AuditLogRow {
  id: string
  user_id: string
  ads_campaign_id: string
  approval_token: string | null
  approval_token_used_at: string | null
  approval_expires_at: string | null
  proposed_value: unknown
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

// Canonieke deep-equal check: sorteert object-keys voor de vergelijking, zodat
// key-volgorde in jsonb geen valse mismatch veroorzaakt.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

function deepEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b)
}

function buildProposedValueSnapshot(campaign: AdsCampaignRow) {
  return {
    name: campaign.name,
    objective: campaign.objective,
    lifetime_budget: campaign.lifetime_budget,
    daily_budget: campaign.daily_budget,
    targeting_json: campaign.targeting_json,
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

    const supabaseAdmin: SupabaseClient = createClient(supabaseUrl, supabaseServiceRoleKey)

    const { campaign_id, approval_token, decision, approved_value }: ConfirmAdApprovalRequest = await req.json()

    if (!campaign_id || !approval_token || !decision) {
      return jsonResponse({ error: "campaign_id, approval_token en decision zijn verplicht." }, 400)
    }
    if (!["goedkeuren", "afwijzen"].includes(decision)) {
      return jsonResponse({ error: "decision moet 'goedkeuren' of 'afwijzen' zijn." }, 400)
    }

    // Killswitch: geen nieuwe goedkeuring zolang de noodstop actief is. Afwijzen blijft mogelijk.
    if (decision === "goedkeuren" && (await isKillswitchActive(supabaseAdmin, user.id))) {
      return jsonResponse({ error: "De noodstop is actief. Schakel deze eerst uit om campagnes goed te keuren." }, 423)
    }

    // Stap 1: haal de audit-regel op die dit token uitgaf. Nog niets aanpassen.
    const { data: auditRow, error: auditFetchError } = await supabaseAdmin
      .from("ads_audit_log")
      .select("id, user_id, ads_campaign_id, approval_token, approval_token_used_at, approval_expires_at, proposed_value")
      .eq("approval_token", approval_token)
      .eq("ads_campaign_id", campaign_id)
      .maybeSingle<AuditLogRow>()

    if (auditFetchError) {
      return jsonResponse({ error: "Kon goedkeuringsaanvraag niet ophalen." }, 500)
    }
    if (!auditRow || auditRow.user_id !== user.id) {
      return jsonResponse({ error: "Ongeldig goedkeuringstoken." }, 403)
    }
    if (auditRow.approval_token_used_at !== null) {
      return jsonResponse({ error: "Dit goedkeuringstoken is al gebruikt." }, 409)
    }
    if (!auditRow.approval_expires_at || new Date(auditRow.approval_expires_at).getTime() < Date.now()) {
      return jsonResponse({ error: "Dit goedkeuringstoken is verlopen. Vraag een nieuwe goedkeuring aan." }, 410)
    }

    // Stap 2: campagne moet nog steeds in de juiste status staan en van deze gebruiker zijn.
    const { data: campaign, error: campaignError } = await supabaseAdmin
      .from("ads_campaigns")
      .select("id, user_id, status, name, objective, lifetime_budget, daily_budget, targeting_json")
      .eq("id", campaign_id)
      .eq("user_id", user.id)
      .maybeSingle<AdsCampaignRow>()

    if (campaignError) {
      return jsonResponse({ error: "Kon campagne niet ophalen." }, 500)
    }
    if (!campaign) {
      return jsonResponse({ error: "Campagne niet gevonden." }, 404)
    }
    if (campaign.status !== "wacht_op_goedkeuring") {
      return jsonResponse(
        { error: `Campagne staat op status '${campaign.status}', niet meer in afwachting van goedkeuring.` },
        400,
      )
    }

    // Bij afwijzen: token direct claimen en verbruiken, geen waarde-vergelijking nodig.
    if (decision === "afwijzen") {
      const { data: claimed, error: claimError } = await supabaseAdmin
        .from("ads_audit_log")
        .update({ approval_token_used_at: new Date().toISOString() })
        .eq("id", auditRow.id)
        .is("approval_token_used_at", null)
        .select("id")
        .maybeSingle()

      if (claimError || !claimed) {
        return jsonResponse({ error: "Kon token niet claimen, mogelijk gelijktijdig al gebruikt." }, 409)
      }

      await supabaseAdmin.from("ads_campaigns").update({ status: "voorstel" }).eq("id", campaign.id)

      await supabaseAdmin.from("ads_audit_log").insert({
        user_id: user.id,
        approved_by_user_id: user.id,
        ads_campaign_id: campaign.id,
        action: "afgewezen",
        old_value: buildProposedValueSnapshot(campaign),
        result: "success",
      })

      return jsonResponse({ campaign_id: campaign.id, status: "afgewezen" }, 200)
    }

    // Vanaf hier: decision === 'goedkeuren'
    const currentSnapshot = buildProposedValueSnapshot(campaign)

    if (!approved_value || !deepEqual(approved_value, currentSnapshot)) {
      // De waarden die de gebruiker denkt goed te keuren wijken af van wat er
      // daadwerkelijk voorgesteld is — nooit goedkeuren op basis van gedateerde
      // of gemanipuleerde frontend-data.
      await supabaseAdmin.from("ads_audit_log").insert({
        user_id: user.id,
        approved_by_user_id: user.id,
        ads_campaign_id: campaign.id,
        action: "mislukt",
        proposed_value: currentSnapshot,
        approved_value: approved_value ?? null,
        result: "blocked",
      })
      return jsonResponse(
        { error: "De aangeboden waarden komen niet overeen met het huidige voorstel. Vraag een nieuwe goedkeuring aan." },
        409,
      )
    }

    // Budgetten nogmaals hard checken tegen de campagne zelf (defense in depth,
    // ook al zijn ze hierboven al impliciet gelijk via deepEqual).
    if (approved_value.daily_budget > approved_value.lifetime_budget) {
      return jsonResponse({ error: "daily_budget mag niet hoger zijn dan lifetime_budget." }, 400)
    }

    // Atomisch claimen: voorkomt dat twee gelijktijdige requests met hetzelfde
    // token allebei de campagne goedkeuren.
    const { data: claimed, error: claimError } = await supabaseAdmin
      .from("ads_audit_log")
      .update({ approval_token_used_at: new Date().toISOString() })
      .eq("id", auditRow.id)
      .is("approval_token_used_at", null)
      .select("id")
      .maybeSingle()

    if (claimError || !claimed) {
      return jsonResponse({ error: "Kon token niet claimen, mogelijk gelijktijdig al gebruikt." }, 409)
    }

    const { error: campaignUpdateError } = await supabaseAdmin
      .from("ads_campaigns")
      .update({ status: "goedgekeurd", updated_at: new Date().toISOString() })
      .eq("id", campaign.id)
      .eq("status", "wacht_op_goedkeuring")

    if (campaignUpdateError) {
      return jsonResponse({ error: "Token geclaimd, maar campagnestatus kon niet bijgewerkt worden. Neem contact op." }, 500)
    }

    const { error: finalAuditError } = await supabaseAdmin.from("ads_audit_log").insert({
      user_id: user.id,
      approved_by_user_id: user.id,
      ads_campaign_id: campaign.id,
      action: "goedgekeurd",
      approved_value,
      result: "success",
    })

    if (finalAuditError) {
      console.error(`Kon 'goedgekeurd'-audit-regel niet wegschrijven voor campagne ${campaign.id}:`, finalAuditError)
    }

    return jsonResponse({ campaign_id: campaign.id, status: "goedgekeurd" }, 200)
  } catch (err) {
    return jsonResponse({ error: "Onverwachte fout", details: String(err) }, 500)
  }
})
