import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

// Zet ALLEEN de killswitch-vlag uit. Hervat geen enkele campagne: dat moet de
// gebruiker per campagne zelf doen. Een uitgeschakelde killswitch betekent dus
// niet dat er geld gaat lopen.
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

    const { error: flagError } = await supabaseAdmin
      .from("ads_killswitch")
      .upsert({ user_id: user.id, active: false, updated_at: new Date().toISOString() }, { onConflict: "user_id" })

    if (flagError) {
      return jsonResponse({ error: "Kon de noodstop niet uitschakelen. Probeer opnieuw.", killswitch_active: true }, 500)
    }

    // Auditlog is best-effort: het uitzetten van de vlag mag daar niet op stuk gaan.
    const { error: auditError } = await supabaseAdmin.from("ads_audit_log").insert({
      user_id: user.id,
      approved_by_user_id: user.id,
      ads_campaign_id: null,
      action: "kill_switch",
      new_value: { active: false },
      result: "success",
    })
    if (auditError) console.error("Kon uitschakel-auditregel niet wegschrijven:", auditError)

    return jsonResponse({ killswitch_active: false }, 200)
  } catch (err) {
    console.error("deactivate-ad-killswitch onverwachte fout:", String(err))
    return jsonResponse({ error: "Onverwachte fout." }, 500)
  }
})
