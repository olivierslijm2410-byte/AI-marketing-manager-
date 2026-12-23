import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import {
  buildKillswitchAuditRows,
  campaignUpdateOk,
  manualCheckRows,
  orderPauseTargets,
  registryWriteOk,
  splitRegistryRows,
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
  laatste_poging_at: string | null
  verwijderd_bevestigd_at: string | null
  verwijder_uitkomsten: unknown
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
      .select("meta_campaign_id, user_id, campaign_id, bevestigd_gepauzeerd_at, laatste_poging_at, verwijderd_bevestigd_at, verwijder_uitkomsten")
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
    // Creaties die handmatige controle vragen (teruggedraaid mislukt) blijven onopgelost tot iemand ze controleert.
    const { data: manualRows, error: manualError } = await admin
      .from("ads_campaigns")
      .select("id, meta_error")
      .eq("user_id", user.id)
      .eq("meta_error", "handmatige_controle_nodig")
    if (manualError) {
      return jsonResponse({ error: "Kon creaties niet controleren. De noodstop is actief; probeer opnieuw.", killswitch_active: true }, 500)
    }
    const unresolved = [
      ...unresolvedCreations((creations ?? []) as CreationRow[]),
      ...manualCheckRows((manualRows ?? []) as { id: string; meta_error: string }[]),
    ]

    // Stap 3: eigendomsregister van deze gebruiker (server-side; geen naamscan).
    const registry = await fetchRegistry(admin, user.id, deadline)
    if (!registry.ok) {
      return jsonResponse({ error: "Kon het eigendomsregister niet ophalen. De noodstop is actief; probeer opnieuw.", killswitch_active: true }, 500)
    }
    // Verdeling: bevestigd verwijderde campagnes krijgen geen PAUSED-aanroep meer; onvolledig opgeruimde
    // campagnes blijven zichtbaar als handmatige controle. Alleen rijen van deze gebruiker tellen mee.
    const verdeling = splitRegistryRows(registry.rows, user.id)
    unresolved.push(...verdeling.handmatig)
    const targets = orderPauseTargets(verdeling.doelen, user.id)

    // Herbeoordeling na een mislukte of onzekere poging: is de campagne ondertussen (door cleanup) verwijderd?
    // Retourneert null als de campagne nog niet als verwijderd geldt (dan blijft de fout zichtbaar).
    const herbeoordeel = async (metaId: string): Promise<{ meta: { status: string; reden?: string } } | null> => {
      const { data: row, error } = await admin
        .from("ads_meta_objecten")
        .select("meta_campaign_id, user_id, campaign_id, verwijderd_bevestigd_at, verwijder_uitkomsten")
        .eq("meta_campaign_id", metaId)
        .eq("user_id", user.id)
        .maybeSingle()
      if (error || !row?.verwijderd_bevestigd_at) return null
      const beoordeling = splitRegistryRows([{ ...row, user_id: user.id }], user.id)
      if (beoordeling.verwijderdOk.length === 1) return { meta: { status: "verwijderd" } }
      return { meta: { status: "onbekend", reden: "handmatige_controle_nodig" } }
    }

    // Stap 4: pauzeren op Meta, één retry bij een twijfelachtige time-out, daarna direct voortgang opslaan.
    const rawResults = await runWithConcurrency(
      targets,
      CONCURRENCY,
      async (target: { campaignId: string | null; metaId: string }) => {
        // Stap 4a: poging DUURZAAM vastleggen vóór de Meta-aanroep. Lukt dat niet, dan roepen we Meta niet aan.
        const attemptAt = new Date().toISOString()
        const { data: attempted, error: attemptError } = await admin
          .from("ads_meta_objecten")
          .update({ laatste_poging_at: attemptAt })
          .eq("meta_campaign_id", target.metaId)
          .eq("user_id", user.id)
          .is("verwijderd_bevestigd_at", null)
          .select("meta_campaign_id")
        if (!attemptError && (attempted ?? []).length === 0) {
          // Geen rij bijgewerkt: de campagne is intussen (door cleanup) verwijderd. Geen PAUSED-aanroep.
          const verwijderd = await herbeoordeel(target.metaId)
          if (verwijderd) return { campaignId: target.campaignId, metaId: target.metaId, ...verwijderd, dbOk: true }
        }
        if (attemptError || !registryWriteOk(attempted)) {
          console.error("Poging kon niet worden vastgelegd; Meta niet aangeroepen")
          return { campaignId: target.campaignId, metaId: target.metaId, meta: { status: "onbekend", reden: "poging_niet_opgeslagen" }, dbOk: false }
        }

        let meta = await pauseOnMeta({ metaId: target.metaId, token: metaToken })
        if (meta.status === "onbekend" && RETRYABLE.has(meta.reden ?? "") && Date.now() < deadline) {
          meta = await pauseOnMeta({ metaId: target.metaId, token: metaToken })
        }
        if (meta.status !== "bevestigd") {
          // Een mislukte pauze kan het gevolg zijn van een gelijktijdige verwijdering: dan geen fout melden.
          const verwijderd = await herbeoordeel(target.metaId)
          if (verwijderd) return { campaignId: target.campaignId, metaId: target.metaId, ...verwijderd, dbOk: true }
        }

        let dbOk = true
        let lokaal: "gepauzeerd" | "ongewijzigd" | null = null
        if (meta.status === "bevestigd") {
          // Stap 4b: lokale status. Controleer dat de verwachte rij is bijgewerkt, anders geen succes.
          if (target.campaignId) {
            const { data: updated, error } = await admin
              .from("ads_campaigns")
              .update({ status: "gepauzeerd", updated_at: new Date().toISOString() })
              .eq("id", target.campaignId)
              .eq("user_id", user.id)
              .in("status", [...PAUSABLE_STATUSES, "gepauzeerd"])
              .select("id")
            const updatedCount = (updated ?? []).length
            let readOk = false
            let statusAfter: string | undefined
            if (!error && updatedCount === 0) {
              // Nul rijen: de status daarna moet succesvol gelezen zijn; anders geen succes.
              const { data: current, error: readError } = await admin
                .from("ads_campaigns")
                .select("status")
                .eq("id", target.campaignId)
                .eq("user_id", user.id)
                .maybeSingle()
              readOk = !readError && current !== null && current !== undefined
              statusAfter = current?.status
            }
            dbOk = campaignUpdateOk({ error, updatedCount, readOk, statusAfter })
            lokaal = updatedCount === 1 ? "gepauzeerd" : "ongewijzigd"
            if (!dbOk) console.error("Campagnestatus niet (correct) bijgewerkt na Meta-pauzering")
          }
          // Stap 4c: voortgang in het register. Pas als die is opgeslagen telt de campagne als klaar.
          const { data: progress, error: progressError } = await admin
            .from("ads_meta_objecten")
            .update({ bevestigd_gepauzeerd_at: new Date().toISOString() })
            .eq("meta_campaign_id", target.metaId)
            .eq("user_id", user.id)
            .select("meta_campaign_id")
          if (progressError || !registryWriteOk(progress)) {
            dbOk = false
            console.error("Voortgang in register is niet (correct) opgeslagen")
          }
        }
        return { campaignId: target.campaignId, metaId: target.metaId, meta, dbOk, lokaal }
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
