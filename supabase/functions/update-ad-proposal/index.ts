import { serveWithSentry } from "../_shared/sentry.ts"
import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { parseWebsiteUrl } from "../_shared/ad-proposal-settings.mjs"

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

function respond(body: unknown, status: number) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } })
}

serveWithSentry("update-ad-proposal", async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors })
  if (req.method !== "POST") return respond({ error: "Methode niet toegestaan." }, 405)
  try {
    const authorization = req.headers.get("Authorization")
    if (!authorization) return respond({ error: "Log opnieuw in." }, 401)
    const url = Deno.env.get("SUPABASE_URL")!
    const auth = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: authorization } },
    })
    const { data: { user }, error: authError } = await auth.auth.getUser()
    if (authError || !user) return respond({ error: "Log opnieuw in." }, 401)
    const body = await req.json().catch(() => null)
    if (!body || typeof body.campaign_id !== "string" || typeof body.updated_at !== "string" ||
      typeof body.name !== "string" || !["bereik", "verkeer"].includes(body.objective) ||
      !Number.isFinite(body.lifetime_budget) || !Number.isFinite(body.daily_budget) ||
      !body.targeting_json || typeof body.targeting_json !== "object") {
      return respond({ error: "Ongeldige instellingen." }, 400)
    }
    let websiteUrl: string | null
    try {
      websiteUrl = parseWebsiteUrl(body.website_url)
    } catch {
      return respond({ error: "Vul een geldige HTTPS-website-URL in." }, 400)
    }
    if (body.objective === "verkeer" && !websiteUrl) return respond({ error: "Voor Verkeer is een website-URL vereist." }, 400)
    const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!)
    const { data, error } = await admin.rpc("ads_update_proposal", {
      p_user_id: user.id, p_campaign_id: body.campaign_id, p_updated_at: body.updated_at,
      p_name: body.name, p_objective: body.objective, p_lifetime: body.lifetime_budget,
      p_daily: body.daily_budget, p_targeting: body.targeting_json, p_website_url: websiteUrl,
    }).single()
    if (error?.message === "ongeldige_invoer") return respond({ error: "Controleer doel, budget en doelgroep." }, 400)
    if (error?.message === "voorstel_gewijzigd") return respond({ error: "Dit voorstel is gewijzigd of niet meer bewerkbaar. Herlaad de pagina." }, 409)
    if (error || !data) return respond({ error: "Opslaan mislukt." }, 500)
    return respond({ campaign: data }, 200)
  } catch {
    return respond({ error: "Opslaan mislukt." }, 500)
  }
})
