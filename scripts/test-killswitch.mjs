// Regressietests voor de killswitch (Codex-review, ronde 1 en 2). Gemockte Meta-API, geen echte aanroepen.
// Draaien:  node scripts/test-killswitch.mjs   en   deno run -A scripts/test-killswitch.mjs
import { existsSync, readFileSync } from "node:fs"
import * as metaAds from "../supabase/functions/_shared/meta-ads.mjs"
import {
  approvalRequestFromStatus,
  buildKillswitchAuditRows,
  campaignUpdateOk,
  creationFailureOutcome,
  manualCheckRows,
  registryWriteOk,
  isKillswitchActive,
  isKillswitchBlockMessage,
  orderPauseTargets,
  summarizeKillswitchRun,
  unresolvedCreations,
} from "../supabase/functions/_shared/killswitch.mjs"
import { killUiAfterDeactivate } from "../src/lib/killswitchUi.js"

const { metaCodeText, metaDeleteConfirmed: metaDeleteConfirmedFn, metaRequest, pauseOnMeta, runWithConcurrency } = metaAds

let failures = 0
let passes = 0
function check(name, condition, detail = "") {
  if (condition) {
    passes++
    console.log(`ok   ${name}`)
  } else {
    failures++
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const TOKEN = "SECRET_TOKEN_XYZ_999"
const USER = "11111111-2222-3333-4444-555555555555"
const OTHER = "99999999-0000-0000-0000-000000000000"

function res(status, bodyObj) {
  const text = bodyObj === undefined ? "" : JSON.stringify(bodyObj)
  return { ok: status >= 200 && status < 300, status, text: async () => text }
}
function rawRes(status, text) {
  return { ok: status >= 200 && status < 300, status, text: async () => text }
}
function mockFetch(responses) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url: String(url), init })
    const next = responses.shift()
    if (next === undefined) throw new Error("mock: geen respons meer")
    if (next instanceof Error) throw next
    return next
  }
  return { fn, calls }
}
const bevestigd = (metaId, campaignId = null, dbOk = true) => ({ metaId, campaignId, meta: { status: "bevestigd", reden: null }, dbOk })

// ---------- Basis: vlag fail-closed ----------
function mockSupabase(result) {
  return { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => result }) }) }) }
}
check("vlag: rij actief -> actief", (await isKillswitchActive(mockSupabase({ data: { active: true }, error: null }), USER)) === true)
check("vlag: rij inactief -> niet actief", (await isKillswitchActive(mockSupabase({ data: { active: false }, error: null }), USER)) === false)
check("vlag: ontbrekende rij -> ACTIEF", (await isKillswitchActive(mockSupabase({ data: null, error: null }), USER)) === true)
check("vlag: databasefout -> ACTIEF", (await isKillswitchActive(mockSupabase({ data: null, error: { message: "x" } }), USER)) === true)
check("vlag: exception -> ACTIEF", (await isKillswitchActive({ from: () => { throw new Error("boom") } }, USER)) === true)

// ---------- F1: ongeldige JSON, ontbrekende data en cursors tellen nooit als bevestigd ----------
check("F1: naamscan is verwijderd (geen scan op naam meer)", !("findMetaCampaignsByMarker" in metaAds) && !("markerFor" in metaAds))
{
  const m = mockFetch([res(200, { success: true }), rawRes(200, "<html>geen json</html>")])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("F1: ongeldige JSON bij verificatie telt niet als bevestigd", r.status !== "bevestigd", JSON.stringify(r))
}
{
  const m = mockFetch([res(200, { success: true }), res(200, { id: "111" })])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("F1: verificatie zonder status-veld telt niet als bevestigd", r.status === "onbekend", JSON.stringify(r))
}

// ---------- Time-out dekt de body ----------
{
  const fetchImpl = async (_url, init) => ({
    ok: true,
    status: 200,
    text: () => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))),
  })
  const started = Date.now()
  const r = await metaRequest({ method: "POST", path: "/123", params: { status: "PAUSED" }, token: TOKEN, fetchImpl, timeoutMs: 150 })
  check("time-out: vastlopende body wordt afgebroken", r.kind === "time_out", JSON.stringify(r))
  check("time-out: binnen de ingestelde tijd", Date.now() - started < 1000)
}

// ---------- Token nooit in URL of resultaat ----------
{
  const m = mockFetch([res(200, { success: true }), res(200, { status: "PAUSED" })])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("token: nergens in een URL", m.calls.every((c) => !c.url.includes(TOKEN)))
  check("token: via Authorization-header", m.calls.every((c) => c.init.headers.Authorization === `Bearer ${TOKEN}`))
  check("token: bevestiging werkt", r.status === "bevestigd")
}
{
  const m = mockFetch([res(400, { error: { code: 190, message: `Token ${TOKEN} verlopen`, error_user_msg: "vrije tekst" } })])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("meta-fout: alleen de code", r.reden === "meta_fout_190", r.reden)
  check("meta-fout: geen token of vrije tekst", !JSON.stringify(r).includes(TOKEN) && !JSON.stringify(r).includes("vrije tekst"))
}
{
  const m = mockFetch([new Error(`connect failed for ${TOKEN}`)])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("netwerkfout: resultaat bevat geen token", !JSON.stringify(r).includes(TOKEN))
  check("metaCodeText: alleen code", metaCodeText({ error: { code: 17, message: "geheim" } }) === "Meta-fout, code 17")
  check("metaCodeText: code + numerieke subcode", metaCodeText({ error: { code: 100, error_subcode: 1487301, message: "geheim" } }) === "Meta-fout, code 100, subcode 1487301")
  check("metaCodeText: niet-numerieke subcode genegeerd", metaCodeText({ error: { code: 100, error_subcode: "x; DROP" } }) === "Meta-fout, code 100")
}

// ---------- F3: eigendom uit het register, niet uit de naam ----------
{
  const rows = [
    { user_id: USER, meta_campaign_id: "M-A", campaign_id: "c1", bevestigd_gepauzeerd_at: null },
    { user_id: OTHER, meta_campaign_id: "M-X", campaign_id: "cX", bevestigd_gepauzeerd_at: null },
    { user_id: USER, meta_campaign_id: "M-B", campaign_id: null, bevestigd_gepauzeerd_at: null },
    { user_id: USER, meta_campaign_id: "", campaign_id: "cE", bevestigd_gepauzeerd_at: null },
  ]
  const ids = orderPauseTargets(rows, USER).map((t) => t.metaId).sort().join()
  check("eigendom: campagne van een andere gebruiker wordt NIET gepauzeerd", !ids.includes("M-X"), ids)
  check("eigendom: lege Meta-ID wordt overgeslagen", ids.split(",").every((x) => x.length > 0), ids)
  check("eigendom: eigen registerrijen tellen mee (ook herstelde zonder lokaal ID)", ids === "M-A,M-B", ids)
  const spoof = orderPauseTargets([{ user_id: OTHER, meta_campaign_id: "M-SPOOF", campaign_id: null }], USER)
  check("eigendom: een naam die een ander claimt, levert geen eigendom op", spoof.length === 0)
}

// ---------- F2: voortgang en volgorde ----------
{
  const rows = [
    { user_id: USER, meta_campaign_id: "M-3", campaign_id: null, bevestigd_gepauzeerd_at: "2026-12-22T10:00:00Z" },
    { user_id: USER, meta_campaign_id: "M-2", campaign_id: null, bevestigd_gepauzeerd_at: null },
    { user_id: USER, meta_campaign_id: "M-1", campaign_id: null, bevestigd_gepauzeerd_at: null },
  ]
  const order = orderPauseTargets(rows, USER).map((t) => t.metaId).join()
  check("voortgang: onbevestigde doelen eerst, bevestigde achteraan", order === "M-1,M-2,M-3", order)
}
{
  // Deadline: een run die op de tijd stuit, markeert de rest als niet-bevestigd (nooit als volledig).
  let t = 0
  const now = () => t
  const out = await runWithConcurrency([1, 2, 3, 4], 1, async (i) => {
    t += 100
    return i
  }, { deadlineMs: 150, now })
  check("tijdbudget: na de deadline start er geen nieuw werk", out.some((o) => o?.overgeslagen), JSON.stringify(out))
  const results = out.map((o, i) => (o?.overgeslagen ? { campaignId: null, metaId: `M-${i}`, meta: { status: "onbekend", reden: "tijdslimiet_bereikt" }, dbOk: true } : bevestigd(`M-${i}`)))
  check("tijdbudget: overgeslagen doelen maken de run onvolledig", summarizeKillswitchRun({ results }).volledig === false)
}
{
  const summary = summarizeKillswitchRun({
    results: [bevestigd("M-1")],
    extraMissing: [{ campaign_id: null, meta_campaign_id: null, status: "onbekend", reden: "register_tijdslimiet" }],
  })
  check("tijdbudget: onvolledige registerpaginering = onvolledige run", summary.volledig === false)
}

// ---------- F4: databasefout = niet gepauzeerd ----------
{
  const s = summarizeKillswitchRun({
    results: [bevestigd("M-1", "a", false), { campaignId: "b", metaId: "M-2", meta: { status: "mislukt", reden: "meta_fout_190" }, dbOk: true }],
  })
  check("F4: databasefout telt niet als gepauzeerd", s.paused.length === 0, JSON.stringify(s.paused))
  check("F4: bevestigde maar niet bijgewerkte campagne staat in niet-bevestigd", s.missing.some((m) => m.campaign_id === "a" && m.reden === "db_bijwerken_mislukt"))
  check("F4: mislukte Meta-campagne blijft gemeld", s.missing.some((m) => m.campaign_id === "b" && m.reden === "meta_fout_190"))
}
check("F4: volledig succes", (() => { const s = summarizeKillswitchRun({ results: [bevestigd("M-1", "a")] }); return s.volledig === true && s.paused.join() === "a" })())

// ---------- F5: lopende creaties blokkeren volledig succes ----------
{
  const rows = [
    { id: "c-run", status: "goedgekeurd", meta_campaign_id: null, meta_create_claimed_at: "2026-12-22T10:00:00Z" },
    { id: "c-done", status: "gepauzeerd", meta_campaign_id: "M-9", meta_create_claimed_at: "2026-12-22T10:00:00Z" },
    { id: "c-failed", status: "mislukt", meta_campaign_id: null, meta_create_claimed_at: "2026-12-22T10:00:00Z" },
    { id: "c-none", status: "goedgekeurd", meta_campaign_id: null, meta_create_claimed_at: null },
  ]
  const unresolved = unresolvedCreations(rows)
  check("creaties: alleen de lopende creatie telt als onopgelost", unresolved.length === 1 && unresolved[0].campaignId === "c-run", JSON.stringify(unresolved))
  const s = summarizeKillswitchRun({ results: [bevestigd("M-1", "a")], unresolved })
  check("creaties: volledig succes wordt NIET gerapporteerd zolang een creatie loopt", s.volledig === false)
  check("creaties: de lopende creatie staat in niet-bevestigd", s.missing.some((m) => m.campaign_id === "c-run" && m.reden === "creatie_loopt_of_onbekend"))
}

// ---------- F6: goedkeuringstoken blokkeert de flow niet permanent ----------
check("goedkeuring: vanuit voorstel toegestaan", approvalRequestFromStatus("voorstel") === "voorstel")
check("goedkeuring: opnieuw aanvragen vanuit wacht_op_goedkeuring toegestaan", approvalRequestFromStatus("wacht_op_goedkeuring") === "wacht_op_goedkeuring")
check("goedkeuring: vanuit goedgekeurd niet toegestaan", approvalRequestFromStatus("goedgekeurd") === null)
check("goedkeuring: killswitch-fouten worden herkend", isKillswitchBlockMessage("killswitch_actief") && isKillswitchBlockMessage("killswitch_ontbreekt"))
check("goedkeuring: andere fout is geen killswitch-fout", !isKillswitchBlockMessage("status_onjuist"))

// ---------- F7: UI-reset na uitschakelen ----------
{
  const reset = killUiAfterDeactivate()
  check("UI: killStep gereset naar idle na uitschakelen", reset.killStep === "idle", JSON.stringify(reset))
  check("UI: oude foutmelding gewist", reset.killError === "")
  check("UI: aantal gepauzeerde campagnes gewist", reset.killPausedCount === null)
}

// ---------- F8: externe Meta-ID in de audit ----------
{
  const rows = buildKillswitchAuditRows({
    userId: USER,
    results: [{ campaignId: null, metaId: "M-ORPHAN", meta: { status: "bevestigd", reden: null }, dbOk: true }],
    volledig: true,
    doelen: 1,
  })
  check("audit: herstelde campagne krijgt het externe Meta-ID", rows[0].new_value?.meta_campaign_id === "M-ORPHAN", JSON.stringify(rows[0]))
  check("audit: herstelde campagne is 'success' als Meta én database kloppen", rows[0].result === "success")
  const failedRows = buildKillswitchAuditRows({
    userId: USER,
    results: [{ campaignId: "a", metaId: "M-FAIL", meta: { status: "mislukt", reden: "meta_fout_190" }, dbOk: true }],
    volledig: false,
    doelen: 1,
  })
  check("audit: mislukte campagne bevat ook het Meta-ID", failedRows[0].new_value?.meta_campaign_id === "M-FAIL" && failedRows[0].result === "failed")
  const dbFail = buildKillswitchAuditRows({ userId: USER, results: [bevestigd("M-OK", "a", false)], volledig: false, doelen: 1 })
  check("audit: databasefout is nooit 'success'", dbFail[0].result === "failed" && dbFail[0].action === "mislukt")
  const empty = buildKillswitchAuditRows({ userId: USER, results: [], volledig: true, doelen: 0 })
  check("audit: nul campagnes geeft toch een samenvattingsregel", empty.length === 1 && empty[0].action === "kill_switch")
}

// ---------- Ronde 3, scenario 1: retry-volgorde. Falende campagnes verdringen andere niet ----------
{
  // Vier doelen; M-1 en M-2 falen altijd. Elke run kan er maar twee aanpakken (tijdbudget).
  const failing = new Set(["M-1", "M-2"])
  const rows = ["M-1", "M-2", "M-3", "M-4", "M-5", "M-6"].map((id) => ({
    user_id: USER, meta_campaign_id: id, campaign_id: null, bevestigd_gepauzeerd_at: null, laatste_poging_at: null,
  }))
  const confirmedOrder = []
  for (let run = 1; run <= 3; run++) {
    const order = orderPauseTargets(rows, USER).slice(0, 2)
    for (const t of order) {
      const row = rows.find((r) => r.meta_campaign_id === t.metaId)
      row.laatste_poging_at = new Date(Date.UTC(2026, 11, 22, 10, run, rows.indexOf(row))).toISOString()
      if (!failing.has(t.metaId)) {
        row.bevestigd_gepauzeerd_at = row.laatste_poging_at
        confirmedOrder.push(t.metaId)
      }
    }
    if (run === 1) check("retry-volgorde: run 1 begint bij M-1 en M-2", order.map((t) => t.metaId).join() === "M-1,M-2", order.map((t) => t.metaId).join())
    if (run === 2) check("retry-volgorde: run 2 kiest de nog niet geprobeerde M-3/M-4 vóór de falende", order.map((t) => t.metaId).join() === "M-3,M-4", order.map((t) => t.metaId).join())
  }
  check("retry-volgorde: alle niet-falende campagnes zijn na 3 runs bereikt", ["M-3", "M-4", "M-5", "M-6"].every((id) => confirmedOrder.includes(id)), confirmedOrder.join())
  check("retry-volgorde: falende campagnes verdringen de rest niet meer", !confirmedOrder.some((id) => failing.has(id)))
}

// ---------- Ronde 3, scenario 2: geen onterechte 'teruggedraaid'-melding ----------
{
  const failed = creationFailureOutcome({ cleanedUp: false })
  check("terugdraaien: mislukte verwijdering wordt NIET als teruggedraaid gemeld", failed.status !== "teruggedraaid", JSON.stringify(failed))
  check("terugdraaien: mislukte verwijdering vraagt handmatige controle", failed.handmatig === true && failed.metaError === "handmatige_controle_nodig")
  check("terugdraaien: nooit volledig succes", failed.volledigSucces === false)
  const ok = creationFailureOutcome({ cleanedUp: true })
  check("terugdraaien: geslaagde verwijdering wordt wel als teruggedraaid gemeld", ok.status === "teruggedraaid" && ok.handmatig === false)
  // Een campagne die handmatige controle vraagt, houdt de noodstop onvolledig.
  const manual = manualCheckRows([{ id: "c-manual", meta_error: "handmatige_controle_nodig" }, { id: "c-ok", meta_error: "eigendom_niet_vastgelegd" }])
  check("terugdraaien: handmatige controle telt mee als onopgelost", manual.length === 1 && manual[0].campaignId === "c-manual")
  const s = summarizeKillswitchRun({ results: [bevestigd("M-1", "a")], unresolved: manual })
  check("terugdraaien: noodstop is niet volledig zolang handmatige controle openstaat", s.volledig === false)
}

// ---------- Ronde 3, scenario 3: database-updates worden gecontroleerd ----------
{
  check("db: fout bij update = niet ok", campaignUpdateOk({ error: { message: "x" }, updatedCount: 0, readOk: true, statusAfter: "afgerond" }) === false)
  check("db: precies één rij bijgewerkt = ok", campaignUpdateOk({ error: null, updatedCount: 1, readOk: false, statusAfter: null }) === true)
  check("db: 0 rijen + niet-toegestane status = NIET ok", campaignUpdateOk({ error: null, updatedCount: 0, readOk: true, statusAfter: "goedgekeurd" }) === false)
  check("db: 0 rijen + toegestane status 'afgerond' (gelezen) = ok", campaignUpdateOk({ error: null, updatedCount: 0, readOk: true, statusAfter: "afgerond" }) === true)
  check("db: 0 rijen + mislukte leesactie = NIET ok", campaignUpdateOk({ error: null, updatedCount: 0, readOk: false, statusAfter: "afgerond" }) === false)
  check("db: 0 rijen + ontbrekende rij (geen status) = NIET ok", campaignUpdateOk({ error: null, updatedCount: 0, readOk: true, statusAfter: undefined }) === false)
  check("db: 0 rijen + onbekende status = NIET ok", campaignUpdateOk({ error: null, updatedCount: 0, readOk: true, statusAfter: "onbekend" }) === false)
  check("db: meer dan één rij = NIET ok", campaignUpdateOk({ error: null, updatedCount: 2, readOk: true, statusAfter: null }) === false)
  check("verwijdering: alleen success:true telt als bevestigd", metaDeleteConfirmedFn({ kind: "ok", body: { success: true } }) === true && metaDeleteConfirmedFn({ kind: "ok", body: {} }) === false && metaDeleteConfirmedFn({ kind: "meta_5xx" }) === false)
  check("db: registerupdate zonder teruggekomen rij = NIET ok", registryWriteOk([]) === false && registryWriteOk(null) === false)
  check("db: registerupdate met één rij = ok", registryWriteOk([{ meta_campaign_id: "M-1" }]) === true)
  // Een campagne die als toegestane noop telt, claimt geen 'gepauzeerd'.
  const noop = summarizeKillswitchRun({ results: [{ campaignId: "a", metaId: "M-1", meta: { status: "bevestigd", reden: null }, dbOk: true, lokaal: "ongewijzigd" }] })
  check("db: toegestane noop is volledig maar niet als gepauzeerd gemeld", noop.volledig === true && noop.paused.length === 0)
  // Voortgang niet opgeslagen: bevestigd op Meta, maar dbOk false -> geen succes gerapporteerd.
  const s = summarizeKillswitchRun({ results: [{ campaignId: "a", metaId: "M-1", meta: { status: "bevestigd", reden: null }, dbOk: false }] })
  check("db: niet opgeslagen voortgang levert GEEN volledig succes", s.volledig === false && s.paused.length === 0)
}

// ---------- F4 migratiegeschiedenis: runner verwijst naar bestaande bestanden met nieuwe versies ----------
{
  const runner = readFileSync(new URL("./test-ads-migrations.sh", import.meta.url), "utf8")
  const files = [...runner.matchAll(/supabase\/migrations\/([\w.-]+\.sql)/g)].map((m) => m[1])
  const verwacht = ["20261222090000_create_ads_tables.sql", "20261222100000_ads_killswitch.sql", "20261223160000_edit_ad_proposals.sql", "20261223170000_ads_atomic_approval.sql", "20261223180000_meta_object_verwijdering.sql", "20261223190000_meta_verwijdering_gestart.sql", "20261225120000_ads_campaign_updated_at.sql"]
  check("migraties: runner verwijst naar de zeven verwachte migratiebestanden", files.length === 7 && verwacht.every((f) => files.includes(f)), files.join(","))
  check("migraties: alle bestanden in de runner bestaan", files.every((f) => existsSync(new URL(`../supabase/migrations/${f}`, import.meta.url))))
  check("migraties: versies liggen na de laatste productie-migratie (20261216212244)", files.every((f) => f.slice(0, 14) > "20261216212244"), files.join(","))
}

if (failures > 0) {
  console.log(`\n${failures} test(s) mislukt, ${passes} geslaagd.`)
  process.exit(1)
}
console.log(`\nAlle ${passes} killswitch-regressietests geslaagd.`)
