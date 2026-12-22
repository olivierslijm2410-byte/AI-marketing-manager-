// Gedeelde Meta Marketing API-laag voor de Ads Manager Agent (Fase 5).
// ESM .mjs zodat zowel Deno (Edge Functions) als Node (tests) hem kunnen laden.
//
// Regels die hier gehandhaafd worden:
// - Het token gaat ALTIJD in de Authorization-header, nooit in een URL.
// - De time-out dekt ook het lezen van de responsebody (niet alleen de headers).
// - Resultaten en logs bevatten alleen numerieke foutcodes, nooit vrije Meta-tekst.
// - Paginering gebeurt met de cursor (`after`), niet met `paging.next` (die URL kan het token bevatten).

export const META_GRAPH_BASE = "https://graph.facebook.com/v23.0"
export const META_TIMEOUT_MS = 10_000
const NUMERIC_CODE = /^\d{1,4}$/

// Marker in de Meta-campagnenaam. Maakt campagnes terug te vinden die lokaal niet geregistreerd zijn
// (bijv. als de database-opslag na het aanmaken op Meta mislukt).
export function markerPrefixFor(userId) {
  return `[ref:${userId}:`
}
export function markerFor(userId, campaignId) {
  return `${markerPrefixFor(userId)}${campaignId}]`
}

export function metaCodeOf(body) {
  const code = body?.error?.code
  return NUMERIC_CODE.test(String(code ?? "")) ? Number(code) : null
}

// Veilige, vaste tekst voor opslag en UI: alleen de code.
export function metaCodeText(body) {
  const code = metaCodeOf(body)
  return code === null ? "Meta-fout, geen code" : `Meta-fout, code ${code}`
}

// Eén Graph-aanroep. Retourneert altijd een gestructureerd resultaat; gooit nooit.
// kind: ok | meta_fout | time_out | netwerk | meta_5xx
export async function metaRequest({
  method,
  path,
  params = {},
  token,
  fetchImpl = fetch,
  graphBase = META_GRAPH_BASE,
  timeoutMs = META_TIMEOUT_MS,
}) {
  if (!token) return { kind: "geen_token", status: null, body: null }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers = { Authorization: `Bearer ${token}` }
    let url = `${graphBase}${path}`
    let body
    if (method === "GET") {
      const qs = new URLSearchParams(params).toString()
      if (qs) url += `?${qs}`
    } else {
      headers["Content-Type"] = "application/x-www-form-urlencoded"
      body = new URLSearchParams(params).toString()
    }

    const res = await fetchImpl(url, { method, headers, body, signal: controller.signal })
    // Body lezen binnen de time-out: een vastlopende body wordt zo ook afgebroken.
    const text = await res.text()
    let parsed = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = null
    }

    if (res.status >= 500) return { kind: "meta_5xx", status: res.status, body: null }
    if (!res.ok) return { kind: "meta_fout", status: res.status, body: parsed }
    return { kind: "ok", status: res.status, body: parsed }
  } catch (err) {
    return { kind: err && err.name === "AbortError" ? "time_out" : "netwerk", status: null, body: null }
  } finally {
    clearTimeout(timer)
  }
}

// Pauzeert één campagne en verifieerd dit met een GET. Alleen PAUSED teruggelezen telt als bevestigd.
export async function pauseOnMeta({ metaId, token, fetchImpl = fetch, graphBase = META_GRAPH_BASE, timeoutMs = META_TIMEOUT_MS }) {
  const opts = { token, fetchImpl, graphBase, timeoutMs }
  const post = await metaRequest({ method: "POST", path: `/${encodeURIComponent(metaId)}`, params: { status: "PAUSED" }, ...opts })

  if (post.kind === "geen_token") return { metaId, status: "mislukt", reden: "token_ontbreekt" }
  if (post.kind === "time_out") return { metaId, status: "onbekend", reden: "time_out" }
  if (post.kind === "netwerk") return { metaId, status: "onbekend", reden: "netwerkfout" }
  if (post.kind === "meta_5xx") return { metaId, status: "onbekend", reden: `meta_status_${post.status}` }
  if (post.kind === "meta_fout") {
    return { metaId, status: "mislukt", reden: metaCodeOf(post.body) !== null ? `meta_fout_${metaCodeOf(post.body)}` : "meta_fout_onbekend" }
  }

  const check = await metaRequest({ method: "GET", path: `/${encodeURIComponent(metaId)}`, params: { fields: "status" }, ...opts })
  if (check.kind === "time_out") return { metaId, status: "onbekend", reden: "verificatie_time_out" }
  if (check.kind === "netwerk") return { metaId, status: "onbekend", reden: "verificatie_netwerkfout" }
  if (check.kind === "ok" && check.body?.status === "PAUSED") return { metaId, status: "bevestigd", reden: null }
  return { metaId, status: "onbekend", reden: "niet_bevestigd" }
}

// Zoekt alle Meta-campagnes van één gebruiker via de naam-marker. Paginering via de cursor.
// Retourneert { ids, volledig, reden }. `volledig: false` betekent: niet alles is gezien.
export async function findMetaCampaignsByMarker({ adAccountId, userId, token, fetchImpl = fetch, graphBase = META_GRAPH_BASE, timeoutMs = META_TIMEOUT_MS, maxPages = 20 }) {
  const prefix = markerPrefixFor(userId)
  const filtering = JSON.stringify([{ field: "name", operator: "CONTAINS", value: prefix }])
  const ids = new Set()
  let after = null

  for (let page = 0; page < maxPages; page++) {
    const params = { fields: "id,name", limit: "100", filtering }
    if (after) params.after = after
    const res = await metaRequest({ method: "GET", path: `/${adAccountId}/campaigns`, params, token, fetchImpl, graphBase, timeoutMs })
    if (res.kind !== "ok") return { ids: [...ids], volledig: false, reden: `lijst_${res.kind}` }

    for (const item of res.body?.data ?? []) {
      // Dubbele controle aan de client: alleen campagnes met de juiste marker tellen mee.
      if (typeof item?.name === "string" && item.name.includes(prefix) && typeof item.id === "string") ids.add(item.id)
    }

    const next = res.body?.paging?.cursors?.after
    const hasNext = Boolean(res.body?.paging?.next)
    if (!hasNext || !next) return { ids: [...ids], volledig: true, reden: null }
    after = next
  }
  return { ids: [...ids], volledig: false, reden: "max_paginas_bereikt" }
}

// Voert worker uit voor elk item met maximaal `limit` tegelijk. Start geen nieuw werk na de deadline;
// die items krijgen `{ overgeslagen: true }`, zodat de aanroeper ze als niet-bevestigd kan melden.
export async function runWithConcurrency(items, limit, worker, { deadlineMs = Infinity, now = Date.now } = {}) {
  const results = new Array(items.length)
  let next = 0

  async function lane() {
    while (next < items.length) {
      const index = next++
      if (now() >= deadlineMs) {
        results[index] = { overgeslagen: true }
        continue
      }
      results[index] = await worker(items[index], index)
    }
  }

  const lanes = Array.from({ length: Math.min(limit, items.length) }, () => lane())
  await Promise.all(lanes)
  return results
}
