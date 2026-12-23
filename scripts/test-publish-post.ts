// Regressietests voor de kanaalcontrole (wrong_channel) in publish-post.
// De Supabase REST-API en Meta (graph.instagram.com) zijn in geheugen gemockt; elk
// netwerkverzoek naar Meta wordt vastgelegd. Geen echte aanroepen.
// Draaien:  deno run -A scripts/test-publish-post.ts

const ROOT = new URL("../supabase/functions/", import.meta.url)
const SUPA = "https://mock.supabase.test"
const USER = "11111111-2222-3333-4444-555555555555"
const WEBSITE_CH = "4658501e-1b02-47e6-9484-9b05c6c30318"
const IG_CH = "1befff61-fc43-4944-bcb5-56bd32fa6e07"
const POST = "203b0ed0-6209-4eb1-ba2e-92725ce3de6e"
const FUTURE = new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString()

Deno.env.set("SUPABASE_URL", SUPA)
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-key")
Deno.env.delete("SENTRY_DSN")

// ---------- In-memory database ----------
type Row = Record<string, any>
let db: Record<string, Row[]> = { channels: [], posts: [] }
let metaCalls: { method: string; url: string }[] = []

function resetDb(channels: Row[], post: Row) {
  db = { channels, posts: [post] }
  metaCalls = []
}

function json(body: unknown, status = 200): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function matches(row: Row, filters: [string, string][]): boolean {
  for (const [col, raw] of filters) {
    const v = row[col] ?? null
    if (raw === "is.null") { if (v !== null) return false; continue }
    if (raw === "not.is.null") { if (v === null) return false; continue }
    if (raw.startsWith("eq.")) { if (String(v) !== raw.slice(3)) return false; continue }
    if (raw.startsWith("lt.")) { if (!(String(v) < raw.slice(3))) return false; continue }
    throw new Error(`mock: onbekend filter ${raw}`)
  }
  return true
}

// PostgREST-subset: GET en PATCH, met het object-gedrag van maybeSingle (406 bij != 1 rij).
function restHandle(url: URL, method: string, headers: Headers, bodyText: string): Response {
  const table = url.pathname.replace("/rest/v1/", "")
  if (!db[table]) return json({ message: `mock: onbekende tabel ${table}` }, 404)
  const reserved = new Set(["select", "order", "limit", "offset", "on_conflict"])
  const filters: [string, string][] = []
  for (const [k, v] of url.searchParams) if (!reserved.has(k)) filters.push([k, v])
  const acceptObject = (headers.get("Accept") ?? "").includes("vnd.pgrst.object")
  const matched = db[table].filter((r) => matches(r, filters))

  if (method === "GET") {
    if (acceptObject) {
      if (matched.length !== 1) return json({ code: "PGRST116", message: "geen of meerdere rijen" }, 406)
      return json(matched[0])
    }
    return json(matched)
  }
  if (method === "PATCH") {
    const patch = JSON.parse(bodyText)
    for (const r of matched) Object.assign(r, patch)
    if (acceptObject) {
      if (matched.length !== 1) return json({ code: "PGRST116", message: "geen of meerdere rijen" }, 406)
      return json(matched[0])
    }
    return json(matched)
  }
  return json({ message: `mock: onbekende methode ${method}` }, 400)
}

// ---------- Netwerk-override ----------
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input.url ?? String(input))
  const method = (init?.method ?? "GET").toUpperCase()
  const fromInput = typeof input === "string" ? undefined : input.headers
  const headers = new Headers(init?.headers ?? fromInput ?? {})
  const bodyText = typeof init?.body === "string" ? init.body : ""
  if (url.origin === SUPA && url.pathname.startsWith("/rest/v1/")) {
    return restHandle(url, method, headers, bodyText)
  }
  if (url.hostname === "graph.instagram.com") {
    metaCalls.push({ method, url: url.toString() })
    return json({ error: { code: 190, message: "mock: token" } }, 400)
  }
  throw new Error(`mock: onverwachte netwerkaanroep naar ${url.origin}`)
}) as typeof fetch

// ---------- Edge Function laden ----------
let handler: ((req: Request) => Promise<Response>) | null = null
;(Deno as any).serve = (h: any) => {
  handler = h
  return { finished: Promise.resolve() }
}
await import(new URL("publish-post/index.ts", ROOT).href)
if (!handler) throw new Error("handler niet gevonden voor publish-post")
const run = handler!

function callPublish(postId: string) {
  return run(
    new Request(`${SUPA}/functions/v1/publish-post`, {
      method: "POST",
      headers: { Authorization: "Bearer cron-anon-key", "Content-Type": "application/json" },
      body: JSON.stringify({ post_id: postId }),
    }),
  )
}

// ---------- Kanaaldefinities ----------
const websiteChannel = (withToken: boolean): Row => ({
  id: WEBSITE_CH,
  user_id: USER,
  platform: "website",
  instagram_account_id: withToken ? "17841400000000000" : null,
  access_token: withToken ? "IG_TOKEN" : null,
  token_expires_at: withToken ? FUTURE : null,
})
const instagramChannel: Row = {
  id: IG_CH,
  user_id: USER,
  platform: "instagram",
  instagram_account_id: "17841400000000001",
  access_token: "IG_TOKEN",
  token_expires_at: FUTURE,
}
// Een post zoals de cron die oppakt: gepland, verstreken scheduled_at, geen claim.
function geplandPost(channelId: string): Row {
  return {
    id: POST,
    user_id: USER,
    channel_id: channelId,
    status: "gepland",
    caption: "Testcaption",
    hashtags: "#test",
    image_url: "https://example.test/img.jpg",
    retry_count: 0,
    claimed_at: null,
    platform_post_id: null,
    published_at: null,
    error_code: null,
    error_message: null,
    scheduled_at: "2026-12-01T10:00:00Z",
    last_attempted_at: null,
  }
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

// ===== T1: websitekanaal zonder token (zoals in productie) =====
resetDb([websiteChannel(false)], geplandPost(WEBSITE_CH))
{
  const res = await callPublish(POST)
  const body = await res.json()
  const post = db.posts[0]
  check("T1 website-post geeft wrong_channel", body.error === "wrong_channel", JSON.stringify(body))
  check("T1 wrong_channel is definitief (final=true)", body.final === true, JSON.stringify(body))
  check("T1 status wordt mislukt, niet gepland (geen automatische retry)", post.status === "mislukt", post.status)
  check("T1 error_code is wrong_channel", post.error_code === "wrong_channel", String(post.error_code))
  check("T1 claim is vrijgegeven", post.claimed_at === null, String(post.claimed_at))
  check("T1 retry-teller telt 1 op", post.retry_count === 1, String(post.retry_count))
  check("T1 geen enkel Meta-verzoek", metaCalls.length === 0, JSON.stringify(metaCalls))
}

// ===== T2: websitekanaal MET token: moet nog steeds niet naar Meta =====
resetDb([websiteChannel(true)], geplandPost(WEBSITE_CH))
{
  const body = await (await callPublish(POST)).json()
  check("T2 website-kanaal met token geeft wrong_channel", body.error === "wrong_channel", JSON.stringify(body))
  check("T2 geen Meta-verzoek ook met geldig token", metaCalls.length === 0, JSON.stringify(metaCalls))
  check("T2 status mislukt", db.posts[0].status === "mislukt", db.posts[0].status)
}

// ===== T3: na wrong_channel mag een nieuwe cron-run de post niet oppakken =====
{
  // De post staat nu op mislukt; de cron-query filtert op status 'gepland'.
  const body = await (await callPublish(POST)).json()
  check("T3 tweede aanroep pakt de post niet op", typeof body.message === "string" && body.error === undefined, JSON.stringify(body))
  check("T3 status blijft mislukt", db.posts[0].status === "mislukt", db.posts[0].status)
  check("T3 retry-teller blijft 1", db.posts[0].retry_count === 1, String(db.posts[0].retry_count))
  check("T3 geen Meta-verzoek bij herhaling", metaCalls.length === 0, JSON.stringify(metaCalls))
}

// ===== T4: Instagram-kanaal passeert de kanaalcontrole en gaat wél naar Meta =====
resetDb([instagramChannel], geplandPost(IG_CH))
{
  const body = await (await callPublish(POST)).json()
  check("T4 Instagram-kanaal geeft geen wrong_channel", body.error !== "wrong_channel", JSON.stringify(body))
  check("T4 Instagram-post gaat naar Meta", metaCalls.length >= 1, "geen Meta-verzoek")
}

// ===== T5: oude website-post blijft zichtbaar in de Contentkalender (bronverificatie) =====
// De kalender is React en wordt hier niet gerenderd. We controleren de query zelf:
// hij moet beide content-kanalen laden, zodat website-posts niet verdwijnen.
{
  const src = await Deno.readTextFile(new URL("../src/pages/dashboard/Contentkalender.jsx", import.meta.url))
  check("T5 kalender laadt instagram- én website-kanalen", src.includes("in('platform', ['instagram', 'website'])"))
  check("T5 kalender haalt posts op voor alle content-kanalen", src.includes(".in('channel_id', channelIds)"))
  check("T5 kalender start geen publicatie (geen publish-aanroep)", !/publish-post|graph\.instagram/.test(src))
}

console.log(`\n${passes} geslaagd, ${failures} gefaald`)
if (failures > 0) Deno.exit(1)
