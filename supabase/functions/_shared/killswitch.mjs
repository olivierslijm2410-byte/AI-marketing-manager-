// Killswitch-logica voor de Ads Manager Agent (Fase 5). De Meta-aanroepen staan in meta-ads.mjs.
// ESM .mjs zodat zowel Deno als Node hem kunnen laden.
//
// Uitgangspunten:
// - Fail-closed: ontbrekende of onleesbare vlag = ACTIEF. Alleen een expliciete `active: false` laat activeren.
// - Eigendom: welke Meta-campagnes een gebruiker pauzeert, komt uit het server-side register
//   (ads_meta_objecten), NIET uit de campagnenaam. De naam is door de gebruiker in te vullen.
// - Een campagne telt pas als gepauzeerd als Meta dit bevestigt EN de database is bijgewerkt.
// - Een run is pas volledig als er geen onbevestigde doelen en geen lopende creaties meer zijn.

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

// Bepaalt de pauzeervolgorde uit het register. Alleen rijen van deze gebruiker tellen mee.
// Volgorde: (1) nog niet bevestigde doelen; (2) binnen die groep nooit-geprobeerd eerst, daarna de
// langst geleden geprobeerde. Een campagne die faalt, krijgt zo een latere plek: de volgende run
// begint bij campagnes die nog geen kans kregen, en verdringt ze niet.
export function orderPauseTargets(rows, userId) {
  const triedAt = (r) => (r.laatste_poging_at ? new Date(r.laatste_poging_at).getTime() : -Infinity)
  return (rows ?? [])
    .filter((r) => r && r.user_id === userId && typeof r.meta_campaign_id === "string" && r.meta_campaign_id.length > 0)
    .sort((a, b) => {
      const aDone = a.bevestigd_gepauzeerd_at ? 1 : 0
      const bDone = b.bevestigd_gepauzeerd_at ? 1 : 0
      if (aDone !== bDone) return aDone - bDone
      const aTried = triedAt(a)
      const bTried = triedAt(b)
      if (aTried !== bTried) return aTried < bTried ? -1 : 1
      if (a.meta_campaign_id === b.meta_campaign_id) return 0
      return a.meta_campaign_id < b.meta_campaign_id ? -1 : 1
    })
    .map((r) => ({ metaId: r.meta_campaign_id, campaignId: r.campaign_id ?? null }))
}

// Verdeelt de registerrijen van één gebruiker in drie groepen:
// - doelen: nog niet bevestigd verwijderd -> pauzeren;
// - verwijderdOk: Meta heeft de campagne én alle onderdelen bevestigd verwijderd -> overslaan, geen PAUSED-aanroep;
// - handmatig: campagne verwijderd maar een onderdeel niet, of de uitkomsten ontbreken -> handmatige controle.
// Fail-closed: een verwijderde rij zonder vastgelegde uitkomsten telt als handmatige controle.
export function splitRegistryRows(rows, userId) {
  const doelen = []
  const verwijderdOk = []
  const handmatig = []
  for (const r of rows ?? []) {
    if (!r || r.user_id !== userId || typeof r.meta_campaign_id !== "string" || r.meta_campaign_id.length === 0) continue
    if (!r.verwijderd_bevestigd_at) {
      doelen.push(r)
      continue
    }
    const uitkomsten = Array.isArray(r.verwijder_uitkomsten) ? r.verwijder_uitkomsten : []
    const niet = uitkomsten.filter((u) => u?.bevestigd !== true)
    if (uitkomsten.length > 0 && niet.length === 0) {
      verwijderdOk.push(r)
    } else {
      handmatig.push({
        campaignId: r.campaign_id ?? null,
        metaId: r.meta_campaign_id,
        reden: "handmatige_controle_nodig",
        objecten: niet.length > 0 ? niet.map((u) => String(u?.id ?? "onbekend")) : ["onbekend"],
      })
    }
  }
  return { doelen, verwijderdOk, handmatig }
}

// Statussen die na een update met nul gewijzigde rijen expliciet mogen. Alles anders (ook onbekend) is geen succes.
const NOOP_OK_STATUSES = ["voorstel", "afgerond", "mislukt"]

// Controleert een lokale update. Nul gewijzigde rijen is alleen OK als de status daarna succesvol
// is gelezen (readOk) én in de expliciete lijst staat. Een ontbrekende rij, een onbekende status
// of een mislukte leesactie is nooit succes.
export function campaignUpdateOk({ error, updatedCount, readOk, statusAfter }) {
  if (error) return false
  if (updatedCount === 1) return true
  if (updatedCount === 0) return readOk === true && NOOP_OK_STATUSES.includes(statusAfter)
  return false
}

// Controleert een registerupdate (voortgang en poging): precies één rij moet zijn bijgewerkt.
export function registryWriteOk(rows) {
  return Array.isArray(rows) && rows.length === 1
}

// Uitkomst als de registratie van een Meta-campagne mislukt. Pas teruggedraaid als het verwijderen bij Meta is gelukt.
// Anders is de status onbekend en is handmatige controle nodig; dan is de noodstop nooit volledig.
export function creationFailureOutcome({ cleanedUp }) {
  return cleanedUp
    ? { status: "teruggedraaid", metaError: "eigendom_niet_vastgelegd", handmatig: false, volledigSucces: false }
    : { status: "handmatige_controle_nodig", metaError: "handmatige_controle_nodig", handmatig: true, volledigSucces: false }
}

// Campagnes waarvoor een creatie handmatige controle vraagt. Die tellen mee als onopgelost in de noodstop.
export function manualCheckRows(rows) {
  return (rows ?? [])
    .filter((r) => r && r.meta_error === "handmatige_controle_nodig")
    .map((r) => ({ campaignId: r.id, reden: "handmatige_controle_nodig" }))
}

// results: [{ campaignId, metaId, meta: { status, reden } | null, dbOk }]
// unresolved: [{ campaignId, reden }]   lopende of onbekende Meta-creaties
// extraMissing: extra meldingen (bijv. registerpaginering niet volledig)
/**
 * @param {{ results: any[], unresolved?: any[], extraMissing?: any[] }} input
 */
export function summarizeKillswitchRun({ results, unresolved = /** @type {any[]} */ ([]), extraMissing = /** @type {any[]} */ ([]) }) {
  const paused = []
  const confirmedMetaIds = []
  const missing = []

  for (const r of results) {
    // Al bevestigd verwijderd door Meta (en geen onderdelen open): geen PAUSED-aanroep, telt niet als onopgelost.
    if (r.meta?.status === "verwijderd") continue
    const confirmed = r.meta?.status === "bevestigd"
    if (confirmed) confirmedMetaIds.push(r.metaId)
    if (confirmed && r.dbOk) {
      // Alleen campagnes die lokaal echt zijn gepauzeerd, tellen als 'gepauzeerd'.
      if (r.campaignId && r.lokaal !== "ongewijzigd") paused.push(r.campaignId)
      continue
    }
    missing.push({
      campaign_id: r.campaignId ?? null,
      meta_campaign_id: r.metaId,
      status: confirmed ? "bevestigd" : (r.meta?.status ?? "onbekend"),
      reden: confirmed ? "db_bijwerken_mislukt" : (r.meta?.reden ?? "geen_resultaat"),
      ...(r.meta?.objecten ? { objecten: r.meta.objecten } : {}),
    })
  }

  for (const u of unresolved) {
    missing.push({ campaign_id: u.campaignId ?? null, meta_campaign_id: u.metaId ?? null, status: "onbekend", reden: u.reden, objecten: u.objecten ?? undefined })
  }
  missing.push(...extraMissing)

  return { paused, confirmedMetaIds, missing, volledig: missing.length === 0 }
}

// Auditregels. Elke Meta-campagne krijgt een regel met het EXTERNE Meta-ID, ook herstelde campagnes zonder lokaal ID.
// 'success' alleen als Meta bevestigde ÉN de database bijgewerkt is. Altijd een samenvattingsregel.
/**
 * @param {{ userId: string, results: any[], unresolved?: any[], volledig: boolean, doelen: number }} input
 */
export function buildKillswitchAuditRows({ userId, results, unresolved = /** @type {any[]} */ ([]), volledig, doelen }) {
  const rows = []

  for (const r of results) {
    // Eerder bevestigd verwijderd: de verwijdering is al gelogd door de aanmaakfunctie; hier geen nieuwe regel.
    if (r.meta?.status === "verwijderd") continue
    const success = r.meta?.status === "bevestigd" && r.dbOk
    rows.push({
      user_id: userId,
      approved_by_user_id: userId,
      ads_campaign_id: r.campaignId ?? null,
      action: success ? "kill_switch" : "mislukt",
      new_value: success ? { meta_campaign_id: r.metaId, status: "PAUSED" } : { meta_campaign_id: r.metaId },
      meta_error: success ? null : (r.meta?.reden ?? "geen_resultaat"),
      result: success ? "success" : "failed",
    })
  }

  for (const u of unresolved) {
    rows.push({
      user_id: userId,
      approved_by_user_id: userId,
      ads_campaign_id: u.campaignId ?? null,
      action: "mislukt",
      new_value: { status: "onbekend" },
      meta_error: u.reden,
      result: "failed",
    })
  }

  rows.push({
    user_id: userId,
    approved_by_user_id: userId,
    ads_campaign_id: null,
    action: "kill_switch",
    new_value: { active: true, doelen, volledig },
    meta_error: volledig ? null : "run_onvolledig",
    result: volledig ? "success" : "failed",
  })
  return rows
}

// Lopende of onbekende Meta-creaties: een campagne die geclaimd is maar nog geen Meta-ID heeft
// en niet in een eindstatus staat. Die kan nog op Meta verschijnen, dus de run is dan niet compleet.
export function unresolvedCreations(rows) {
  return (rows ?? [])
    .filter((r) => r && r.meta_create_claimed_at && !r.meta_campaign_id && !["gepauzeerd", "mislukt"].includes(r.status))
    .map((r) => ({ campaignId: r.id, reden: "creatie_loopt_of_onbekend" }))
}

// Goedkeuringsaanvraag mag starten vanuit 'voorstel' of vanuit een wachtende aanvraag (verbruikt of verlopen token).
// Zo loopt een verbruikt token de flow niet permanent vast.
export function approvalRequestFromStatus(status) {
  if (status === "voorstel" || status === "wacht_op_goedkeuring") return status
  return null
}

// Herkent de killswitch-fout uit een activatie-RPC.
export function isKillswitchBlockMessage(message) {
  const m = String(message ?? "")
  return m.includes("killswitch_actief") || m.includes("killswitch_ontbreekt")
}
