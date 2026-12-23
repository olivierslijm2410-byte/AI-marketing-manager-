import { serveWithSentry } from "../_shared/sentry.ts"
import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import { validateBudgets } from "../_shared/meta-targeting.mjs"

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

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

// Vertaalt een fout uit de goedkeurings-RPC naar een HTTP-antwoord.
function rpcErrorResponse(message: string | undefined): Response {
  const m = message ?? ""
  if (m.includes("killswitch_actief") || m.includes("killswitch_ontbreekt")) {
    return jsonResponse({ error: "De noodstop is actief. Schakel deze eerst uit en vraag daarna opnieuw goedkeuring aan." }, 423)
  }
  if (m.includes("token_ongeldig")) return jsonResponse({ error: "Ongeldig goedkeuringstoken." }, 403)
  if (m.includes("token_gebruikt")) return jsonResponse({ error: "Dit goedkeuringstoken is al gebruikt." }, 409)
  if (m.includes("token_verlopen")) {
    return jsonResponse({ error: "Dit goedkeuringstoken is verlopen. Vraag een nieuwe goedkeuring aan." }, 410)
  }
  if (m.includes("voorstel_gewijzigd")) {
    return jsonResponse({ error: "De aangeboden waarden komen niet overeen met het huidige voorstel. Vraag een nieuwe goedkeuring aan." }, 409)
  }
  if (m.includes("status_onjuist")) {
    return jsonResponse({ error: "Campagne staat niet (meer) in afwachting van goedkeuring." }, 409)
  }
  return jsonResponse({ error: "Kon de beslissing niet vastleggen. Probeer opnieuw." }, 500)
}

serveWithSentry("confirm-ad-approval", async (req) => {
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

    if (decision === "afwijzen") {
      const { error } = await admin.rpc("ads_reject_approval", {
        p_user_id: user.id,
        p_campaign_id: campaign_id,
        p_token: approval_token,
      })
      if (error) return rpcErrorResponse(error.message)
      return jsonResponse({ campaign_id, status: "afgewezen" }, 200)
    }

    // Goedkeuren: de RPC controleert in één transactie het token (eigenaar, niet gebruikt, niet verlopen),
    // de exacte voorstelversie waarvoor het token is uitgegeven, de statusovergang en de auditregel.
    if (!approved_value || typeof approved_value !== "object") {
      return jsonResponse({ error: "approved_value is verplicht bij goedkeuren." }, 400)
    }
    try {
      validateBudgets({ lifetime: approved_value.lifetime_budget, daily: approved_value.daily_budget })
    } catch (err) {
      const msg = err instanceof Error ? err.message : ""
      if (msg === "dagbudget_hoger_dan_lifetime") return jsonResponse({ error: "daily_budget mag niet hoger zijn dan lifetime_budget." }, 400)
      return jsonResponse({ error: "Budgetten moeten positieve bedragen zijn met maximaal 2 decimalen." }, 400)
    }

    const { error } = await admin.rpc("ads_approve_campaign", {
      p_user_id: user.id,
      p_campaign_id: campaign_id,
      p_token: approval_token,
      p_approved: approved_value,
    })
    if (error) return rpcErrorResponse(error.message)

    return jsonResponse({ campaign_id, status: "goedgekeurd" }, 200)
  } catch {
    console.error("confirm-ad-approval: onverwachte fout")
    return jsonResponse({ error: "Onverwachte fout." }, 500)
  }
})
