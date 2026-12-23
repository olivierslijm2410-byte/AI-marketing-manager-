import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import { approvalRequestFromStatus, isKillswitchBlockMessage } from "../_shared/killswitch.mjs"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

// Een aangevraagde goedkeuring is maar kort geldig.
const APPROVAL_VALIDITY_MINUTES = 15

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

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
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

    const { campaign_id } = (await req.json().catch(() => ({}))) as { campaign_id?: string }
    if (!campaign_id) {
      return jsonResponse({ error: "campaign_id is verplicht." }, 400)
    }

    const { data: campaign, error: campaignError } = await admin
      .from("ads_campaigns")
      .select("id, user_id, status, name, objective, lifetime_budget, daily_budget, targeting_json, website_url")
      .eq("id", campaign_id)
      .eq("user_id", user.id)
      .maybeSingle<AdsCampaignRow>()

    if (campaignError) return jsonResponse({ error: "Kon campagne niet ophalen." }, 500)
    if (!campaign) return jsonResponse({ error: "Campagne niet gevonden." }, 404)

    const approvalToken = crypto.randomUUID()
    const approvalExpiresAt = new Date(Date.now() + APPROVAL_VALIDITY_MINUTES * 60_000).toISOString()
    const proposedValue = buildProposedValueSnapshot(campaign)

    // Een nieuwe aanvraag mag ook vanuit 'wacht_op_goedkeuring' (een verbruikt of verlopen token blokkeert
    // de flow dan niet meer). Het oude token blijft ongebruikt staan en verloopt vanzelf.
    const fromStatus = approvalRequestFromStatus(campaign.status)
    if (!fromStatus) {
      return jsonResponse({ error: "Campagne staat niet klaar voor een goedkeuringsaanvraag." }, 400)
    }

    // ATOMISCH: vlagcontrole en statusovergang in één transactie.
    const { error: claimError } = await admin.rpc("ads_claim_activation", {
      p_user_id: user.id,
      p_campaign_id: campaign.id,
      p_from_status: fromStatus,
      p_to_status: "wacht_op_goedkeuring",
    })
    if (claimError) {
      if (isKillswitchBlockMessage(claimError.message)) {
        return jsonResponse({ error: "De noodstop is actief. Schakel deze eerst uit om een goedkeuring aan te vragen." }, 423)
      }
      return jsonResponse({ error: "Campagne staat niet (meer) klaar voor een goedkeuringsaanvraag." }, 400)
    }

    const { error: auditError } = await admin.from("ads_audit_log").insert({
      user_id: user.id,
      ads_campaign_id: campaign.id,
      action: "goedkeuring_aangevraagd",
      proposed_value: proposedValue,
      approval_token: approvalToken,
      approval_expires_at: approvalExpiresAt,
      result: "success",
    })

    if (auditError) {
      // Zonder auditregel bestaat het token nergens. Terugdraaien en CONTROLEREN dat er een rij is bijgewerkt.
      const { data: reverted, error: revertError } = await admin
        .from("ads_campaigns")
        .update({ status: "voorstel", updated_at: new Date().toISOString() })
        .eq("id", campaign.id)
        .eq("user_id", user.id)
        .eq("status", "wacht_op_goedkeuring")
        .select("id")
      if (revertError || !reverted || reverted.length !== 1) {
        console.error("Auditregel mislukt én terugdraaien mislukt; campagne vraagt handmatige controle.")
        return jsonResponse({ error: "Kon de goedkeuringsaanvraag niet vastleggen en de status niet terugzetten. Neem contact op." }, 500)
      }
      return jsonResponse({ error: "Kon goedkeuringsaanvraag niet vastleggen. Probeer opnieuw." }, 500)
    }

    return jsonResponse(
      {
        campaign_id: campaign.id,
        approval_token: approvalToken,
        approval_expires_at: approvalExpiresAt,
        proposed_value: proposedValue,
      },
      200,
    )
  } catch {
    console.error("request-ad-approval: onverwachte fout")
    return jsonResponse({ error: "Onverwachte fout." }, 500)
  }
})
