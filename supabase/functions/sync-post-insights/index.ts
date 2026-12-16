import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"

// Fase 4, stap 8. Verwerkt in één run alle geplaatste posts die aan sync toe
// zijn (geen per-post aanroep vanuit cron nodig, in tegenstelling tot
// publish-post — dit is een periodieke bulk-taak, geen event-gedreven actie).
// Bewust GEEN analytics_summaries, periodevergelijkingen of AI-interpretatie
// — dat hoort bij de latere, volwaardige Analytics Agent (Fase 6).

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

const GRAPH_API_VERSION = "v25.0"
const GRAPH_BASE = `https://graph.instagram.com/${GRAPH_API_VERSION}`
const SYNC_INTERVAL_HOURS = 6
const MAX_POSTS_PER_RUN = 50 // ruime marge voor MVP-schaal, voorkomt een oneindig lange run

interface DuePost {
  id: string
  platform_post_id: string
  channel_id: string
}

interface ChannelRow {
  access_token: string | null
}

// Veilige samenvatting van een Graph-foutrespons: alleen code, type en message.
// De volledige respons wordt nooit gelogd of teruggestuurd.
interface GraphErrorSummary {
  code: string | null
  type: string | null
  message: string | null
}

// REDACT-START
// Haalt tokens en URL's uit tekst voordat die ergens naartoe gaat (Sentry en JSON-respons).
// Vangt: access_token=X, "access_token":"X", access_token%3DX en URL's met query-strings.
function redact(text: string, accessToken?: string | null): string {
  let out = text
  if (accessToken) out = out.split(accessToken).join("[redacted]")
  return out
    // URL's eerst: query-strings van een URL worden in één keer weggehaald.
    .replace(/https?:\/\/[^\s"'<>]*/gi, "[url]")
    // URL-encoded: access_token%3DX
    .replace(/access_token(%3D|%3d)[^&\s"']*/gi, "access_token$1[redacted]")
    // Platte en JSON-vormen: access_token=X, access_token: X, "access_token":"X"
    .replace(/(["']?access_token["']?\s*[:=]\s*["']?)[^&\s"',}]+/gi, "$1[redacted]")
}
// REDACT-END

function summarizeGraphError(body: unknown, accessToken: string): GraphErrorSummary {
  const err = (body as { error?: { code?: unknown; type?: unknown; message?: unknown } } | null)?.error
  const clean = (v: unknown): string | null =>
    typeof v === "string" || typeof v === "number" ? redact(String(v), accessToken) : null
  return { code: clean(err?.code), type: clean(err?.type), message: clean(err?.message) }
}

interface InsightMetricValue {
  name: string
  values: { value: number }[]
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

function extractMetric(data: InsightMetricValue[] | undefined, name: string): number | null {
  const metric = data?.find((m) => m.name === name)
  return metric?.values?.[0]?.value ?? null
}

// Zelfde precisiebescherming als in publish-post — zie toelichting daar.
// deno-lint-ignore no-explicit-any
async function safeJsonFromResponse(res: Response): Promise<any> {
  const text = await res.text()
  const safeText = text.replace(/:(-?\d{16,})(?=[,}\s])/g, ':"$1"')
  try {
    return JSON.parse(safeText)
  } catch {
    return JSON.parse(text)
  }
}

// Stap 10: één samenvattende melding per run (niet per post — dat zou te veel
// ruis geven voor een bulk-taak). Zelfde envelope-aanpak als publish-post.
async function sentryCapture(params: {
  message: string
  level: "info" | "warning" | "error"
  extra?: Record<string, unknown>
}): Promise<void> {
  const dsn = Deno.env.get("SENTRY_DSN")
  if (!dsn) return

  try {
    const dsnUrl = new URL(dsn)
    const publicKey = dsnUrl.username
    const projectId = dsnUrl.pathname.replace("/", "")
    const ingestHost = dsnUrl.host
    const eventId = crypto.randomUUID().replace(/-/g, "")

    const envelopeHeader = JSON.stringify({ event_id: eventId, sent_at: new Date().toISOString(), dsn })
    const itemHeader = JSON.stringify({ type: "event" })
    const eventPayload = JSON.stringify({
      event_id: eventId,
      timestamp: new Date().toISOString(),
      level: params.level,
      message: params.message,
      logger: "sync-post-insights",
      platform: "other",
      extra: params.extra,
    })

    await fetch(`https://${ingestHost}/api/${projectId}/envelope/?sentry_key=${publicKey}&sentry_version=7`, {
      method: "POST",
      headers: { "Content-Type": "application/x-sentry-envelope" },
      body: `${envelopeHeader}\n${itemHeader}\n${eventPayload}\n`,
    })
  } catch {
    // logging mag nooit de hoofdflow breken
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders })
  }

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader) {
      return jsonResponse({ error: "Geen Authorization header." }, 401)
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!
    const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    const supabaseAdmin: SupabaseClient = createClient(supabaseUrl, supabaseServiceRoleKey)

    const cutoff = new Date(Date.now() - SYNC_INTERVAL_HOURS * 60 * 60 * 1000).toISOString()

    const { data: duePosts, error: duePostsError } = await supabaseAdmin
      .from("posts")
      .select("id, platform_post_id, channel_id")
      .eq("status", "geplaatst")
      .not("platform_post_id", "is", null)
      .or(`insights_synced_at.is.null,insights_synced_at.lt.${cutoff}`)
      .limit(MAX_POSTS_PER_RUN)

    if (duePostsError) {
      return jsonResponse({ error: "Kon posts niet ophalen." }, 500)
    }
    if (!duePosts || duePosts.length === 0) {
      return jsonResponse({ message: "Geen posts aan de beurt voor insights-sync.", synced: 0 }, 200)
    }

    // Kanalen (en dus tokens) per channel_id cachen binnen deze run, voorkomt
    // herhaalde identieke lookups als meerdere posts hetzelfde kanaal delen.
    const channelCache = new Map<string, string | null>()
    let syncedCount = 0
    let failedCount = 0
    // Foutsamenvatting per mislukte Graph-aanroep (zonder volledige respons of tokens).
    const graphFailures: Array<{ post_id: string; platform_post_id: string; http_status: number; error: GraphErrorSummary }> = []

    for (const post of duePosts as DuePost[]) {
      let accessToken = channelCache.get(post.channel_id)
      if (accessToken === undefined) {
        const { data: channel } = await supabaseAdmin
          .from("channels")
          .select("access_token")
          .eq("id", post.channel_id)
          .maybeSingle<ChannelRow>()
        accessToken = channel?.access_token ?? null
        channelCache.set(post.channel_id, accessToken)
      }

      if (!accessToken) {
        failedCount += 1
        continue // geen token — overslaan, dit is een publicatieprobleem, geen insights-probleem
      }

      const insightsRes = await fetch(
        `${GRAPH_BASE}/${post.platform_post_id}/insights?${new URLSearchParams({
          metric: "reach,likes,saved",
          access_token: accessToken,
        })}`,
      )
      const insightsData = await safeJsonFromResponse(insightsRes)

      if (!insightsRes.ok || !insightsData.data) {
        failedCount += 1
        graphFailures.push({
          post_id: post.id,
          platform_post_id: post.platform_post_id,
          http_status: insightsRes.status,
          error: summarizeGraphError(insightsData, accessToken),
        })
        continue // best-effort: één mislukte post mag de rest van de run niet blokkeren
      }

      await supabaseAdmin
        .from("posts")
        .update({
          reach: extractMetric(insightsData.data, "reach"),
          likes: extractMetric(insightsData.data, "likes"),
          // "clicks"-kolom bevat bewust de "saved"-metric — Instagram levert
          // geen klik-metric voor organieke posts, saves is de dichtstbijzijnde
          // beschikbare actie-metric. Zie toelichting in Fase 4-documentatie.
          clicks: extractMetric(insightsData.data, "saved"),
          insights_synced_at: new Date().toISOString(),
        })
        .eq("id", post.id)

      syncedCount += 1
    }

    if (failedCount > 0) {
      await sentryCapture({
        message: `sync-post-insights: ${failedCount} van ${duePosts.length} posts mislukt`,
        level: "warning",
        extra: { synced: syncedCount, failed: failedCount, total: duePosts.length, failures: graphFailures },
      })
    } else {
      await sentryCapture({
        message: `sync-post-insights: run voltooid, ${syncedCount} posts gesynchroniseerd`,
        level: "info",
        extra: { synced: syncedCount, total: duePosts.length },
      })
    }

    return jsonResponse(
      {
        synced: syncedCount,
        failed: failedCount,
        total: duePosts.length,
        failures: graphFailures.map((f) => ({ post_id: f.post_id, error_code: f.error.code })),
      },
      200,
    )
  } catch (err) {
    // Alleen na redactie loggen; de respons bevat geen details.
    console.error("[sync-post-insights] Onverwachte fout:", redact(String(err)))
    return jsonResponse({ error: "Onverwachte fout" }, 500)
  }
})
