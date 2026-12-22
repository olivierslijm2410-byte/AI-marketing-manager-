// Regressietests voor de killswitch (Codex-review, 10 bevindingen). Gemockte Meta-API, geen echte aanroepen.
// Draaien:  node scripts/test-killswitch.mjs   en   deno run -A scripts/test-killswitch.mjs
import {
  buildAuditRows,
  finalizeOutcome,
  isKillswitchActive,
  planKillswitchOutcome,
} from "../supabase/functions/_shared/killswitch.mjs"
import {
  findMetaCampaignsByMarker,
  markerFor,
  metaCodeText,
  metaRequest,
  pauseOnMeta,
  runWithConcurrency,
} from "../supabase/functions/_shared/meta-ads.mjs"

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

// Response-achtig object met text() zoals de echte fetch-Response.
function res(status, bodyObj) {
  const text = bodyObj === undefined ? "" : JSON.stringify(bodyObj)
  return { ok: status >= 200 && status < 300, status, text: async () => text }
}

// Mock-fetch: geeft per aanroep de volgende respons; bewaart alle aanroepen.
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

// ---------- F3: time-out moet ook het lezen van de body afbreken ----------
{
  // Headers komen binnen, maar de body blijft hangen tot de signal afgebroken wordt.
  const hangingBody = {
    ok: true,
    status: 200,
    text: (signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))),
  }
  const fetchImpl = async (_url, init) => {
    hangingBody.text = () =>
      new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))))
    return hangingBody
  }
  const started = Date.now()
  const r = await metaRequest({ method: "POST", path: "/123", params: { status: "PAUSED" }, token: TOKEN, fetchImpl, timeoutMs: 150 })
  const elapsed = Date.now() - started
  check("F3 vastlopende body wordt na time-out afgebroken", r.kind === "time_out", JSON.stringify(r))
  check("F3 time-out binnen de ingestelde tijd", elapsed < 1000, `${elapsed}ms`)
}

{
  const m = mockFetch([res(200, { success: true }), res(200, { status: "PAUSED" })])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("F3 bevestigd bij PAUSED teruggelezen", r.status === "bevestigd", JSON.stringify(r))
}

{
  const abort = Object.assign(new Error("aborted"), { name: "AbortError" })
  const m = mockFetch([res(200, { success: true }), abort])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("F3 verificatie-time-out -> onbekend, nooit gepauzeerd", r.status === "onbekend", JSON.stringify(r))
}

// ---------- F6: tokens niet in URL's, foutmeldingen geschoond ----------
{
  const m = mockFetch([res(200, { success: true }), res(200, { status: "PAUSED" })])
  await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("F6 token nergens in een URL (POST en GET)", m.calls.every((c) => !c.url.includes(TOKEN)))
  check("F6 token via Authorization-header", m.calls.every((c) => c.init.headers.Authorization === `Bearer ${TOKEN}`))
}

{
  const m = mockFetch([res(400, { error: { code: 190, message: `Token ${TOKEN} verlopen`, error_user_msg: "vrije tekst" } })])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  const dump = JSON.stringify(r)
  check("F6 Meta-foutresultaat bevat alleen de code", r.reden === "meta_fout_190", r.reden)
  check("F6 Meta-foutresultaat bevat geen token of vrije tekst", !dump.includes(TOKEN) && !dump.includes("vrije tekst"), dump)
}

{
  const m = mockFetch([res(400, { error: { code: "<script>", message: "x" } })])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("F6 niet-numerieke code -> meta_fout_onbekend", r.reden === "meta_fout_onbekend", r.reden)
}

{
  check("F6 metaCodeText geeft alleen code", metaCodeText({ error: { code: 17, message: "geheim" } }) === "Meta-fout, code 17")
  check("F6 metaCodeText zonder code is generiek", metaCodeText({ error: { message: "x" } }) === "Meta-fout, geen code")
}

{
  // Netwerkfout die het token in de melding zou dragen: resultaat mag het niet bevatten.
  const m = mockFetch([new Error(`connect failed for ${TOKEN}`)])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("F6 netwerkfout-resultaat bevat geen token", !JSON.stringify(r).includes(TOKEN), JSON.stringify(r))
}

// ---------- F2: herstel van Meta-campagnes zonder lokale ID (marker in de naam) ----------
{
  const prefix = markerFor(USER, "x").replace(/x\]$/, "")
  const m = mockFetch([
    res(200, {
      data: [
        { id: "A1", name: `camp ${markerFor(USER, "c1")}` },
        { id: "XX", name: "andere klant [ref:99999999-0000-0000-0000-000000000000:c9]" },
      ],
      paging: { cursors: { after: "CUR1" }, next: `https://graph.facebook.com/v23.0/act_1/campaigns?access_token=${TOKEN}` },
    }),
    res(200, {
      data: [{ id: "A2", name: `camp2 ${markerFor(USER, "c2")}` }],
      paging: { cursors: { after: "CUR2" } },
    }),
  ])
  const scan = await findMetaCampaignsByMarker({ adAccountId: "act_1", userId: USER, token: TOKEN, fetchImpl: m.fn })
  check("F2 vindt alle campagnes van deze gebruiker over meerdere pagina's", scan.volledig && scan.ids.sort().join() === "A1,A2", JSON.stringify(scan))
  check("F2 negeert campagnes van andere gebruikers", !scan.ids.includes("XX"))
  check("F2 volgt de cursor, niet de paging.next-URL", m.calls[1].url.includes("after=CUR1") && !m.calls[1].url.includes(TOKEN))
  check("F2 marker-filter wordt meegestuurd", m.calls[0].url.includes("filtering="))
  check("F2 prefix bevat gebruikers-ID", prefix.includes(USER))
}

{
  const m = mockFetch([res(500, undefined)])
  const scan = await findMetaCampaignsByMarker({ adAccountId: "act_1", userId: USER, token: TOKEN, fetchImpl: m.fn })
  check("F2 onvolledige scan wordt gemeld (niet stil als compleet)", scan.volledig === false, JSON.stringify(scan))
}

{
  // Oneindige paginering wordt begrensd.
  const endless = () => res(200, { data: [], paging: { cursors: { after: "N" }, next: "x" } })
  const m = mockFetch([endless(), endless(), endless()])
  const scan = await findMetaCampaignsByMarker({ adAccountId: "act_1", userId: USER, token: TOKEN, fetchImpl: m.fn, maxPages: 3 })
  check("F2 maximaal aantal pagina's wordt afgedwongen", scan.volledig === false && scan.reden === "max_paginas_bereikt", JSON.stringify(scan))
}

// ---------- F5: begrensde concurrency en deadline ----------
{
  let active = 0
  let peak = 0
  const items = Array.from({ length: 12 }, (_, i) => i)
  const out = await runWithConcurrency(items, 3, async (i) => {
    active++
    peak = Math.max(peak, active)
    await new Promise((r) => setTimeout(r, 5))
    active--
    return i * 2
  })
  check("F5 concurrency blijft onder de limiet", peak <= 3, `piek ${peak}`)
  check("F5 alle items verwerkt met juiste volgorde", out.every((v, i) => v === i * 2))
}

{
  let t = 0
  const now = () => t
  const items = [1, 2, 3, 4]
  const out = await runWithConcurrency(items, 1, async (i) => {
    t += 100
    return i
  }, { deadlineMs: 150, now })
  const skipped = out.filter((o) => o?.overgeslagen).length
  check("F5 na de deadline wordt geen nieuw werk gestart", skipped >= 1, JSON.stringify(out))
}

// ---------- F4 en F10: gedeeltelijke fouten, correcte status en audit ----------
{
  // Meta bevestigt campagne a, mislukt op b. Database faalt voor a.
  const entries = [
    { campaignId: "a", metaId: "M1", meta: { status: "bevestigd", reden: null } },
    { campaignId: "b", metaId: "M2", meta: { status: "mislukt", reden: "meta_fout_190" } },
  ]
  const fin = finalizeOutcome({ entries, toUpdate: ["a"], updatedIds: [], dbOk: false, scanVolledig: true })
  check("F4 databasefout: geen campagne wordt als gepauzeerd gerapporteerd", fin.paused.length === 0, JSON.stringify(fin.paused))
  check("F4 databasefout: bevestigde campagne staat in niet-bevestigd met reden", fin.missing.some((m) => m.campaign_id === "a" && m.reden === "db_bijwerken_mislukt"))
  check("F4 mislukte Meta-campagne blijft gemeld", fin.missing.some((m) => m.campaign_id === "b" && m.reden === "meta_fout_190"))
  check("F4 gedeeltelijk resultaat is niet volledig", fin.volledig === false)
}

{
  const entries = [{ campaignId: "a", metaId: "M1", meta: { status: "bevestigd", reden: null } }]
  const fin = finalizeOutcome({ entries, toUpdate: ["a"], updatedIds: ["a"], dbOk: true, scanVolledig: true })
  check("F4 volledig succes: campagne gerapporteerd als gepauzeerd", fin.paused.join() === "a" && fin.volledig === true)
}

{
  // Onvolledige orphan-scan mag niet als volledig gerapporteerd worden.
  const entries = [{ campaignId: "a", metaId: "M1", meta: { status: "bevestigd", reden: null } }]
  const fin = finalizeOutcome({ entries, toUpdate: ["a"], updatedIds: ["a"], dbOk: true, scanVolledig: false, scanReden: "lijst_time_out" })
  check("F4 onvolledige scan maakt het resultaat niet volledig", fin.volledig === false && fin.missing.some((m) => m.reden === "orphan_scan_lijst_time_out"))
}

{
  // F10: auditregel 'success' alleen als Meta bevestigd EN database bijgewerkt.
  const entries = [{ campaignId: "a", metaId: "M1", meta: { status: "bevestigd", reden: null } }]
  const rows = buildAuditRows({ userId: USER, entries, toUpdate: ["a"], updatedIds: [], dbOk: false, volledig: false, doelen: 1 })
  const campRow = rows.find((r) => r.ads_campaign_id === "a")
  check("F10 geen 'success' bij databasefout", campRow.result === "failed" && campRow.action === "mislukt", JSON.stringify(campRow))
  check("F10 samenvatting wordt wel geschreven bij databasefout", rows.some((r) => r.ads_campaign_id === null && r.result === "failed"))
}

{
  const rows = buildAuditRows({ userId: USER, entries: [], toUpdate: [], updatedIds: [], dbOk: true, volledig: true, doelen: 0 })
  check("F10 nul campagnes: toch een auditregel", rows.length === 1 && rows[0].action === "kill_switch" && rows[0].result === "success", JSON.stringify(rows))
}

{
  const entries = [{ campaignId: "a", metaId: "M1", meta: { status: "bevestigd", reden: null } }]
  const rows = buildAuditRows({ userId: USER, entries, toUpdate: ["a"], updatedIds: ["a"], dbOk: true, volledig: true, doelen: 1 })
  check("F10 volledig succes: campagnerregel is 'success'", rows[0].result === "success" && rows[0].action === "kill_switch")
}

{
  // Orphan (geen lokale campagne): auditregel zonder campagne-ID, niet lokaal bijgewerkt.
  const entries = [{ campaignId: null, metaId: "ORPH", meta: { status: "bevestigd", reden: null } }]
  const fin = finalizeOutcome({ entries, toUpdate: [], updatedIds: [], dbOk: true, scanVolledig: true })
  check("F4 orphan bevestigd telt niet als lokaal gepauzeerd", fin.paused.length === 0 && fin.volledig === true)
}

// ---------- F7/F8: fail-closed vlag, ook bij ontbrekende rij ----------
function mockSupabase(result) {
  return { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => result }) }) }) }
}

check("F8 rij actief -> actief", (await isKillswitchActive(mockSupabase({ data: { active: true }, error: null }), USER)) === true)
check("F8 rij inactief -> niet actief", (await isKillswitchActive(mockSupabase({ data: { active: false }, error: null }), USER)) === false)
check("F8 ontbrekende rij -> ACTIEF (fail-closed, niet false)", (await isKillswitchActive(mockSupabase({ data: null, error: null }), USER)) === true)
check("F8 active = null -> ACTIEF", (await isKillswitchActive(mockSupabase({ data: { active: null }, error: null }), USER)) === true)
check("F8 databasefout -> ACTIEF", (await isKillswitchActive(mockSupabase({ data: null, error: { message: "x" } }), USER)) === true)
check("F8 exception -> ACTIEF", (await isKillswitchActive({ from: () => { throw new Error("boom") } }, USER)) === true)

// ---------- Basisplanning (regressie) ----------
{
  const plan = planKillswitchOutcome([
    { campaignId: "a", metaId: null, meta: null },
    { campaignId: "b", metaId: "1", meta: { status: "bevestigd", reden: null } },
    { campaignId: "c", metaId: "2", meta: { status: "mislukt", reden: "meta_fout_190" } },
    { campaignId: "d", metaId: "3", meta: { status: "onbekend", reden: "time_out" } },
  ])
  check("basis: lokaal gepauzeerd = a en b", plan.lokaalPauzeren.join() === "a,b")
  check("basis: c en d niet-bevestigd", plan.nietBevestigd.map((n) => n.campaignId).join() === "c,d")
}

if (failures > 0) {
  console.log(`\n${failures} test(s) mislukt, ${passes} geslaagd.`)
  process.exit(1)
}
console.log(`\nAlle ${passes} killswitch-regressietests geslaagd.`)
