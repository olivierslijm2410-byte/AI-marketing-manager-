// Tests voor de killswitch-helper. Gebruikt een gemockte Meta-API, geen echte aanroepen.
// Draaien: node scripts/test-killswitch.mjs
import {
  isKillswitchActive,
  pauseOnMeta,
  planKillswitchOutcome,
} from "../supabase/functions/_shared/killswitch.mjs"

let failures = 0
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`ok   ${name}`)
  } else {
    failures++
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const TOKEN = "SECRET_TOKEN_123"

function jsonRes(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

// Mock die per aanroep de volgende respons teruggeeft en alle aanroepen bewaart.
function mockFetch(responses) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init })
    const next = responses.shift()
    if (next instanceof Error) throw next
    return next
  }
  return { fn, calls }
}

// 1. Bevestigd: POST slaagt en GET teruggelezen status is PAUSED.
{
  const m = mockFetch([jsonRes(200, { success: true }), jsonRes(200, { status: "PAUSED" })])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("bevestigd bij PAUSED teruggelezen", r.status === "bevestigd", JSON.stringify(r))
  check("twee aanroepen: POST dan GET", m.calls.length === 2)
}

// 2. Meta-fout 4xx met numerieke code -> mislukt, code alleen.
{
  const m = mockFetch([jsonRes(400, { error: { code: 190, message: "Token verlopen, details: xyz" } })])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("4xx -> mislukt", r.status === "mislukt")
  check("4xx reden is alleen de code", r.reden === "meta_fout_190", r.reden)
  check("4xx geen vrije Meta-tekst", !JSON.stringify(r).includes("details"))
}

// 3. Niet-numerieke code (mogelijk injectie) -> generieke reden.
{
  const m = mockFetch([jsonRes(400, { error: { code: "<script>x</script>", message: "vrij" } })])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("niet-numerieke code -> meta_fout_onbekend", r.reden === "meta_fout_onbekend", r.reden)
}

// 4. 5xx -> onbekend (kan zijn toegepast).
{
  const m = mockFetch([jsonRes(503, {})])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("5xx -> onbekend", r.status === "onbekend", JSON.stringify(r))
}

// 5. Time-out op POST -> onbekend, nooit bevestigd.
{
  const abort = Object.assign(new Error("aborted"), { name: "AbortError" })
  const m = mockFetch([abort])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("time-out -> onbekend (niet gepauzeerd)", r.status === "onbekend" && r.reden === "time_out", JSON.stringify(r))
}

// 6. POST slaagt, maar GET toont ACTIVE -> onbekend (niet als gepauzeerd tellen).
{
  const m = mockFetch([jsonRes(200, { success: true }), jsonRes(200, { status: "ACTIVE" })])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("niet-bevestigde verificatie -> onbekend", r.status === "onbekend", JSON.stringify(r))
}

// 7. Verificatie-time-out na geslaagde POST -> onbekend.
{
  const abort = Object.assign(new Error("aborted"), { name: "AbortError" })
  const m = mockFetch([jsonRes(200, { success: true }), abort])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  check("verificatie time-out -> onbekend", r.status === "onbekend", JSON.stringify(r))
}

// 8. Geen token -> mislukt, en er wordt niets naar Meta gestuurd.
{
  const m = mockFetch([])
  const r = await pauseOnMeta({ metaId: "111", token: "", fetchImpl: m.fn })
  check("geen token -> mislukt zonder Meta-aanroep", r.status === "mislukt" && m.calls.length === 0, JSON.stringify(r))
}

// 9. Token staat nooit in de URL en nooit in het resultaat.
{
  const m = mockFetch([jsonRes(200, { success: true }), jsonRes(200, { status: "PAUSED" })])
  const r = await pauseOnMeta({ metaId: "111", token: TOKEN, fetchImpl: m.fn })
  const urls = m.calls.map((c) => c.url).join(" ")
  check("token niet in URL", !urls.includes(TOKEN))
  check("token niet in resultaat", !JSON.stringify(r).includes(TOKEN))
}

// 10. planKillswitchOutcome: alleen bevestigd of niet-op-Meta wordt lokaal gepauzeerd.
{
  const plan = planKillswitchOutcome([
    { campaignId: "a", metaId: null, meta: null },
    { campaignId: "b", metaId: "1", meta: { status: "bevestigd", reden: null } },
    { campaignId: "c", metaId: "2", meta: { status: "mislukt", reden: "meta_fout_190" } },
    { campaignId: "d", metaId: "3", meta: { status: "onbekend", reden: "time_out" } },
  ])
  check("lokaal gepauzeerd: a en b", JSON.stringify(plan.lokaalPauzeren) === JSON.stringify(["a", "b"]), JSON.stringify(plan.lokaalPauzeren))
  check("c en d niet lokaal gepauzeerd", plan.nietBevestigd.map((n) => n.campaignId).join() === "c,d")
  check("niet volledig bij onbevestigde campagnes", plan.volledig === false)
}

{
  const plan = planKillswitchOutcome([{ campaignId: "b", metaId: "1", meta: { status: "bevestigd", reden: null } }])
  check("volledig als alles bevestigd is", plan.volledig === true)
}

// 11. Killswitch-vlag: fail-closed bij fouten, alleen expliciet false staat toe.
function mockSupabase(result) {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => result,
        }),
      }),
    }),
  }
}

check("vlag: rij actief -> actief", (await isKillswitchActive(mockSupabase({ data: { active: true }, error: null }), "u")) === true)
check("vlag: rij inactief -> niet actief", (await isKillswitchActive(mockSupabase({ data: { active: false }, error: null }), "u")) === false)
check("vlag: geen rij -> niet actief", (await isKillswitchActive(mockSupabase({ data: null, error: null }), "u")) === false)
check("vlag: databasefout -> ACTIEF (fail-closed)", (await isKillswitchActive(mockSupabase({ data: null, error: { message: "x" } }), "u")) === true)
const throwing = { from: () => { throw new Error("boom") } }
check("vlag: exception -> ACTIEF (fail-closed)", (await isKillswitchActive(throwing, "u")) === true)

if (failures > 0) {
  console.log(`\n${failures} test(s) mislukt.`)
  process.exit(1)
}
console.log("\nAlle killswitch-tests geslaagd.")
