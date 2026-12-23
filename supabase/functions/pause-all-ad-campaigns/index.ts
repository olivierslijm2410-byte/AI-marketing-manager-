import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import {
  buildKillswitchAuditRows,
  orderPauseTargets,
  summarizeKillswitchRun,
  unresolvedCreations,
} from "../_shared/killswitch.mjs"
import { pauseOnMeta, runWithConcurrency } from "../_shared/meta-ads.mjs"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

// Lokale statussen die als "actief of onderweg naar actief" gelden.
const PAUSABLE_STATUSES = ["wacht_op_goedkeuring", "goedgekeurd", "actief"]
const PAGE_SIZE = 200
const CONCURRENCY = 5
// Eén deadline voor het HELE verzoek (database, register en Meta). Ruim onder de wall-clock-limiet.
// Na deze tijd start er geen nieuw werk meer; de aanroep is idempotent en de UI kan opnieuw proberen.
const TIME_BUDGET_MS = 90_000
const RETRYABLE = new Set(["time_out", "netwerkfout", "verificatie_time_out", "verificatie_netwerkfout"])

interface RegistryRow {
  meta_campaign_id: string
  user_id: string
  campaign_id: string | null
  bevestigd_gepauzeerd_at: string | null
}

interface CreationRow {
  id: string
  status: string
  meta_campaign_id: string | null
  meta_create_claimed_at: string | null
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

// Leest het volledige register van deze gebruiker in pagina's. `volledig: false` bij de tijdslimiet.
async function fetchRegistry(
  admin: SupabaseClient,
  userId: string,
  deadlineMs: number,
): Promise<{ rows: RegistryRow[]; volledig: boolean; ok: boolean }> {
  const rows: RegistryRow[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    if (Date.now() >= deadlineMs) return { rows, volledig: false, ok: true }
    const { data, error } = await admin
      .from("ads_meta_objecten")
      .select("meta_campaign_id, user_id, campaign_id, bevestigd_gepauzeerd_at")
      .eq("user_id", userId)
      .order("meta_campaign_id")
      .range(from, from + PAGE_SIZE - 1)
    if (error) return { rows, volledig: false, ok: false }
    rows.push(...((data ?? []) as RegistryRow[]))
    if (!data || data.length < PAGE_SIZE) return { rows, volledig: true, ok: true }
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders })
  }

  try {
    const deadline = Date.now() + TIME_BUDGET_MS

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

    const admin: SupabaseClient = createClient(supabaseUrl, supabaseServiceRoleKey)

    // Stap 1: vlag ZETTEN via RPC (rijslot). Lukt dit niet, dan is er niets gepauzeerd.
    const { error: flagError } = await admin.rpc("ads_set_killswitch", { p_user_id: user.id, p_active: true })
    if (flagError) {
      return jsonResponse({ error: "Kon de noodstop niet activeren. Er is niets gepauzeerd; probeer opnieuw." }, 500)
    }

    // Stap 2: lopende of onbekende creaties. Die kunnen nog op Meta verschijnen, dus de run is dan niet compleet.
    const { data: creations, error: creationError } = await admin
      .from("ads_campaigns")
      .select("id, status, meta_campaign_id, meta_create_claimed_at")
      .eq("user_id", user.id)
      .not("meta_create_claimed_at", "is", null)
      .is("meta_campaign_id", null)
    if (creationError) {
      return jsonResponse({ error: "Kon lopende creaties niet controleren. De noodstop is actief; probeer opnieuw.", killswitch_active: true }, 500)
    }
    const unresolved = unresolvedCreations((creations ?? []) as CreationRow[])

    // Stap 3: eigendomsregister van deze gebruiker (server-side; geen naamscan).
    const registry = await fetchRegistry(admin, user.id, deadline)
    if (!registry.ok) {
      return jsonResponse({ error: "Kon het eigendomsregister niet ophalen. De noodstop is actief; probeer opnieuw.", killswitch_active: true }, 500)
    }
    // Alleen rijen met de eigen user_id tellen mee (dubbele controle naast de filter in de query).
    const targets = orderPauseTargets(registry.rows, user.id)

    // Stap 4: pauzeren op Meta, één retry bij een twijfelachtige time-out, daarna direct voortgang opslaan.
    const rawResults = await runWithConcurrency(
      targets,
      CONCURRENCY,
      async (target: { campaignId: string | null; metaId: string }) => {
        let meta = await pauseOnMeta({ metaId: target.metaId, token: metaToken })
        if (meta.status === "onbekend" && RETRYABLE.has(meta.reden ?? "") && Date.now() < deadline) {
          meta = await pauseOnMeta({ metaId: target.metaId, token: metaToken })
        }

        let dbOk = true
        if (meta.status === "bevestigd") {
          // Lokale status: alleen pauzeerbare of al gepauzeerde campagnes. Andere statussen blijven ongemoeid.
          if (target.campaignId) {
            const { error } = await admin
              .from("ads_campaigns")
              .update({ status: "gepauzeerd", updated_at: new Date().toISOString() })
              .eq("id", target.campaignId)
              .eq("user_id", user.id)
              .in("status", [...PAUSABLE_STATUSES, "gepauzeerd"])
              .select("id")
            dbOk = !error
            if (error) console.error("Kon campagnestatus niet bijwerken na Meta-pauzering")
          }
          // Voortgang in het register: deze campagne hoeft een retry niet opnieuw te controleren.
          const { error: progressError } = await admin
            .from("ads_meta_objecten")
            .update({ bevestigd_gepauzeerd_at: new Date().toISOString() })
            .eq("meta_campaign_id", target.metaId)
            .eq("user_id", user.id)
          if (progressError) console.error("Voortgang in register kon niet worden opgeslagen")
        }
        return { campaignId: target.campaignId, metaId: target.metaId, meta, dbOk }
      },
      { deadlineMs: deadline },
    )

    const results = rawResults.map((r: any, i: number) =>
      r?.overgeslagen
        ? { campaignId: targets[i].campaignId, metaId: targets[i].metaId, meta: { status: "onbekend", reden: "tijdslimiet_bereikt" }, dbOk: true }
        : r,
    )

    // Stap 5: samenvatting. Pas volledig als alles bevestigd is én er geen lopende creaties zijn.
    const extraMissing: { campaign_id: string | null; meta_campaign_id: string | null; status: string; reden: string }[] = registry.volledig
      ? []
      : [{ campaign_id: null, meta_campaign_id: null, status: "onbekend", reden: "register_tijdslimiet" }]
    const summary = summarizeKillswitchRun({ results, unresolved, extraMissing })

    // Stap 6: auditlog. Best-effort en NA de Meta- en database-stappen, zodat alleen echte uitkomsten worden gelogd.
    try {
      const rows = buildKillswitchAuditRows({
        userId: user.id,
        results,
        unresolved,
        volledig: summary.volledig,
        doelen: targets.length,
      })
      const { error: auditError } = await admin.from("ads_audit_log").insert(rows)
      if (auditError) console.error("Killswitch-auditregels konden niet worden weggeschreven")
    } catch {
      console.error("Onverwachte fout bij killswitch-audit")
    }

    const body = {
      killswitch_active: true,
      campaign_ids: summary.paused,
      paused_count: summary.paused.length,
      volledig: summary.volledig,
      niet_bevestigd: summary.missing,
      ...(summary.volledig ? {} : { error: "Niet alle campagnes zijn bevestigd gepauzeerd. De noodstop blijft actief; probeer opnieuw." }),
    }
    return jsonResponse(body, summary.volledig ? 200 : 502)
  } catch {
    // Geen details naar de client en geen onderdelen van de fout in de log.
    console.error("pause-all-ad-campaigns: onverwachte fout")
    return jsonResponse({ error: "Onverwachte fout. De noodstop is mogelijk deels uitgevoerd; controleer je campagnes.", killswitch_active: true }, 500)
  }
})
