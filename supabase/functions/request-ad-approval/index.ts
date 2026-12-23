import { serveWithSentry } from "../_shared/sentry.ts"
import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import { isKillswitchBlockMessage } from "../_shared/killswitch.mjs"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

// Een aangevraagde goedkeuring is maar kort geldig.
const APPROVAL_VALIDITY_MINUTES = 15

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

serveWithSentry("request-ad-approval", async (req) => {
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

    // Eén transactie in de database: killswitch-controle, statusovergang, ongeldig maken van eerdere
    // tokens, vastleggen van de exacte snapshot en de auditregel. Faalt één stap, dan faalt alles.
    const approvalToken = crypto.randomUUID()
    const approvalExpiresAt = new Date(Date.now() + APPROVAL_VALIDITY_MINUTES * 60_000).toISOString()

    const { data: proposedValue, error: requestError } = await admin.rpc("ads_request_approval", {
      p_user_id: user.id,
      p_campaign_id: campaign_id,
      p_token: approvalToken,
      p_expires_at: approvalExpiresAt,
    })

    if (requestError) {
      if (isKillswitchBlockMessage(requestError.message)) {
        return jsonResponse({ error: "De noodstop is actief. Schakel deze eerst uit om een goedkeuring aan te vragen." }, 423)
      }
      if (requestError.message?.includes("campagne_onbekend")) {
        return jsonResponse({ error: "Campagne niet gevonden." }, 404)
      }
      return jsonResponse({ error: "Campagne staat niet (meer) klaar voor een goedkeuringsaanvraag." }, 400)
    }

    return jsonResponse(
      {
        campaign_id,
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
