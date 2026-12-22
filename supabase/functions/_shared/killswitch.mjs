// Killswitch-logica voor de Ads Manager Agent (Fase 5). De Meta-aanroepen staan in meta-ads.mjs.
// ESM .mjs zodat zowel Deno als Node hem kunnen laden.
//
// Uitgangspunten:
// - Fail-closed: ontbrekende of onleesbare vlag = ACTIEF. Alleen een expliciete `active: false` laat activeren.
// - Lokaal gepauzeerd wordt alleen wat Meta bevestigd heeft (of wat niet op Meta bestaat).
// - Een databasefout bij het bijwerken maakt een bevestigde Meta-pauzering NIET tot "gepauzeerd" in de UI.

// Leest de vlag. Ontbrekende rij, databasefout of exception = ACTIEF.
export async function isKillswitchActive(supabaseAdmin, userId) {
  try {
    const { data, error } = await supabaseAdmin
      .from("ads_killswitch")
      .select("active")
      .eq("user_id", userId)
      .maybeSingle()
    if (error || !data) return true
    return data.active !== false
  } catch {
    return true
  }
}

// entries: [{ campaignId: string|null, metaId: string|null, meta: resultaat|null, dbOk: boolean }]
//   - campaignId null  = campagne die op Meta gevonden is maar lokaal niet bekend (orphan)
//   - metaId null      = lokale campagne zonder Meta-object (niets extern te pauzeren)
//   - dbOk             = of de lokale update gelukt is (standaard true; wordt door de aanroeper gezet)
export function planKillswitchOutcome(entries) {
  const lokaalPauzeren = []
  const nietBevestigd = []

  for (const entry of entries) {
    const bevestigd = !entry.metaId || entry.meta?.status === "bevestigd"

    if (!bevestigd) {
      nietBevestigd.push({
        campaignId: entry.campaignId,
        status: entry.meta?.status ?? "onbekend",
        reden: entry.meta?.reden ?? "geen_resultaat",
      })
      continue
    }
    if (entry.campaignId) lokaalPauzeren.push(entry.campaignId)
  }

  return {
    lokaalPauzeren,
    nietBevestigd,
    volledig: nietBevestigd.length === 0,
  }
}

// Combineert de Meta-uitkomst met het resultaat van de lokale databasestap.
// Regel: een bevestigde Meta-pauzering telt pas als gepauzeerd als de database ook is bijgewerkt.
// Bij een databasefout tellen de bevestigde campagnes als NIET gepauzeerd (de UI mag geen status tonen die niet klopt).
export function finalizeOutcome({ entries, toUpdate, updatedIds, dbOk, scanVolledig, scanReden }) {
  const outcome = planKillswitchOutcome(entries)
  const updated = new Set(updatedIds)
  const missing = outcome.nietBevestigd.map((n) => ({ campaign_id: n.campaignId, status: n.status, reden: n.reden }))

  if (!scanVolledig) missing.push({ campaign_id: null, status: "onbekend", reden: `orphan_scan_${scanReden ?? "onvolledig"}` })

  for (const id of toUpdate) {
    if (dbOk && updated.has(id)) continue
    missing.push({ campaign_id: id, status: "bevestigd", reden: dbOk ? "lokale_status_gewijzigd" : "db_bijwerken_mislukt" })
  }

  const paused = dbOk ? [...updated] : []
  return { paused, missing, volledig: missing.length === 0 }
}

// Auditregels. Een campagnes-regel krijgt alleen 'success' als Meta bevestigde ÉN de database bijgewerkt is.
// Er is altijd een samenvattingsregel, ook zonder campagnes (ads_campaign_id is nullable).
export function buildAuditRows({ userId, entries, toUpdate, updatedIds, dbOk, volledig, doelen }) {
  const updated = new Set(updatedIds)
  const rows = []
  for (const e of entries) {
    const confirmed = !e.metaId || e.meta?.status === "bevestigd"
    const localDone = !e.campaignId || !toUpdate.includes(e.campaignId) || (dbOk && updated.has(e.campaignId))
    const success = confirmed && localDone && dbOk
    rows.push({
      user_id: userId,
      approved_by_user_id: userId,
      ads_campaign_id: e.campaignId ?? null,
      action: success ? "kill_switch" : "mislukt",
      new_value: success ? { status: e.metaId ? "PAUSED" : "lokaal_gepauzeerd" } : null,
      meta_error: success ? null : (e.meta?.reden ?? "geen_resultaat"),
      result: success ? "success" : "failed",
    })
  }
  rows.push({
    user_id: userId,
    approved_by_user_id: userId,
    ads_campaign_id: null,
    action: "kill_switch",
    new_value: { active: true, doelen, volledig },
    result: volledig && dbOk ? "success" : "failed",
  })
  return rows
}
