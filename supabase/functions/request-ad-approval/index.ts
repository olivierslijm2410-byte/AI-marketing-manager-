import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import { isKillswitchActive } from "../_shared/killswitch.mjs"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

// Een aangevraagde goedkeuring is maar kort geldig — voorkomt dat een oude,
// niet-gebruikte goedkeuring later alsnog verzilverd kan worden.
const APPROVAL_VALIDITY_MINUTES = 15

interface RequestAdApprovalRequest {
  campaign_id: string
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

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

// De exacte waarden die de gebruiker straks moet terugsturen bij het bevestigen —
// dit is wat er daadwerkelijk wordt goedgekeurd, niet een losse budgetwaarde.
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

    // Killswitch: geen nieuwe goedkeuringsronde zolang de noodstop actief is (fail-closed).
    if (await isKillswitchActive(supabaseAdmin, user.id)) {
      return jsonResponse({ error: "De noodstop is actief. Schakel deze eerst uit om een goedkeuring aan te vragen." }, 423)
    }

    const { campaign_id }: RequestAdApprovalRequest = await req.json()
    if (!campaign_id) {
      return jsonResponse({ error: "campaign_id is verplicht." }, 400)
    }

    // Campagne moet van deze gebruiker zijn en op status 'voorstel' staan.
    // Geen enkele andere status mag hier een nieuwe goedkeuringsronde starten.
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
    if (campaign.status !== "voorstel") {
      return jsonResponse(
        { error: `Campagne staat op status '${campaign.status}', niet klaar voor een nieuwe goedkeuringsaanvraag.` },
        400,
      )
    }

    const approvalToken = crypto.randomUUID()
    const approvalExpiresAt = new Date(Date.now() + APPROVAL_VALIDITY_MINUTES * 60_000).toISOString()
    const proposedValue = buildProposedValueSnapshot(campaign)

    // Status naar 'wacht_op_goedkeuring' zetten voordat de audit-regel geschreven wordt,
    // zodat er geen venster is waarin de campagne op 'voorstel' staat mét een geldig token.
    const { error: updateError } = await supabaseAdmin
      .from("ads_campaigns")
      .update({ status: "wacht_op_goedkeuring", updated_at: new Date().toISOString() })
      .eq("id", campaign.id)
      .eq("status", "voorstel")

    if (updateError) {
      return jsonResponse({ error: "Kon campagnestatus niet bijwerken." }, 500)
    }

    const { error: auditError } = await supabaseAdmin.from("ads_audit_log").insert({
      user_id: user.id,
      ads_campaign_id: campaign.id,
      action: "goedkeuring_aangevraagd",
      proposed_value: proposedValue,
      approval_token: approvalToken,
      approval_expires_at: approvalExpiresAt,
      result: "success",
    })

    if (auditError) {
      // Dit mag niet stilzwijgend doorgaan: zonder deze audit-regel bestaat het
      // token nergens en kan confirm-ad-approval het nooit valideren. Campagne
      // terugzetten naar 'voorstel' zodat de gebruiker het opnieuw kan proberen.
      await supabaseAdmin
        .from("ads_campaigns")
        .update({ status: "voorstel" })
        .eq("id", campaign.id)
      return jsonResponse({ error: "Kon goedkeuringsaanvraag niet vastleggen." }, 500)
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
  } catch (err) {
    return jsonResponse({ error: "Onverwachte fout", details: String(err) }, 500)
  }
})
