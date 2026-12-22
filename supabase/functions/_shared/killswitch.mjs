// Gedeelde killswitch-logica voor de Ads Manager Agent (Fase 5).
// ESM .mjs zodat zowel Deno (Edge Functions) als Node (scripts/test-killswitch.mjs) hem kunnen laden.
//
// Uitgangspunten:
// - Fail-closed: als de vlag niet gelezen kan worden, geldt de killswitch als ACTIEF.
// - Een campagne geldt pas als gepauzeerd als Meta dat bevestigt (status PAUSED terug gelezen).
// - Een time-out of onduidelijk antwoord is 'onbekend', nooit 'gepauzeerd'.
// - Geen vrije tekst van Meta in resultaten of logs: alleen numerieke foutcodes.

export const META_GRAPH_BASE = "https://graph.facebook.com/v23.0"
export const META_TIMEOUT_MS = 10_000

const NUMERIC_CODE = /^\d{1,4}$/

// Leest de vlag. Elke fout of ontbrekende data telt als ACTIEF (fail-closed).
export async function isKillswitchActive(supabaseAdmin, userId) {
  try {
    const { data, error } = await supabaseAdmin
      .from("ads_killswitch")
      .select("active")
      .eq("user_id", userId)
      .maybeSingle()
    if (error) return true
    return data?.active === true
  } catch {
    return true
  }
}

function metaErrorReason(body) {
  const code = body?.error?.code
  return NUMERIC_CODE.test(String(code ?? "")) ? `meta_fout_${code}` : "meta_fout_onbekend"
}

// Pauzeert één Meta-campagne en verifieerd dit daarna met een GET.
// Retourneert altijd één van: bevestigd | mislukt | onbekend.
export async function pauseOnMeta({
  metaId,
  token,
  fetchImpl = fetch,
  graphBase = META_GRAPH_BASE,
  timeoutMs = META_TIMEOUT_MS,
}) {
  if (!token) return { metaId, status: "mislukt", reden: "token_ontbreekt" }

  const withTimeout = async (url, init) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  }

  const headers = { Authorization: `Bearer ${token}` }

  // Stap 1: pauzeren
  let postRes
  try {
    postRes = await withTimeout(`${graphBase}/${encodeURIComponent(metaId)}`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ status: "PAUSED" }).toString(),
    })
  } catch (err) {
    // Time-out of netwerkfout: we weten niet of Meta de wijziging heeft verwerkt.
    const isTimeout = err && err.name === "AbortError"
    return { metaId, status: "onbekend", reden: isTimeout ? "time_out" : "netwerkfout" }
  }

  const postBody = await postRes.json().catch(() => ({}))

  if (!postRes.ok) {
    // 5xx: onduidelijk of Meta iets heeft verwerkt -> onbekend. 4xx: zeker mislukt.
    if (postRes.status >= 500) return { metaId, status: "onbekend", reden: `meta_status_${postRes.status}` }
    return { metaId, status: "mislukt", reden: metaErrorReason(postBody) }
  }

  // Stap 2: verifiëren. Pas PAUSED teruggelezen telt als bevestigd.
  let getRes
  try {
    getRes = await withTimeout(`${graphBase}/${encodeURIComponent(metaId)}?fields=status`, {
      method: "GET",
      headers,
    })
  } catch (err) {
    const isTimeout = err && err.name === "AbortError"
    return { metaId, status: "onbekend", reden: isTimeout ? "verificatie_time_out" : "verificatie_netwerkfout" }
  }

  const getBody = await getRes.json().catch(() => ({}))
  if (getRes.ok && getBody?.status === "PAUSED") {
    return { metaId, status: "bevestigd", reden: null }
  }
  return { metaId, status: "onbekend", reden: "niet_bevestigd" }
}

// Bepaalt op basis van de Meta-resultaten welke campagnes lokaal naar 'gepauzeerd' mogen.
// input: [{ campaignId, metaId (null als er niets op Meta staat), meta: resultaat of null }]
// Lokaal wordt ALLEEN bijgewerkt wat bevestigd is (of wat niet op Meta bestaat).
export function planKillswitchOutcome(entries) {
  const lokaalPauzeren = []
  const nietBevestigd = []

  for (const entry of entries) {
    if (!entry.metaId) {
      // Staat niet op Meta: er is niets extern dat gepauzeerd moet worden.
      lokaalPauzeren.push(entry.campaignId)
      continue
    }
    if (entry.meta?.status === "bevestigd") {
      lokaalPauzeren.push(entry.campaignId)
    } else {
      nietBevestigd.push({
        campaignId: entry.campaignId,
        reden: entry.meta?.reden ?? "geen_resultaat",
        status: entry.meta?.status ?? "onbekend",
      })
    }
  }

  return {
    lokaalPauzeren,
    nietBevestigd,
    volledig: nietBevestigd.length === 0,
  }
}
