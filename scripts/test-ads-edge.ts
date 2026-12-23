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
  spendCapOverride: undefined as unknown,
  adsetTargetingOverride: undefined as unknown,
  campaignSpendCap: {} as Record<string, unknown>,
  adsetTargeting: {} as Record<string, unknown>,
  deleteUnconfirmedIds: [] as string[], // Meta-IDs waarvoor de verwijdering NIET wordt bevestigd (HTTP 200 zonder success)
  deletedIds: [] as string[], // IDs die Meta na een bevestigde verwijdering als verwijderd behandelt (pauzeren faalt)
  deletionRecordFails: 0, // aantal mislukte aanroepen van ads_record_meta_deletion
  onPauseVerify: null as null | ((id: string) => void), // haak: draait na de Meta-PAUSED-bevestiging, vóór de databaseupdate
  registryReadFails: false, // lezen van ads_meta_objecten faalt
  gestartFails: false, // schrijven van de cleanup-markering (verwijdering_gestart_at) faalt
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
  cfg.spendCapOverride = undefined
  cfg.adsetTargetingOverride = undefined
  cfg.campaignSpendCap = {}
  cfg.adsetTargeting = {}
  cfg.deleteUnconfirmedIds = []
  cfg.deletedIds = []
  cfg.deletionRecordFails = 0
  cfg.onPauseVerify = null
  cfg.registryReadFails = false
  cfg.gestartFails = false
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
  if (method === "GET" && table === "ads_meta_objecten" && cfg.registryReadFails) {
    return json({ message: "mock: leesfout register" }, 500)
  }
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
    if (table === "ads_meta_objecten" && cfg.gestartFails && "verwijdering_gestart_at" in patch) {
      return json({ message: "mock: markering mislukt" }, 500)
    }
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
  if (name === "ads_record_meta_deletion") {
    if (cfg.deletionRecordFails > 0) {
      cfg.deletionRecordFails--
      return fail("mock: schrijffout register")
    }
    const r = db.ads_meta_objecten.find((x) => x.meta_campaign_id === args.p_meta_campaign_id && x.user_id === args.p_user_id)
    if (!r) return fail("register_onbekend")
    if (args.p_bevestigd) r.verwijderd_bevestigd_at = r.verwijderd_bevestigd_at ?? new Date().toISOString()
    r.verwijder_uitkomsten = args.p_uitkomsten
    return json(1)
  }
  if (name === "ads_approve_campaign") {
    const err = assertOff(args.p_user_id)
    if (err) return fail(err)
    return fail("voorstel_gewijzigd") // in deze tests alleen de killswitch-route nodig
  }
  if (name === "ads_reject_approval") {
    // Afwijzen is bewust GEEN killswitch-controle: alleen token-, eigenaar- en statuscontrole (zoals de SQL).
    const c = db.ads_campaigns.find((r) => r.id === args.p_campaign_id && r.user_id === args.p_user_id)
    if (!c) return fail("token_ongeldig")
    const a = db.ads_audit_log.find((r) => r.approval_token === args.p_token && r.ads_campaign_id === args.p_campaign_id && r.user_id === args.p_user_id && r.action === "goedkeuring_aangevraagd")
    if (!a) return fail("token_ongeldig")
    if (a.approval_token_used_at) return fail("token_gebruikt")
    if (!a.approval_expires_at || new Date(a.approval_expires_at).getTime() <= Date.now()) return fail("token_verlopen")
    if (c.status !== "wacht_op_goedkeuring") return fail("status_onjuist")
    a.approval_token_used_at = new Date().toISOString()
    c.status = "voorstel"
    db.ads_audit_log.push({ user_id: args.p_user_id, ads_campaign_id: c.id, action: "afgewezen", result: "success" })
    return json({ ...c })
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
  if (method === "POST" && /^\/act_\d+\/campaigns$/.test(path)) {
    cfg.campaignSpendCap[cfg.newCampaignId] = new URLSearchParams(bodyText).get("spend_cap")
    return json({ id: cfg.newCampaignId })
  }
  if (method === "POST" && /^\/act_\d+\/adsets$/.test(path)) {
    const t = new URLSearchParams(bodyText).get("targeting")
    cfg.adsetTargeting["AS1"] = t ? JSON.parse(t) : null
    return json({ id: "AS1" })
  }
  if (method === "GET" && path === "/search") {
    const params = new URL(url).searchParams
    const q = params.get("q") ?? ""
    if (params.get("type") === "adgeolocation") {
      return json({ data: q === "Utrecht" ? [{ key: "2409", name: "Utrecht", country_code: "NL", type: "city" }] : [] })
    }
    if (params.get("type") === "adinterest") {
      return json({ data: q.toLowerCase() === "koffie" ? [{ id: "6003", name: "Koffie" }] : [] })
    }
    return json({ data: [] })
  }
  if (method === "GET" && /^\/M-/.test(path) && new URL(url).searchParams.get("fields") === "spend_cap") {
    if (cfg.spendCapOverride === "MISSING") return json({})
    const cap = cfg.spendCapOverride !== undefined ? cfg.spendCapOverride : cfg.campaignSpendCap[decodeURIComponent(path.slice(1))]
    return json({ spend_cap: cap })
  }
  if (method === "GET" && /^\/AS\d+$/.test(path) && new URL(url).searchParams.get("fields") === "targeting") {
    const t = cfg.adsetTargetingOverride !== undefined ? cfg.adsetTargetingOverride : cfg.adsetTargeting[path.slice(1)]
    return json({ targeting: t })
  }
  if (method === "POST" && /^\/act_\d+\/adcreatives$/.test(path)) return json({ id: "CR1" })
  if (method === "POST" && /^\/act_\d+\/ads$/.test(path)) return json({ id: "AD1" })
  const idMatch = path.match(/^\/([^/]+)$/)
  if (method === "POST" && idMatch) {
    const id = decodeURIComponent(idMatch[1])
    const params = new URLSearchParams(bodyText)
    if (params.get("status") === "DELETED") {
      if (cfg.deleteUnconfirmedIds.includes(id)) return json({}, 200) // HTTP 200 zonder success: niet bevestigd
      if (cfg.deleteResponse.status === 200 && (cfg.deleteResponse.body as any)?.success === true) cfg.deletedIds.push(id)
      return json(cfg.deleteResponse.body, cfg.deleteResponse.status)
    }
    // Meta weigert pauzeren van een object dat al verwijderd is.
    if (cfg.deletedIds.includes(id)) return json({ error: { code: 100, message: "Object does not exist" } }, 400)
    return json({ success: true })
  }
  if (method === "GET" && idMatch) {
    const id = decodeURIComponent(idMatch[1])
    if (cfg.onPauseVerify) cfg.onPauseVerify(id)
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
const confirmAd = await loadFunction("confirm-ad-approval")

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
    targeting_json: { locatie: "Utrecht", leeftijd_min: 25, leeftijd_max: 45, interesses: ["koffie"] },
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

// ================= create-meta-campaign: doelgroep en budgetbegrenzing =================
const metaCampaignPosts = () => cfg.metaCalls.filter((c) => c.method === "POST" && /^\/act_\d+\/campaigns$/.test(c.path))

// T1: happy path: doelgroep en spend_cap komen op Meta, en de controles slagen.
seedCreate()
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  const body = await r.json()
  check("doelgroep T1: happy path slaagt (200)", r.status === 200, `status ${r.status} ${JSON.stringify(body)}`)
  const adsetPost = cfg.metaCalls.find((c) => c.method === "POST" && /^\/act_\d+\/adsets$/.test(c.path))
  const targeting = adsetPost ? JSON.parse(new URLSearchParams(adsetPost.body).get("targeting") ?? "null") : null
  check("doelgroep T1: locatie wordt als stad-ID verstuurd (Utrecht = 2409)", JSON.stringify(targeting?.geo_locations?.cities) === JSON.stringify([{ key: "2409" }]), JSON.stringify(targeting))
  check("doelgroep T1: leeftijd 25-45 wordt verstuurd (niet de vaste 18-65)", targeting?.age_min === 25 && targeting?.age_max === 45, JSON.stringify(targeting))
  check("doelgroep T1: interesse Koffie wordt als flexible_spec verstuurd", targeting?.flexible_spec?.[0]?.interests?.[0]?.id === "6003", JSON.stringify(targeting))
  check("doelgroep T1: geen hardcoded land NL meer in targeting", targeting?.geo_locations?.countries === undefined)
  check("budget T1: spend_cap = lifetime-budget in centen (10000)", cfg.campaignSpendCap["M-NEW"] === "10000", JSON.stringify(cfg.campaignSpendCap))
}

// T2: spend_cap op Meta wijkt af -> niets verder aanmaken, campagne teruggedraaid, geen succes.
seedCreate()
cfg.spendCapOverride = 999999
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  const c = db.ads_campaigns.find((x) => x.id === "cmp1")!
  check("budget T2: afwijkende spend_cap = geen succes (502)", r.status === 502, `status ${r.status}`)
  check("budget T2: geen advertentieset aangemaakt", !cfg.metaCalls.some((x) => x.method === "POST" && /adsets$/.test(x.path)))
  check("budget T2: campagne teruggedraaid bij Meta", cfg.metaCalls.some((x) => x.method === "POST" && x.path === "/M-NEW" && x.body.includes("DELETED")))
  check("budget T2: status mislukt met spend_cap_onbevestigd", c.status === "mislukt" && String(c.meta_error).startsWith("spend_cap_onbevestigd"), JSON.stringify({ s: c.status, e: c.meta_error }))
}

// T3: Meta slaat de doelgroep anders op dan gevraagd -> teruggedraaid, geen advertentie.
seedCreate()
cfg.adsetTargetingOverride = { age_min: 18, age_max: 65, geo_locations: { cities: [{ key: "2409" }] } }
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  const c = db.ads_campaigns.find((x) => x.id === "cmp1")!
  check("doelgroep T3: afwijkende targeting = geen succes (502)", r.status === 502, `status ${r.status}`)
  check("doelgroep T3: geen advertentie aangemaakt", !cfg.metaCalls.some((x) => x.method === "POST" && /\/ads$/.test(x.path)))
  check("doelgroep T3: advertentieset en campagne teruggedraaid", cfg.metaCalls.filter((x) => x.body.includes("DELETED")).length >= 2)
  check("doelgroep T3: status mislukt met targeting_onbevestigd", String(c.meta_error).startsWith("targeting_onbevestigd"), String(c.meta_error))
}

// T4: locatie niet gevonden -> 400, er wordt NIETS op Meta aangemaakt (ook geen campagne).
seedCreate()
db.ads_campaigns[0].targeting_json = { locatie: "Nergensdorp", leeftijd_min: 25, leeftijd_max: 45, interesses: ["koffie"] }
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  check("doelgroep T4: onbekende locatie = 400", r.status === 400, `status ${r.status}`)
  check("doelgroep T4: geen Meta-campagne aangemaakt", metaCampaignPosts().length === 0)
  check("doelgroep T4: campagne niet in een aanmaak-claim gezet", db.ads_campaigns[0].meta_create_claimed_at == null)
}

// T5: interesse niet gevonden -> 400, er wordt NIETS op Meta aangemaakt.
seedCreate()
db.ads_campaigns[0].targeting_json = { locatie: "Utrecht", leeftijd_min: 25, leeftijd_max: 45, interesses: ["onbekend ding"] }
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  check("doelgroep T5: onbekende interesse = 400", r.status === 400, `status ${r.status}`)
  check("doelgroep T5: geen Meta-campagne aangemaakt", metaCampaignPosts().length === 0)
}

// T6: ongeldige doelgroep (leeftijd 17) -> 400 zonder Meta-aanroep.
seedCreate()
db.ads_campaigns[0].targeting_json = { locatie: "Utrecht", leeftijd_min: 17, leeftijd_max: 45, interesses: [] }
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  check("doelgroep T6: ongeldige leeftijd = 400 zonder Meta-aanroep", r.status === 400 && cfg.metaCalls.length === 0, `status ${r.status}`)
}

// ================= budget en doelgroep: strikte controles =================
// B1-B3: ongeldig budget wordt geweigerd VÓÓR er iets op Meta gebeurt.
for (const [label, budget] of [["subcent 10.005", 10.005], ["nul", 0], ["negatief", -5]] as const) {
  seedCreate()
  db.ads_campaigns[0].lifetime_budget = budget
  cfg.metaCalls = []
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  check(`budget B: ${label} = 400`, r.status === 400, `status ${r.status}`)
  check(`budget B: ${label} = geen enkele Meta-aanroep`, cfg.metaCalls.length === 0, JSON.stringify(cfg.metaCalls.map((c) => c.path)))
}

// B4-B6: Meta geeft geen geldige spend_cap terug (ontbrekend, null, nul) -> teruggedraaid, geen advertentie.
for (const [label, cap] of [["ontbrekend", "MISSING"], ["null", null], ["nul", 0]] as const) {
  seedCreate()
  cfg.spendCapOverride = cap as unknown
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  const c = db.ads_campaigns.find((x) => x.id === "cmp1")!
  check(`budget B: spend_cap ${label} = geen succes (502)`, r.status === 502, `status ${r.status}`)
  check(`budget B: spend_cap ${label} = geen advertentieset`, !cfg.metaCalls.some((x) => x.method === "POST" && /adsets$/.test(x.path)))
  check(`budget B: spend_cap ${label} = campagne teruggedraaid`, cfg.metaCalls.some((x) => x.method === "POST" && x.path === "/M-NEW" && x.body.includes("DELETED")))
  check(`budget B: spend_cap ${label} = status mislukt`, c.status === "mislukt" && String(c.meta_error).startsWith("spend_cap_onbevestigd"), String(c.meta_error))
}

// T7: regressie: juiste stad plus land US op de advertentieset -> afwijking, teruggedraaid, geen succes.
seedCreate()
cfg.adsetTargetingOverride = { age_min: 25, age_max: 45, geo_locations: { cities: [{ key: "2409" }], countries: ["US"] }, flexible_spec: [{ interests: [{ id: "6003", name: "Koffie" }] }] }
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  const c = db.ads_campaigns.find((x) => x.id === "cmp1")!
  check("doelgroep T7: stad + US = geen succes (502)", r.status === 502, `status ${r.status}`)
  check("doelgroep T7: geen advertentie aangemaakt", !cfg.metaCalls.some((x) => x.method === "POST" && /\/ads$/.test(x.path)))
  check("doelgroep T7: status mislukt met targeting_onbevestigd", String(c.meta_error).startsWith("targeting_onbevestigd"), String(c.meta_error))
}

// ================= Dagbudget, strikte targeting, opruimen en afwijzen tijdens killswitch =================
// D1-D3: ongeldig dagbudget of dagbudget boven lifetime wordt geweigerd VÓÓR Meta.
for (const [label, daily] of [["nul", 0], ["subcent 5.005", 5.005], ["hoger dan lifetime (150 > 100)", 150]] as const) {
  seedCreate()
  db.ads_campaigns[0].daily_budget = daily
  cfg.metaCalls = []
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  check(`dagbudget D: ${label} = 400`, r.status === 400, `status ${r.status}`)
  check(`dagbudget D: ${label} = geen Meta-aanroep`, cfg.metaCalls.length === 0, JSON.stringify(cfg.metaCalls.map((c) => c.path)))
}

// D4: geldig dagbudget (10 <= 100) gaat als gehele centen naar de advertentieset.
seedCreate()
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  const adsetPost = cfg.metaCalls.find((c) => c.method === "POST" && /^\/act_\d+\/adsets$/.test(c.path))
  check("dagbudget D4: geldig dagbudget = 200", r.status === 200, `status ${r.status}`)
  check("dagbudget D4: daily_budget op de adset = 1000 centen", new URLSearchParams(adsetPost?.body ?? "").get("daily_budget") === "1000", adsetPost?.body ?? "")
}

// T8: automatisering die de doelgroep verbreedt (Advantage+) -> afwijking, teruggedraaid.
seedCreate()
cfg.adsetTargetingOverride = { age_min: 25, age_max: 45, geo_locations: { cities: [{ key: "2409" }], location_types: ["home", "recent"] }, flexible_spec: [{ interests: [{ id: "6003", name: "Koffie" }] }], targeting_automation: { advantage_audience: 1 } }
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  const c = db.ads_campaigns.find((x) => x.id === "cmp1")!
  check("doelgroep T8: Advantage+ verbreding = 502", r.status === 502, `status ${r.status}`)
  check("doelgroep T8: afwijking genoemd", String(c.meta_error).includes("targeting_automation"), String(c.meta_error))
}

// O1: opruimen BEVESTIGD (success:true) -> pas dan melden we teruggedraaid.
seedCreate()
cfg.adsetTargetingOverride = { age_min: 18, age_max: 65, geo_locations: { cities: [{ key: "2409" }], location_types: ["home", "recent"] }, flexible_spec: [{ interests: [{ id: "6003", name: "Koffie" }] }], targeting_automation: { advantage_audience: 0 } }
cfg.deleteResponse = { status: 200, body: { success: true } }
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  const body = await r.json()
  const c = db.ads_campaigns.find((x) => x.id === "cmp1")!
  check("opruim O1: bevestigd = teruggedraaid gemeld", r.status === 502 && String(body.error).includes("zijn teruggedraaid"), body.error)
  check("opruim O1: status mislukt met targeting_onbevestigd", String(c.meta_error).startsWith("targeting_onbevestigd"), String(c.meta_error))
}

// O2: opruimen NIET bevestigd (HTTP 200 zonder success) -> NIET als teruggedraaid melden, handmatige controle, registratie blijft.
seedCreate()
cfg.adsetTargetingOverride = { age_min: 18, age_max: 65, geo_locations: { cities: [{ key: "2409" }], location_types: ["home", "recent"] }, flexible_spec: [{ interests: [{ id: "6003", name: "Koffie" }] }], targeting_automation: { advantage_audience: 0 } }
cfg.deleteResponse = { status: 200, body: {} }
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  const body = await r.json()
  const c = db.ads_campaigns.find((x) => x.id === "cmp1")!
  check("opruim O2: niet bevestigd = geen teruggedraaid-melding", !String(body.error).includes("zijn teruggedraaid") && String(body.error).includes("NIET bevestigd"), body.error)
  check("opruim O2: handmatige controle (500)", r.status === 500, `status ${r.status}`)
  check("opruim O2: campagne krijgt handmatige_controle_nodig", c.meta_error === "handmatige_controle_nodig" && c.status === "mislukt", JSON.stringify({ s: c.status, e: c.meta_error }))
  check("opruim O2: Meta-ID blijft staan", c.meta_campaign_id === "M-NEW")
  check("opruim O2: registratie blijft staan", db.ads_meta_objecten.some((x) => x.meta_campaign_id === "M-NEW"))
  check("opruim O2: audit bevat niet-bevestigde verwijdering", db.ads_audit_log.some((x) => String(x.meta_error ?? "").includes("niet bevestigd verwijderd")))
}

// O3: spend_cap ontbreekt én opruimen niet bevestigd -> handmatige controle, geen teruggedraaid-melding.
seedCreate()
cfg.spendCapOverride = "MISSING"
cfg.deleteResponse = { status: 500, body: { error: { code: 1 } } }
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  const body = await r.json()
  const c = db.ads_campaigns.find((x) => x.id === "cmp1")!
  check("opruim O3: spend_cap-fout zonder bevestigde verwijdering = 500 handmatig", r.status === 500 && String(body.error).includes("NIET bevestigd"), body.error)
  check("opruim O3: Meta-ID wordt vastgelegd voor de noodstop", c.meta_campaign_id === "M-NEW", String(c.meta_campaign_id))
}

// K1-K3: bevestigingsroute tijdens een actieve killswitch.
const KUSER = USER
function seedConfirm(status: string, verlopen = false) {
  resetDb()
  resetCfg()
  db.ads_killswitch.push({ user_id: KUSER, active: true })
  db.ads_campaigns.push({ id: "cmpK", user_id: KUSER, status, name: "K", lifetime_budget: 100, daily_budget: 10, targeting_json: {} })
  db.ads_audit_log.push({
    user_id: KUSER, ads_campaign_id: "cmpK", action: "goedkeuring_aangevraagd", approval_token: "tok-K",
    approval_expires_at: verlopen ? new Date(Date.now() - 60000).toISOString() : new Date(Date.now() + 900000).toISOString(),
    approval_token_used_at: null, proposed_value: {},
  })
}
async function callConfirm(body: Row, userToken = "user-token") {
  return confirmAd(new Request(`${SUPA}/functions/v1/x`, {
    method: "POST",
    headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }))
}
// K1: afwijzen tijdens killswitch -> 200, token verbruikt, campagne terug naar voorstel.
seedConfirm("wacht_op_goedkeuring")
{
  const r = await callConfirm({ campaign_id: "cmpK", approval_token: "tok-K", decision: "afwijzen" })
  const c = db.ads_campaigns.find((x) => x.id === "cmpK")!
  check("killswitch K1: afwijzen tijdens killswitch = 200", r.status === 200, `status ${r.status} ${await r.clone().text()}`)
  check("killswitch K1: campagne terug naar voorstel", c.status === "voorstel", c.status)
  check("killswitch K1: token verbruikt", db.ads_audit_log[0].approval_token_used_at != null)
}
// K2: goedkeuren tijdens killswitch blijft geblokkeerd (423), status ongewijzigd.
seedConfirm("wacht_op_goedkeuring")
{
  const r = await callConfirm({ campaign_id: "cmpK", approval_token: "tok-K", decision: "goedkeuren", approved_value: { name: "K", lifetime_budget: 100, daily_budget: 10 } })
  const c = db.ads_campaigns.find((x) => x.id === "cmpK")!
  check("killswitch K2: goedkeuren tijdens killswitch = 423", r.status === 423, `status ${r.status}`)
  check("killswitch K2: status ongewijzigd", c.status === "wacht_op_goedkeuring", c.status)
}
// K3: afwijzen door een andere eigenaar tijdens killswitch -> geweigerd (eigenaarscontrole blijft).
seedConfirm("wacht_op_goedkeuring")
{
  const r = await callConfirm({ campaign_id: "cmpK", approval_token: "tok-K", decision: "afwijzen" }, "other-token")
  check("killswitch K3: niet-ingelogde/andere eigenaar = 401", r.status === 401, `status ${r.status}`)
  const c = db.ads_campaigns.find((x) => x.id === "cmpK")!
  check("killswitch K3: status ongewijzigd", c.status === "wacht_op_goedkeuring")
}

// ================= Verwijderde campagnes en de killswitch =================
const pausedOn = (id: string) => cfg.metaCalls.filter((c) => c.method === "POST" && c.path === `/${id}` && c.body.includes("PAUSED")).length
const mismatchTargeting = { age_min: 18, age_max: 65, geo_locations: { cities: [{ key: "2409" }], location_types: ["home", "recent"] }, flexible_spec: [{ interests: [{ id: "6003", name: "Koffie" }] }], targeting_automation: { advantage_audience: 0 } }
const registerOf = (id: string) => db.ads_meta_objecten.find((x) => x.meta_campaign_id === id)

// V1: bevestigde cleanup (campagne verwijderd) gevolgd door de killswitch -> volledig succes, geen PAUSED op het verwijderde ID.
seedCreate()
cfg.spendCapOverride = "MISSING"
cfg.deleteResponse = { status: 200, body: { success: true } }
{
  const c1 = await callFn(createMeta, { campaign_id: "cmp1" })
  check("verwijder V1: create meldt bevestigd teruggedraaid (502)", c1.status === 502 && String((await c1.json()).error).includes("zijn teruggedraaid"))
  check("verwijder V1: register bewaart verwijderstatus", registerOf("M-NEW")?.verwijderd_bevestigd_at != null)
  check("verwijder V1: register bewaart uitkomst per object", (registerOf("M-NEW")?.verwijder_uitkomsten ?? []).some((u: Row) => u.id === "M-NEW" && u.bevestigd === true))
  cfg.metaCalls = []
  const k = await callFn(pauseAll, {})
  const kb = await k.json()
  check("verwijder V1: killswitch na bevestigde verwijdering = 200 volledig", k.status === 200 && kb.volledig === true, `status ${k.status} ${JSON.stringify(kb)}`)
  check("verwijder V1: geen PAUSED-aanroep voor het verwijderde ID", pausedOn("M-NEW") === 0, JSON.stringify(cfg.metaCalls.map((c) => c.method + " " + c.path)))
}

// V2: onbevestigde verwijdering blijft zichtbaar: de killswitch pauzeert het ID alsnog.
seedCreate()
cfg.spendCapOverride = "MISSING"
cfg.deleteResponse = { status: 200, body: {} }
{
  await callFn(createMeta, { campaign_id: "cmp1" })
  check("verwijder V2: onbevestigde verwijdering wordt NIET als verwijderd gemarkeerd", registerOf("M-NEW")?.verwijderd_bevestigd_at == null)
  cfg.metaCalls = []
  const k = await callFn(pauseAll, {})
  check("verwijder V2: killswitch blijft het ID aanpakken (PAUSED-poging)", pausedOn("M-NEW") === 1, JSON.stringify(cfg.metaCalls.map((c) => c.method + " " + c.path)))
  const kb2 = await k.json()
  check("verwijder V2: onbevestigde verwijdering blijft zichtbaar: killswitch = 502 met handmatige controle", k.status === 502 && kb2.volledig === false && (kb2.niet_bevestigd ?? []).some((m: Row) => m.reden === "handmatige_controle_nodig"), `status ${k.status} ${JSON.stringify(kb2.niet_bevestigd)}`)
}

// V3: campagne verwijderd, advertentieset niet -> handmatige controle; de campagne wordt niet overgeslagen zonder onderdelen.
seedCreate()
cfg.adsetTargetingOverride = { ...mismatchTargeting, age_min: 25 }
cfg.deleteUnconfirmedIds = ["AS1"]
cfg.deleteResponse = { status: 200, body: { success: true } }
{
  const c1 = await callFn(createMeta, { campaign_id: "cmp1" })
  const b1 = await c1.json()
  check("verwijder V3: create meldt verwijderd-maar-onderdeel-open (500)", c1.status === 500 && String(b1.error).includes("niet alle onderdelen") && String(b1.error).includes("AS1"), `${c1.status} ${b1.error}`)
  const r = registerOf("M-NEW")
  check("verwijder V3: campagne is in register als verwijderd", r?.verwijderd_bevestigd_at != null)
  check("verwijder V3: onderdeel AS1 apart vastgelegd als niet verwijderd", (r?.verwijder_uitkomsten ?? []).some((u: Row) => u.id === "AS1" && u.bevestigd === false))
  cfg.metaCalls = []
  const k = await callFn(pauseAll, {})
  const kb = await k.json()
  check("verwijder V3: killswitch = onvolledig (502)", k.status === 502 && kb.volledig === false, `status ${k.status}`)
  check("verwijder V3: killswitch toont handmatige controle met meta-id", (kb.niet_bevestigd ?? []).some((m: Row) => m.reden === "handmatige_controle_nodig" && m.meta_campaign_id === "M-NEW"), JSON.stringify(kb.niet_bevestigd))
  check("verwijder V3: geen PAUSED op de verwijderde campagne", pausedOn("M-NEW") === 0)
}

// V4: databasefout bij het vastleggen van de verwijdering -> geen onterecht succes; killswitch ziet het ID nog.
seedCreate()
cfg.spendCapOverride = "MISSING"
cfg.deleteResponse = { status: 200, body: { success: true } }
cfg.deletionRecordFails = 1
{
  const c1 = await callFn(createMeta, { campaign_id: "cmp1" })
  const b1 = await c1.json()
  check("verwijder V4: registerfout is geen teruggedraaid-melding (500)", c1.status === 500 && !String(b1.error).includes("zijn teruggedraaid") && String(b1.error).includes("database"), `${c1.status} ${b1.error}`)
  check("verwijder V4: register niet als verwijderd gemarkeerd", registerOf("M-NEW")?.verwijderd_bevestigd_at == null)
  cfg.metaCalls = []
  const k = await callFn(pauseAll, {})
  check("verwijder V4: killswitch probeert het ID alsnog en meldt de fout (502)", pausedOn("M-NEW") === 1 && k.status === 502, `status ${k.status}`)
}

// V5: herhaalde killswitch na een bevestigde verwijdering blijft volledig en roept Meta niet opnieuw aan.
seedCreate()
cfg.spendCapOverride = "MISSING"
cfg.deleteResponse = { status: 200, body: { success: true } }
{
  await callFn(createMeta, { campaign_id: "cmp1" })
  const a = await callFn(pauseAll, {})
  cfg.metaCalls = []
  const b = await callFn(pauseAll, {})
  check("verwijder V5: herhaalde killswitch = 200 volledig", a.status === 200 && b.status === 200 && (await b.json()).volledig === true)
  check("verwijder V5: herhaalde killswitch raakt het verwijderde ID niet aan", pausedOn("M-NEW") === 0)
}

// V6: gelijktijdige killswitch-verzoeken na bevestigde verwijdering blijven veilig.
seedCreate()
cfg.spendCapOverride = "MISSING"
cfg.deleteResponse = { status: 200, body: { success: true } }
{
  await callFn(createMeta, { campaign_id: "cmp1" })
  cfg.metaCalls = []
  const [x, y] = await Promise.all([callFn(pauseAll, {}), callFn(pauseAll, {})])
  check("verwijder V6: gelijktijdige killswitch-verzoeken = beide 200", x.status === 200 && y.status === 200, `${x.status} ${y.status}`)
  check("verwijder V6: gelijktijdig geen PAUSED op het verwijderde ID", pausedOn("M-NEW") === 0)
}

// T9: onbevestigde targeting (ontbrekende automation en location_types) -> stoppen vóór de creative en de advertentie.
seedCreate()
cfg.adsetTargetingOverride = { age_min: 25, age_max: 45, geo_locations: { cities: [{ key: "2409" }] }, flexible_spec: [{ interests: [{ id: "6003", name: "Koffie" }] }] }
{
  const r = await callFn(createMeta, { campaign_id: "cmp1" })
  check("targeting T9: onbevestigde targeting = 502", r.status === 502, `status ${r.status}`)
  check("targeting T9: geen creative aangemaakt", !cfg.metaCalls.some((x) => x.method === "POST" && /adcreatives$/.test(x.path)))
  check("targeting T9: geen advertentie aangemaakt", !cfg.metaCalls.some((x) => x.method === "POST" && /\/ads$/.test(x.path)))
  check("targeting T9: afwijking benoemt location_types en targeting_automation", String(db.ads_campaigns[0].meta_error).includes("location_types") && String(db.ads_campaigns[0].meta_error).includes("targeting_automation"), String(db.ads_campaigns[0].meta_error))
}

// ================= Race: cleanup tussen de Meta-PAUSED-bevestiging en de databaseupdate =================
// Deterministisch: de haak (onPauseVerify) voert de gelijktijdige cleanup uit op het exacte moment.
function seedRace(campStatus = "goedgekeurd", metaErr: string | null = null) {
  resetDb()
  resetCfg()
  db.ads_killswitch.push({ user_id: USER, active: false })
  db.ads_campaigns.push({ id: "cmpR", user_id: USER, status: campStatus, meta_error: metaErr, meta_campaign_id: "M-R", name: "R", lifetime_budget: 100, daily_budget: 10 })
  db.ads_meta_objecten.push({ meta_campaign_id: "M-R", user_id: USER, campaign_id: "cmpR", bevestigd_gepauzeerd_at: null, laatste_poging_at: null, verwijderd_bevestigd_at: null, verwijder_uitkomsten: [] })
}
// Simuleert cleanup die de campagne verwijdert (Meta bevestigt) en het register + campagne bijwerkt.
function cleanupTussen(uitkomsten: Row[], campMetaError: string) {
  return (id: string) => {
    if (id !== "M-R" || !cfg.onPauseVerify) return
    cfg.onPauseVerify = null
    const r = db.ads_meta_objecten.find((x) => x.meta_campaign_id === "M-R")
    if (r) { r.verwijderd_bevestigd_at = new Date().toISOString(); r.verwijder_uitkomsten = uitkomsten }
    const c = db.ads_campaigns.find((x) => x.id === "cmpR")
    if (c) { c.status = "mislukt"; c.meta_error = campMetaError }
  }
}
const open = [{ id: "M-R", label: "campagne", bevestigd: true }, { id: "AS1", label: "advertentieset", bevestigd: false }]
const alles = [{ id: "M-R", label: "campagne", bevestigd: true }, { id: "AS1", label: "advertentieset", bevestigd: true }]

// RC1: cleanup na PAUSED met open onderdeel -> volledig:false, open ID's zichtbaar, geen succes.
seedRace()
cfg.onPauseVerify = cleanupTussen(open, "handmatige_controle_nodig")
{
  const r = await callFn(pauseAll, {})
  const b = await r.json()
  check("race RC1: open onderdeel = geen 200", r.status !== 200, `status ${r.status}`)
  check("race RC1: volledig = false", b.volledig === false, JSON.stringify(b))
  check("race RC1: open object-ID AS1 in niet_bevestigd", (b.niet_bevestigd ?? []).some((m: Row) => m.reden === "handmatige_controle_nodig" && (m.objecten ?? []).includes("AS1")), JSON.stringify(b.niet_bevestigd))
  check("race RC1: campagne niet als gepauzeerd gemeld", !(b.campaign_ids ?? []).includes("cmpR"))
}

// RC2: dezelfde race, volledig bevestigde verwijdering -> overslaan, geen fout, geen handmatige controle.
seedRace()
cfg.onPauseVerify = cleanupTussen(alles, "targeting_onbevestigd")
{
  const r = await callFn(pauseAll, {})
  const b = await r.json()
  check("race RC2: volledig bevestigde verwijdering = 200", r.status === 200 && b.volledig === true, `status ${r.status} ${JSON.stringify(b)}`)
  check("race RC2: geen PAUSED na verwijdering (alleen de ene poging vóór de haak)", cfg.metaCalls.filter((c) => c.method === "POST" && c.path === "/M-R").length === 1)
}

// RC3: registerleesfout én voortgangsschrijffout na de PAUSED-bevestiging -> nooit volledig succes.
seedRace()
cfg.onPauseVerify = (id) => { if (id === "M-R") { cfg.onPauseVerify = null; cfg.registryProgressZero = true; cfg.registryReadFails = true } }
{
  const r = await callFn(pauseAll, {})
  const b = await r.json()
  check("race RC3: lees- en schrijffout = geen 200", r.status !== 200 && b.volledig === false, `status ${r.status}`)
}

// RC4: alleen de voortgangsschrijf faalt (nul rijen), het register is leesbaar en de rij is niet verwijderd -> geen succes.
seedRace()
cfg.onPauseVerify = (id) => { if (id === "M-R") { cfg.onPauseVerify = null; cfg.registryProgressZero = true } }
{
  const r = await callFn(pauseAll, {})
  check("race RC4: voortgang niet opgeslagen = 502 volledig false", r.status === 502 && (await r.clone().json()).volledig === false, `status ${r.status}`)
}

// RC5: ontbrekende registerrij na de PAUSED-bevestiging -> nooit volledig succes.
seedRace()
cfg.onPauseVerify = (id) => { if (id === "M-R") { cfg.onPauseVerify = null; db.ads_meta_objecten.length = 0 } }
{
  const r = await callFn(pauseAll, {})
  check("race RC5: ontbrekende rij = geen 200", r.status !== 200, `status ${r.status}`)
}

// RC6: gelijktijdige killswitch-verzoeken terwijl cleanup met open onderdeel intussen plaatsvindt -> beide onvolledig.
seedRace()
cfg.onPauseVerify = cleanupTussen(open, "handmatige_controle_nodig")
{
  const [x, y] = await Promise.all([callFn(pauseAll, {}), callFn(pauseAll, {})])
  const bx = await x.json()
  const by = await y.json()
  check("race RC6: gelijktijdige verzoeken: geen van beide volledig", bx.volledig !== true && by.volledig !== true, `${x.status} ${y.status}`)
}

// RC7: lokale statusrace: campagne al 'mislukt' met handmatige controle, Meta bevestigt pauzeren -> lokaal niet succesvol.
seedRace("mislukt", "handmatige_controle_nodig")
{
  const r = await callFn(pauseAll, {})
  const b = await r.json()
  check("race RC7: lokale status handmatig = geen 200", r.status !== 200 && b.volledig === false, `status ${r.status} ${JSON.stringify(b)}`)
}

// ================= Lopende cleanup: duurzame markering vóór externe verwijdering =================
// G1 (1): cleanup begint vóór de PAUSED-verificatie. Markering gezet, nog geen verwijderbevestiging -> nooit volledig.
seedRace()
cfg.onPauseVerify = (id) => {
  if (id !== "M-R" || !cfg.onPauseVerify) return
  cfg.onPauseVerify = null
  const r = db.ads_meta_objecten.find((x) => x.meta_campaign_id === "M-R")
  if (r) r.verwijdering_gestart_at = new Date().toISOString()
}
{
  const r = await callFn(pauseAll, {})
  const b = await r.json()
  check("lopend G1: cleanup gestart vóór verificatie = geen 200", r.status !== 200, `status ${r.status}`)
  check("lopend G1 (4): volledig = false", b.volledig === false, JSON.stringify(b))
  check("lopend G1: lopende verwijdering zichtbaar als handmatige controle", (b.niet_bevestigd ?? []).some((m: Row) => m.reden === "handmatige_controle_nodig" && m.meta_campaign_id === "M-R"), JSON.stringify(b.niet_bevestigd))
}

// G2 (2 + 3): Meta-pauze slaagt; cleanup registreert daarna de campagne als verwijderd met een onbevestigd onderdeel.
seedRace()
cfg.onPauseVerify = (id) => {
  if (id !== "M-R" || !cfg.onPauseVerify) return
  cfg.onPauseVerify = null
  const r = db.ads_meta_objecten.find((x) => x.meta_campaign_id === "M-R")
  const nu = new Date().toISOString()
  if (r) { r.verwijdering_gestart_at = nu; r.verwijderd_bevestigd_at = nu; r.verwijder_uitkomsten = open }
}
{
  const r = await callFn(pauseAll, {})
  const b = await r.json()
  check("lopend G2 (2+3): child-verwijdering mislukt na PAUSED = geen 200", r.status !== 200, `status ${r.status}`)
  check("lopend G2 (4): volledig = false", b.volledig === false, JSON.stringify(b))
  check("lopend G2: onbevestigd onderdeel AS1 als open object-ID", JSON.stringify(b.niet_bevestigd ?? []).includes("AS1"), JSON.stringify(b.niet_bevestigd))
}

// G3: herhaalde killswitch met het open onderdeel: onvolledig blijft, en het verwijderde ID wordt niet opnieuw gepauzeerd.
cfg.metaCalls = []
{
  const r = await callFn(pauseAll, {})
  const b = await r.json()
  check("lopend G3 (5): herhaalde killswitch blijft onvolledig", r.status !== 200 && b.volledig === false, `status ${r.status}`)
  check("lopend G3: geen PAUSED op het verwijderde ID", pausedOn("M-R") === 0, JSON.stringify(cfg.metaCalls.map((c) => c.method + " " + c.path)))
}

// G4 (5): herstel: het onderdeel wordt alsnog bevestigd verwijderd; herhaalde killswitch wordt volledig.
{
  const r = db.ads_meta_objecten.find((x) => x.meta_campaign_id === "M-R")
  if (r) r.verwijder_uitkomsten = alles
  cfg.metaCalls = []
  const k1 = await callFn(pauseAll, {})
  const b1 = await k1.json()
  check("lopend G4 (5): na herstel = 200 volledig", k1.status === 200 && b1.volledig === true, `status ${k1.status} ${JSON.stringify(b1)}`)
  check("lopend G4: geen PAUSED op het verwijderde ID na herstel", pausedOn("M-R") === 0)
  const k2 = await callFn(pauseAll, {})
  check("lopend G4: nog een killswitch-run blijft 200 volledig", k2.status === 200, `status ${k2.status}`)
}

// G5: cleanup-markering schrijven faalt in de aanmaakroute -> er wordt NIETS bij Meta verwijderd.
seedCreate()
cfg.adsetTargetingOverride = { ...mismatchTargeting, age_min: 25 }
cfg.deleteResponse = { status: 200, body: { success: true } }
cfg.gestartFails = true
cfg.metaCalls = []
{
  const c = await callFn(createMeta, { campaign_id: "cmp1" })
  check("lopend G5: markering mislukt = 500 (geen teruggedraaid-succes)", c.status === 500, `status ${c.status}`)
  check("lopend G5: geen externe verwijderaanroep voor de campagne", cfg.metaCalls.filter((x) => x.method === "POST" && x.path === "/M-NEW").length === 0, JSON.stringify(cfg.metaCalls.map((x) => x.method + " " + x.path)))
  cfg.gestartFails = false
  cfg.metaCalls = []
  const k = await callFn(pauseAll, {})
  const kb = await k.json()
  check("lopend G5: killswitch blijft onvolledig (handmatige controle)", k.status === 502 && kb.volledig === false, `status ${k.status} ${JSON.stringify(kb)}`)
}

console.log(`\n${failures === 0 ? `Alle ${passes} end-to-end tests geslaagd.` : `${failures} test(s) mislukt, ${passes} geslaagd.`}`)
globalThis.fetch = realFetch
if (failures > 0) Deno.exit(1)
