import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import { pauseOnMeta, planKillswitchOutcome } from "../_shared/killswitch.mjs"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

// Lokale statussen die als "actief of onderweg naar actief" gelden.
const PAUSABLE_STATUSES = ["wacht_op_goedkeuring", "goedgekeurd", "actief"]

interface CampaignRow {
  id: string
  status: string
  meta_campaign_id: string | null
}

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
    const metaToken = Deno.env.get("META_ADS_SYSTEM_USER_TOKEN") ?? ""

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

    // Stap 1: killswitch-vlag ZETTEN, vóórdat er iets gepauzeerd wordt. Vanaf nu
    // weigeren alle activatie-paden. Lukt dit niet, dan stoppen we: er is dan niets
    // gewijzigd en de gebruiker kan opnieuw proberen.
    const { error: flagError } = await supabaseAdmin
      .from("ads_killswitch")
      .upsert({ user_id: user.id, active: true, updated_at: new Date().toISOString() }, { onConflict: "user_id" })

    if (flagError) {
      return jsonResponse({ error: "Kon de noodstop niet activeren. Er is niets gepauzeerd; probeer opnieuw." }, 500)
    }

    // Stap 2: alle campagnes die van belang zijn. Twee queries i.p.v. een .or()-filter.
    // Dit omvat ook campagnes die lokaal al 'gepauzeerd' staan maar op Meta nog actief kunnen zijn.
    const [{ data: onMeta, error: onMetaError }, { data: pausable, error: pausableError }] = await Promise.all([
      supabaseAdmin
        .from("ads_campaigns")
        .select("id, status, meta_campaign_id")
        .eq("user_id", user.id)
        .not("meta_campaign_id", "is", null),
      supabaseAdmin
        .from("ads_campaigns")
        .select("id, status, meta_campaign_id")
        .eq("user_id", user.id)
        .in("status", PAUSABLE_STATUSES),
    ])

    if (onMetaError || pausableError) {
      // Vlag staat al aan: nieuwe activaties blijven geblokkeerd.
      return jsonResponse(
        { error: "Kon campagnes niet ophalen. De noodstop is actief; er is nog niets op Meta gepauzeerd. Probeer opnieuw.", killswitch_active: true },
        500,
      )
    }

    const campaigns = new Map<string, CampaignRow>()
    for (const row of [...(onMeta ?? []), ...(pausable ?? [])] as CampaignRow[]) {
      campaigns.set(row.id, row)
    }

    // Stap 3: Meta eerst. Per campagne met een Meta-ID pauzeren en verifiëren.
    const entries: { campaignId: string; metaId: string | null; meta: { status: string; reden: string | null } | null }[] = []
    for (const campaign of campaigns.values()) {
      if (!campaign.meta_campaign_id) {
        entries.push({ campaignId: campaign.id, metaId: null, meta: null })
        continue
      }
      const meta = await pauseOnMeta({ metaId: campaign.meta_campaign_id, token: metaToken })
      entries.push({ campaignId: campaign.id, metaId: campaign.meta_campaign_id, meta })
    }

    const outcome = planKillswitchOutcome(entries)

    // Stap 4: Supabase pas bijwerken voor wat Meta heeft bevestigd (of niet op Meta staat).
    // Conditioneel op PAUSABLE-status, zodat we nooit een andere status overschrijven.
    let dbError = false
    if (outcome.lokaalPauzeren.length > 0) {
      const { error: pauseUpdateError } = await supabaseAdmin
        .from("ads_campaigns")
        .update({ status: "gepauzeerd", updated_at: new Date().toISOString() })
        .eq("user_id", user.id)
        .in("id", outcome.lokaalPauzeren)
        .in("status", PAUSABLE_STATUSES)

      if (pauseUpdateError) {
        dbError = true
        console.error("Kon campagnestatus niet bijwerken na Meta-pauzering:", pauseUpdateError)
      }
    }

    // Stap 5: auditlog. Best-effort: een auditfout mag de noodstop nooit terugdraaien of blokkeren.
    try {
      const auditRows = entries.map((entry) => {
        const confirmed = !entry.metaId || entry.meta?.status === "bevestigd"
        return confirmed
          ? {
              user_id: user.id,
              approved_by_user_id: user.id,
              ads_campaign_id: entry.campaignId,
              action: "kill_switch",
              new_value: { status: entry.metaId ? "PAUSED" : "lokaal_gepauzeerd" },
              result: "success",
            }
          : {
              user_id: user.id,
              approved_by_user_id: user.id,
              ads_campaign_id: entry.campaignId,
              action: "mislukt",
              meta_error: entry.meta?.reden ?? "geen_resultaat",
              result: "failed",
            }
      })
      if (auditRows.length > 0) {
        const { error: auditError } = await supabaseAdmin.from("ads_audit_log").insert(auditRows)
        if (auditError) console.error("Kon killswitch-auditregels niet wegschrijven:", auditError)
      }
    } catch (err) {
      console.error("Onverwachte fout bij killswitch-audit:", String(err))
    }

    // Alleen campagnes die lokaal daadwerkelijk naar 'gepauzeerd' zijn gegaan, komen in de respons.
    // Zo ziet de UI geen status die de database niet heeft.
    const confirmedIds = outcome.lokaalPauzeren.filter((id) =>
      PAUSABLE_STATUSES.includes(campaigns.get(id)?.status ?? ""),
    )

    if (dbError) {
      return jsonResponse(
        {
          error: "Meta-pauzering is bevestigd, maar de database kon niet worden bijgewerkt. Probeer opnieuw; de noodstop blijft actief.",
          killswitch_active: true,
          campaign_ids: confirmedIds,
          paused_count: confirmedIds.length,
          niet_bevestigd: [],
        },
        500,
      )
    }

    if (!outcome.volledig) {
      return jsonResponse(
        {
          error: "Niet alle campagnes zijn bevestigd gepauzeerd op Meta. De noodstop blijft actief; probeer opnieuw.",
          killswitch_active: true,
          campaign_ids: confirmedIds,
          paused_count: confirmedIds.length,
          niet_bevestigd: outcome.nietBevestigd.map((n) => ({
            campaign_id: n.campaignId,
            status: n.status,
            reden: n.reden,
          })),
        },
        502,
      )
    }

    return jsonResponse(
      {
        killswitch_active: true,
        campaign_ids: confirmedIds,
        paused_count: confirmedIds.length,
        niet_bevestigd: [],
      },
      200,
    )
  } catch (err) {
    // Geen details naar de client: die kunnen interne informatie bevatten.
    console.error("pause-all-ad-campaigns onverwachte fout:", String(err))
    return jsonResponse({ error: "Onverwachte fout. De noodstop is mogelijk deels uitgevoerd; controleer je campagnes." }, 500)
  }
})
