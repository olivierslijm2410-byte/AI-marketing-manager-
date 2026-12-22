import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

// Statussen die als "actief of onderweg naar actief" gelden en dus gepauzeerd
// moeten worden door de noodstop. 'voorstel' en 'mislukt' hoeven niet gepauzeerd
// te worden: die geven nog geen/geen geldig lopend geld uit.
const PAUSABLE_STATUSES = ["wacht_op_goedkeuring", "goedgekeurd", "actief"]

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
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

    // Dit is bewust geen AI-actie en geen approval-flow: de noodstop moet altijd
    // direct werken, ook als er iets anders in het systeem vastloopt.
    const { data: pausedCampaigns, error: updateError } = await supabaseAdmin
      .from("ads_campaigns")
      .update({ status: "gepauzeerd", updated_at: new Date().toISOString() })
      .eq("user_id", user.id)
      .in("status", PAUSABLE_STATUSES)
      .select("id")

    if (updateError) {
      return jsonResponse({ error: "Kon campagnes niet pauzeren." }, 500)
    }

    const pausedIds = (pausedCampaigns ?? []).map((row) => row.id)

    if (pausedIds.length > 0) {
      const auditRows = pausedIds.map((campaignId) => ({
        user_id: user.id,
        approved_by_user_id: user.id,
        ads_campaign_id: campaignId,
        action: "kill_switch",
        result: "success",
      }))

      const { error: auditError } = await supabaseAdmin.from("ads_audit_log").insert(auditRows)
      if (auditError) {
        // Best-effort: de campagnes zijn al gepauzeerd (het belangrijkste), de
        // audit-regels loggen dit alleen. Niet alsnog laten falen op dit punt.
        console.error("Kon kill_switch audit-regels niet wegschrijven:", auditError)
      }
    }

    return jsonResponse({ paused_count: pausedIds.length, campaign_ids: pausedIds }, 200)
  } catch (err) {
    return jsonResponse({ error: "Onverwachte fout", details: String(err) }, 500)
  }
})
