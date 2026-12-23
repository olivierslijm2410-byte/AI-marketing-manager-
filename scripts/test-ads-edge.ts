// End-to-end tests van de echte Edge Functions (pause-all-ad-campaigns en create-meta-campaign).
// Netwerkgrenzen zijn gemockt: de Supabase REST-API en de Meta Graph API leven in geheugen.
// Geen echte aanroepen naar Supabase of Meta.
// Draaien:  deno run -A scripts/test-ads-edge.ts

const ROOT = new URL("../supabase/functions/", import.meta.url)
const SUPA = "https://mock.supabase.test"
const USER = "11111111-2222-3333-4444-555555555555"
const OWNER_BUT_CAMPAIGN = "00000000-0000-0000-0000-00000000000a"

Deno.env.set("SUPABASE_URL", SUPA)
Deno.env.set("SUPABASE_ANON_KEY", "anon-key")
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-key")
Deno.env.set("META_ADS_SYSTEM_USER_TOKEN", "SECRET_META_TOKEN")
Deno.env.set("META_AD_ACCOUNT_ID", "123")

// ---------- In-memory database ----------
type Row = Record<string, any>
let db: Record<string, Row[]> = {}
function resetDb() {
  db = { ads_campaigns: [], ads_meta_objecten: [], ads_audit_log: [], ads_killswitch: [], channels: [], posts: [] }
}

// ---------- Schakelaars voor de mocks ----------
const cfg = {
  registryInsertFails: 0, // aantal (blijvende) insert-fouten in ads_meta_objecten
  campaignPatchZero: false, // update op ads_campaigns geeft 0 rijen
  campaignReadFails: false, // lezen van ads_campaigns.status faalt
  registryPatchZero: false, // alle updates op ads_meta_objecten geven 0 rijen
  registryProgressZero: false, // alleen de voortgangsupdate (bevestigd_gepauzeerd_at) geeft 0 rijen
  deleteResponse: { status: 200, body: { success: true } as unknown },
  metaPauseStatus: {} as Record<string, string>,
  metaCalls: [] as { method: string; path: string; body: string }[],
  newCampaignId: "M-NEW",
}
function resetCfg() {
  cfg.registryInsertFails = 0
  cfg.campaignPatchZero = false
  cfg.campaignReadFails = false
  cfg.registryPatchZero = false
  cfg.registryProgressZero = false
  cfg.deleteResponse = { status: 200, body: { success: true } }
  cfg.metaPauseStatus = {}
  cfg.metaCalls = []
  cfg.newCampaignId = "M-NEW"
}

function json(body: unknown, status = 200): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

// ---------- Supabase REST-mock (PostgREST-subset) ----------
function matches(row: Row, filters: [string, string][]): boolean {
  for (const [col, raw] of filters) {
    const v = row[col] ?? null
    if (raw === "is.null") { if (v !== null) return false; continue }
    if (raw === "not.is.null") { if (v === null) return false; continue }
    if (raw.startsWith("eq.")) { if (String(v) !== raw.slice(3)) return false; continue }
    if (raw.startsWith("in.(")) {
      const list = raw.slice(4, -1).split(",")
      if (!list.includes(String(v))) return false
      continue
    }
    throw new Error(`mock: onbekend filter ${raw}`)
  }
  return true
}

function restHandle(url: URL, method: string, headers: Headers, bodyText: string): Response {
  const path = url.pathname.replace("/rest/v1/", "")
  if (path.startsWith("rpc/")) return rpcHandle(path.slice(4), JSON.parse(bodyText || "{}"))

  const table = path
  if (!db[table]) return json({ message: `mock: onbekende tabel ${table}` }, 404)
  const reserved = new Set(["select", "order", "limit", "offset", "on_conflict"])
  const filters: [string, string][] = []
  for (const [k, v] of url.searchParams) if (!reserved.has(k)) filters.push([k, v])
  const offset = Number(url.searchParams.get("offset") ?? 0)
  const limit = url.searchParams.get("limit")

  // Gedrag per tabel/schakelaar
  if (method === "GET" && table === "ads_campaigns" && cfg.campaignReadFails && url.searchParams.get("select") === "status") {
    return json({ message: "mock: leesfout" }, 500)
  }

  const matched = db[table].filter((r) => matches(r, filters))
  const acceptObject = (headers.get("Accept") ?? "").includes("vnd.pgrst.object")

  if (method === "GET") {
    let rows = matched.slice(offset)
    if (limit !== null) rows = rows.slice(0, Number(limit))
    if (acceptObject) {
      if (rows.length !== 1) return json({ code: "PGRST116", message: "mock: geen of meerdere rijen" }, 406)
      return json(rows[0])
    }
    return json(rows)
  }

  if (method === "PATCH") {
    const patch = JSON.parse(bodyText)
    if (table === "ads_campaigns" && cfg.campaignPatchZero) return json([])
    if (table === "ads_meta_objecten" && cfg.registryPatchZero) return json([])
    if (table === "ads_meta_objecten" && cfg.registryProgressZero && "bevestigd_gepauzeerd_at" in patch) return json([])
    for (const r of matched) Object.assign(r, patch)
    return json(headers.get("Prefer")?.includes("return=representation") ? matched : undefined, headers.get("Prefer")?.includes("return=representation") ? 200 : 204)
  }

  if (method === "POST") {
    const body = JSON.parse(bodyText)
    const items: Row[] = Array.isArray(body) ? body : [body]
    if (table === "ads_meta_objecten" && cfg.registryInsertFails > 0) {
      cfg.registryInsertFails--
      return json({ code: "23505", message: "mock: registratie mislukt" }, 400)
    }
    for (const item of items) {
      if (table === "ads_meta_objecten" && db[table].some((r) => r.meta_campaign_id === item.meta_campaign_id)) {
        return json({ code: "23505", message: "duplicate key" }, 409)
      }
      db[table].push({ ...item })
    }
    return json(undefined, 201)
  }
  return json({ message: `mock: onbekende methode ${method}` }, 400)
}

function killFlag(userId: string): Row | undefined {
  return db.ads_killswitch.find((r) => r.user_id === userId)
}

function rpcHandle(name: string, args: Row): Response {
  const fail = (message: string) => json({ code: "P0001", message }, 400)
  if (name === "ads_set_killswitch") {
    const prev = killFlag(args.p_user_id)
    if (prev) prev.active = args.p_active
    else db.ads_killswitch.push({ user_id: args.p_user_id, active: args.p_active })
    if (args.p_active && prev?.active !== true) {
      for (const r of db.ads_meta_objecten) if (r.user_id === args.p_user_id) r.bevestigd_gepauzeerd_at = null
    }
    return json(args.p_active)
  }
  const assertOff = (userId: string): string | null => {
    const flag = killFlag(userId)
    if (!flag) return "killswitch_ontbreekt"
    if (flag.active) return "killswitch_actief"
    return null
  }
  if (name === "ads_claim_meta_creation") {
    const err = assertOff(args.p_user_id)
    if (err) return fail(err)
    const c = db.ads_campaigns.find((r) => r.id === args.p_campaign_id && r.user_id === args.p_user_id && r.status === "goedgekeurd" && r.meta_campaign_id == null && r.meta_create_claimed_at == null)
    if (!c) return fail("claim_mislukt")
    c.meta_create_claimed_at = new Date().toISOString()
    return json(c)
  }
  if (name === "ads_claim_activation") {
    const err = assertOff(args.p_user_id)
    if (err) return fail(err)
    const c = db.ads_campaigns.find((r) => r.id === args.p_campaign_id && r.user_id === args.p_user_id && r.status === args.p_from_status)
    if (!c) return fail("status_onjuist")
    c.status = args.p_to_status
    return json(c)
  }
  return json({ message: `mock: onbekende rpc ${name}` }, 404)
}

// ---------- Meta Graph-mock ----------
async function metaHandle(url: URL, method: string, bodyText: string, headers: Headers): Promise<Response> {
  if (headers.get("Authorization") !== "Bearer SECRET_META_TOKEN") return json({ error: { code: 190 } }, 401)
  const path = url.pathname.replace(/^\/v23\.0/, "")
  cfg.metaCalls.push({ method, path, body: bodyText })
  if (method === "POST" && /^\/act_\d+\/campaigns$/.test(path)) return json({ id: cfg.newCampaignId })
  if (method === "POST" && /^\/act_\d+\/adsets$/.test(path)) return json({ id: "AS1" })
  if (method === "POST" && /^\/act_\d+\/adcreatives$/.test(path)) return json({ id: "CR1" })
  if (method === "POST" && /^\/act_\d+\/ads$/.test(path)) return json({ id: "AD1" })
  const idMatch = path.match(/^\/([^/]+)$/)
  if (method === "POST" && idMatch) {
    const params = new URLSearchParams(bodyText)
    if (params.get("status") === "DELETED") return json(cfg.deleteResponse.body, cfg.deleteResponse.status)
    return json({ success: true })
  }
  if (method === "GET" && idMatch) {
    const id = decodeURIComponent(idMatch[1])
    return json({ status: cfg.metaPauseStatus[id] ?? "PAUSED" })
  }
  return json({ error: { code: 100 } }, 400)
}

// ---------- fetch-override: alleen mock-hosts ----------
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input.url ?? String(input))
  const method = (init?.method ?? "GET").toUpperCase()
  const headers = new Headers(init?.headers ?? (typeof input !== "string" && input.headers) ?? {})
  const bodyText = typeof init?.body === "string" ? init.body : ""
  if (url.origin === SUPA) {
    if (url.pathname === "/auth/v1/user") {
      return headers.get("Authorization") === "Bearer user-token"
        ? json({ id: USER, aud: "authenticated", role: "authenticated", email: "test@test.local" })
        : json({ message: "invalid" }, 401)
    }
    if (url.pathname.startsWith("/rest/v1/")) return restHandle(url, method, headers, bodyText)
    return json({ message: "mock: onbekend pad" }, 404)
  }
  if (url.hostname === "graph.facebook.com") return metaHandle(url, method, bodyText, headers)
  throw new Error(`mock: onverwachte netwerkaanroep naar ${url.origin}`)
}) as typeof fetch

// ---------- Edge Functions laden (Deno.serve opvangen) ----------
async function loadFunction(name: string): Promise<(req: Request) => Promise<Response>> {
  let handler: any = null
  ;(Deno as any).serve = (h: any) => {
    handler = h
    return { finished: Promise.resolve() }
  }
  await import(new URL(`${name}/index.ts`, ROOT).href)
  if (!handler) throw new Error(`handler niet gevonden voor ${name}`)
  return handler
}

const pauseAll = await loadFunction("pause-all-ad-campaigns")
const createMeta = await loadFunction("create-meta-campaign")

function callFn(handler: (r: Request) => Promise<Response>, body: Row) {
  return handler(
    new Request(`${SUPA}/functions/v1/x`, {
      method: "POST",
      headers: { Authorization: "Bearer user-token", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  )
}

let failures = 0
let passes = 0
function check(name: string, condition: boolean, detail = "") {
  if (condition) {
    passes++
    console.log(`ok   ${name}`)
  } else {
    failures++
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

// Basisstand: vlag actief (zoals na de eerste noodstop), één registrierde campagne.
function seedPause(campaignStatus: string, opts: { campaignExists?: boolean } = {}) {
  resetDb()
  resetCfg()
  db.ads_killswitch.push({ user_id: USER, active: false })
  if (opts.campaignExists !== false) {
    db.ads_campaigns.push({ id: OWNER_BUT_CAMPAIGN, user_id: USER, status: campaignStatus, meta_campaign_id: "M-1", meta_create_claimed_at: null, meta_error: null, name: "c1" })
  }
  db.ads_meta_objecten.push({ meta_campaign_id: "M-1", user_id: USER, campaign_id: OWNER_BUT_CAMPAIGN, bevestigd_gepauzeerd_at: null, laatste_poging_at: null })
}

// ================= Noodstop: nul gewijzigde rijen =================
// S1: campagne heeft status 'goedgekeurd' maar de update raakt 0 rijen. Dat is geen succes.
seedPause("goedgekeurd")
cfg.campaignPatchZero = true
{
  const r = await callFn(pauseAll, {})
  const body = await r.json()
  check("noodstop 0 rijen + niet-toegestane status: geen succes (502)", r.status === 502, `status ${r.status}`)
  check("noodstop 0 rijen + niet-toegestane status: campagne NIET als gepauzeerd gemeld", !(body.campaign_ids ?? []).includes(OWNER_BUT_CAMPAIGN), JSON.stringify(body.campaign_ids))
  check("noodstop 0 rijen + niet-toegestane status: niet volledig", body.volledig === false)
}

// S2: 0 rijen en de statusquery faalt. Ook dan geen succes.
seedPause("goedgekeurd")
cfg.campaignPatchZero = true
cfg.campaignReadFails = true
{
  const r = await callFn(pauseAll, {})
  const body = await r.json()
  check("noodstop 0 rijen + leesfout: geen succes (502)", r.status === 502, `status ${r.status}`)
  check("noodstop 0 rijen + leesfout: geen gepauzeerde campagnes", (body.campaign_ids ?? []).length === 0)
}

// S3: 0 rijen en de campagne bestaat niet meer. Ontbrekende rij is nooit succes.
seedPause("goedgekeurd", { campaignExists: false })
cfg.campaignPatchZero = true
{
  const r = await callFn(pauseAll, {})
  check("noodstop 0 rijen + ontbrekende rij: geen succes (502)", r.status === 502, `status ${r.status}`)
}

// S4: 0 rijen maar expliciet toegestane status ('afgerond'): dat mag wel als succes, zonder 'gepauzeerd' te claimen.
seedPause("afgerond")
cfg.campaignPatchZero = true
{
  const r = await callFn(pauseAll, {})
  const body = await r.json()
  check("noodstop 0 rijen + toegestane status 'afgerond': succes (200)", r.status === 200, `status ${r.status} ${JSON.stringify(body)}`)
  check("noodstop 0 rijen + 'afgerond': niet als gepauzeerd gerapporteerd", (body.campaign_ids ?? []).length === 0)
}

// S5: happy path: precies één rij bijgewerkt -> gepauzeerd en volledig.
seedPause("goedgekeurd")
{
  const r = await callFn(pauseAll, {})
  const body = await r.json()
  check("noodstop happy path: 200 en volledig", r.status === 200 && body.volledig === true, `status ${r.status}`)
  check("noodstop happy path: campagne gemeld als gepauzeerd", (body.campaign_ids ?? []).includes(OWNER_BUT_CAMPAIGN))
  check("noodstop happy path: lokale status is gepauzeerd", db.ads_campaigns[0].status === "gepauzeerd")
}

// ================= Noodstop: database-updates worden gecontroleerd =================
// S6: poging kan niet worden vastgelegd -> Meta wordt niet aangeroepen, geen succes.
seedPause("goedgekeurd")
cfg.registryPatchZero = true
{
  const r = await callFn(pauseAll, {})
  check("voortgang: poging niet vastgelegd = geen succes (502)", r.status === 502, `status ${r.status}`)
  check("voortgang: Meta niet aangeroepen zonder vastgelegde poging", !cfg.metaCalls.some((c) => c.method === "POST" && c.path === "/M-1" && c.body.includes("PAUSED")))
}

// S7: Meta bevestigt, maar de voortgang wordt niet opgeslagen -> geen volledig succes.
seedPause("goedgekeurd")
cfg.registryProgressZero = true
{
  const r = await callFn(pauseAll, {})
  const body = await r.json()
  check("voortgang: niet opgeslagen voortgang = geen volledig succes", r.status === 502 && body.volledig === false, `status ${r.status}`)
  check("voortgang: niet opgeslagen voortgang = niet als gepauzeerd gemeld", (body.campaign_ids ?? []).length === 0)
}

// ================= create-meta-campaign: verwijdering en handmatige controle =================
function seedCreate() {
  resetDb()
  resetCfg()
  db.ads_killswitch.push({ user_id: USER, active: false })
  db.channels.push({ id: "ch1", user_id: USER, instagram_ads_account_id: "ig1", facebook_page_id: "fb1", website_url: "https://example.test" })
  db.posts.push({ id: "p1", user_id: USER, status: "geplaatst", platform_post_id: "IGPOST1" })
  db.ads_campaigns.push({
    id: "cmp1", user_id: USER, channel_id: "ch1", post_id: "p1", name: "Campagne", objective: "verkeer", status: "goedgekeurd",
    lifetime_budget: 100, daily_budget: 10, currency: "EUR", meta_campaign_id: null, meta_create_claimed_at: null, meta_error: null,
  })
}

// C1: registratie faalt, verwijdering geeft 200 ZONDER success -> niet teruggedraaid, handmatige controle.
seedCreate()
cfg.registryInsertFails = 99
cfg.deleteResponse = { status: 200, body: {} }
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  const body = await r.json()
  const c = db.ads_campaigns.find((x) => x.id === "cmp1")!
  check("create C1: HTTP 200 zonder success telt niet als verwijderd (500)", r.status === 500, `status ${r.status}`)
  check("create C1: niet gemeld als teruggedraaid", !String(body.error).includes("is teruggedraaid"), body.error)
  check("create C1: meldt handmatige controle", String(body.error).includes("Handmatige controle"))
  check("create C1: campagne krijgt handmatige_controle_nodig", c.meta_error === "handmatige_controle_nodig" && c.status === "mislukt", JSON.stringify({ s: c.status, e: c.meta_error }))
  check("create C1: Meta-ID vastgelegd op de campagne", c.meta_campaign_id === "M-NEW")

  // C4: de noodstop met de handmatige creatie in de database meldt geen volledig succes.
  cfg.metaCalls = []
  const p = await callFn(pauseAll, {})
  const pb = await p.json()
  check("create C4: noodstop met handmatige controle = 502", p.status === 502, `status ${p.status}`)
  check("create C4: handmatige controle staat in niet-bevestigd", (pb.niet_bevestigd ?? []).some((m: Row) => m.reden === "handmatige_controle_nodig"), JSON.stringify(pb.niet_bevestigd))
}

// C2: registratie faalt, verwijdering bevestigd met success:true -> echt teruggedraaid.
seedCreate()
cfg.registryInsertFails = 99
cfg.deleteResponse = { status: 200, body: { success: true } }
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  const body = await r.json()
  const c = db.ads_campaigns.find((x) => x.id === "cmp1")!
  check("create C2: bevestigde verwijdering = teruggedraaid (500)", r.status === 500 && String(body.error).includes("teruggedraaid"), body.error)
  check("create C2: geen Meta-ID vastgelegd na teruggedraaid", c.meta_campaign_id == null)
  check("create C2: status mislukt met eigendom_niet_vastgelegd", c.meta_error === "eigendom_niet_vastgelegd")
}

// C3: registratie faalt, verwijdering geeft een fout -> handmatige controle.
seedCreate()
cfg.registryInsertFails = 99
cfg.deleteResponse = { status: 500, body: { error: { code: 1 } } }
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  const c = db.ads_campaigns.find((x) => x.id === "cmp1")!
  check("create C3: mislukte verwijdering = handmatige controle (500)", r.status === 500 && String(await r.text()).includes("Handmatige"), `status ${r.status}`)
  check("create C3: handmatige_controle_nodig op de campagne", c.meta_error === "handmatige_controle_nodig")
}

console.log(`\n${failures === 0 ? `Alle ${passes} end-to-end tests geslaagd.` : `${failures} test(s) mislukt, ${passes} geslaagd.`}`)
globalThis.fetch = realFetch
if (failures > 0) Deno.exit(1)
