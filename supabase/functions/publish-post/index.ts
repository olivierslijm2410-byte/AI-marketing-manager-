import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import { redact } from "../_shared/redact.mjs"

// De Social Media Agent (Fase 4, stap 4). Wordt aangeroepen per post_id — door
// de cron-job (stap 6) die bepaalt welke posts aan de beurt zijn, of handmatig
// voor debugdoeleinden. Verwacht een service-role Authorization header, niet
// een individuele gebruikerssessie: dit is een server-side systeemactie, geen
// gebruikersactie. Eigenaarschap wordt daarom via de post zelf bepaald, niet
// via een JWT-vergelijking zoals bij de user-facing functies.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

const GRAPH_API_VERSION = "v25.0"
const GRAPH_BASE = `https://graph.instagram.com/${GRAPH_API_VERSION}`
const CONTAINER_POLL_INTERVAL_MS = 2000
const CONTAINER_POLL_MAX_ATTEMPTS = 15
// Zelfde tekst als in trigger_publish_due_posts (migratie 20260730120000).
const STALE_CLAIM_MESSAGE = "Publicatie onderbroken; controleer Instagram handmatig voordat je opnieuw plant."

// Retry-strategie zoals afgesproken in de Fase 4-blueprint. "max" is het totaal
// aantal pogingen (dus retry_count bereikt "max" -> definitief mislukt).
const RETRY_POLICY: Record<string, { retryable: boolean; max: number }> = {
  rate_limited: { retryable: true, max: 5 },
  temporary_error: { retryable: true, max: 3 },
  token_expired: { retryable: false, max: 0 },
  missing_image: { retryable: false, max: 0 },
  missing_caption: { retryable: false, max: 0 },
  no_channel: { retryable: false, max: 0 },
  // Post hangt aan een kanaal dat geen Instagram-kanaal is (bijv. het website-
  // kanaal). Niet retryen: de koppeling moet eerst worden gecorrigeerd.
  wrong_channel: { retryable: false, max: 0 },
  unknown_error: { retryable: true, max: 1 },
  // Gebruikt in de kritieke terugval: Meta heeft al gepubliceerd, de database-
  // update mislukte. Nooit automatisch opnieuw proberen — dat zou een dubbele
  // Instagram-post veroorzaken. Vereist handmatige controle.
  manual_review_required: { retryable: false, max: 0 },
}

interface PublishPostRequest {
  post_id: string
}

interface ClaimedPost {
  id: string
  user_id: string
  channel_id: string
  caption: string | null
  hashtags: string | null
  image_url: string | null
  retry_count: number
}

interface ChannelRow {
  platform: string | null
  instagram_account_id: string | null
  access_token: string | null
  token_expires_at: string | null
}

interface MetaError {
  type?: string
  code?: number
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Meta geeft grote ID's (17+ cijfers) soms als kaal getal terug i.p.v. als
// string. JavaScript kan zulke getallen niet nauwkeurig opslaan (voorbij
// Number.MAX_SAFE_INTEGER), waardoor het laatste cijfer stilletjes kan
// afronden bij een gewone res.json(). Deze helper zet elk verdacht groot kaal
// getal in de ruwe tekst eerst om naar een string, vóór het parsen — zodat
// zulke ID's altijd exact bewaard blijven, waar in de respons ze ook staan.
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

// Best-effort classificatie van Meta-foutresponses. Dit is een startpunt op
// basis van de bekendste Meta-foutcodes — verfijnen we zodra we in productie
// echte foutpatronen zien (logging via Sentry, stap 10, maakt dat zichtbaar).
function classifyMetaError(error: MetaError | undefined): keyof typeof RETRY_POLICY {
  const code = error?.code
  const type = error?.type
  if (code === 190 || type === "OAuthException") return "token_expired"
  if (code !== undefined && [4, 17, 32, 613].includes(code)) return "rate_limited"
  if (code === 1 || code === 2) return "temporary_error"
  return "unknown_error"
}

// Nooit de vrije Meta-tekst (error.message) opslaan of loggen: alleen de numerieke code.
function metaCodeText(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === "number" ? `Meta-fout, code ${code}` : "Meta-fout, geen code"
}

async function failAttempt(
  supabaseAdmin: SupabaseClient,
  postId: string,
  currentRetryCount: number,
  errorCode: keyof typeof RETRY_POLICY,
  errorMessage: string,
  accessToken: string | null = null,
): Promise<{ final: boolean }> {
  const policy = RETRY_POLICY[errorCode]
  const nextRetryCount = currentRetryCount + 1
  const isFinal = !policy.retryable || nextRetryCount >= policy.max

  await supabaseAdmin
    .from("posts")
    .update({
      status: isFinal ? "mislukt" : "gepland",
      error_code: errorCode,
      error_message: errorMessage.slice(0, 500),
      retry_count: nextRetryCount,
      last_attempted_at: new Date().toISOString(),
      // Claim vrijgeven zodat een volgende cron-run het opnieuw mag proberen.
      // Bij definitieve mislukking maakt dit niets uit (status matcht de
      // cron-query toch niet meer), maar netjes opruimen kan geen kwaad.
      claimed_at: null,
    })
    .eq("id", postId)

  await sentryCapture({
    message: `publish-post: ${isFinal ? "definitief mislukt" : "poging mislukt, retry gepland"} (${errorCode})`,
    level: isFinal ? "error" : "warning",
    tags: { post_id: postId, error_code: errorCode },
    extra: { retry_count: nextRetryCount, error_message: errorMessage },
    accessToken,
  })

  return { final: isFinal }
}

// Stap 10: elke publicatiepoging (geslaagd of niet) loggen naar Sentry, met
// post-id, error_code (indien van toepassing) en retry_count. Gebruikt de
// moderne envelope-API rechtstreeks (geen SDK-dependency nodig in Deno) — de
// oudere store-API is door Sentry uitgefaseerd. Logging mag de hoofdflow
// nooit breken, dus elke fout hierin wordt stil geslikt. Werkt pas zodra de
// SENTRY_DSN-secret is ingesteld; zolang die ontbreekt, no-opt dit stil.
async function sentryCapture(params: {
  message: string
  level: "info" | "warning" | "error"
  tags?: Record<string, string>
  extra?: Record<string, unknown>
  accessToken?: string | null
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
    // Alles naar Sentry gaat door de redactie-helper (geen tokens, geen Graph-respons).
    const safeValues = (obj: Record<string, unknown> | undefined) =>
      obj && Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, typeof v === "string" ? redact(v, params.accessToken) : v]))
    const eventPayload = JSON.stringify({
      event_id: eventId,
      timestamp: new Date().toISOString(),
      level: params.level,
      message: redact(params.message, params.accessToken),
      logger: "publish-post",
      platform: "other",
      tags: safeValues(params.tags),
      extra: safeValues(params.extra),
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

// Punt van geen-terugkeer. Zodra het publicatieverzoek naar Instagram is verstuurd,
// weten we niet zeker of de post is geplaatst. Dan: geen retry en de claim blijft staan.
async function markOutcomeUnknown(
  supabaseAdmin: SupabaseClient,
  postId: string,
  step: string,
  accessToken: string | null = null,
): Promise<void> {
  await supabaseAdmin
    .from("posts")
    .update({
      status: "mislukt",
      error_code: "uitkomst_onbekend",
      error_message: "Publicatie-uitkomst onbekend; controleer Instagram handmatig voordat je opnieuw plant.",
      last_attempted_at: new Date().toISOString(),
    })
    .eq("id", postId)
    .eq("status", "gepland")

  await sentryCapture({
    message: `publish-post: uitkomst onbekend bij stap "${step}" (post ${postId}), geen retry`,
    level: "error",
    tags: { post_id: postId, error_code: "uitkomst_onbekend" },
    extra: { step },
    accessToken,
  })
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders })
  }

  // Staat op true zodra het publicatieverzoek is verstuurd (punt van geen-terugkeer).
  let sentPublish = false
  let unknownOutcomeGuard: { postId: string; client: SupabaseClient } | null = null
  // Access token van het kanaal, zodra het is opgehaald. Gaat mee naar redact in de catch.
  let currentAccessToken: string | null = null

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader) {
      return jsonResponse({ error: "Geen Authorization header." }, 401)
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!
    const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    const supabaseAdmin: SupabaseClient = createClient(supabaseUrl, supabaseServiceRoleKey)

    const { post_id }: PublishPostRequest = await req.json()
    if (!post_id) {
      return jsonResponse({ error: "post_id is verplicht." }, 400)
    }

    // Claim: alleen doorgaan als dit de rij daadwerkelijk exclusief mag
    // verwerken. Voorkomt dubbele publicatie bij overlappende cron-runs.
    // Alleen een nog niet geclaimde post mag worden opgepakt. Een verlopen
    // claim wordt NIET opnieuw gepubliceerd (de publicatie kan al half gedaan
    // zijn): die wordt hieronder naar handmatige controle gezet.
    const { data: claimed, error: claimError } = await supabaseAdmin
      .from("posts")
      .update({ claimed_at: new Date().toISOString() })
      .eq("id", post_id)
      .eq("status", "gepland")
      .is("claimed_at", null)
      .select("id, user_id, channel_id, caption, hashtags, image_url, retry_count")
      .maybeSingle<ClaimedPost>()

    if (claimError) {
      return jsonResponse({ error: "Kon post niet claimen." }, 500)
    }
    if (!claimed) {
      // Verlopen claim (ouder dan 10 minuten): vastgelopen publicatie. Zelfde regel
      // als trigger_publish_due_posts in de migratie. Alleen een nog verlopen claim wordt aangepast.
      const staleBefore = new Date(Date.now() - 10 * 60 * 1000).toISOString()
      const { data: staleMarked, error: staleError } = await supabaseAdmin
        .from("posts")
        .update({
          status: "mislukt",
          error_code: "uitkomst_onbekend",
          error_message: STALE_CLAIM_MESSAGE,
        })
        .eq("id", post_id)
        .eq("status", "gepland")
        .lt("claimed_at", staleBefore)
        .select("id")
        .maybeSingle()

      if (staleError) {
        return jsonResponse({ error: "Kon verlopen claim niet markeren." }, 500)
      }
      if (staleMarked) {
        await sentryCapture({
          message: "publish-post: verlopen claim, handmatige controle nodig (uitkomst_onbekend)",
          level: "error",
          tags: { post_id, error_code: "uitkomst_onbekend" },
          accessToken: currentAccessToken,
        })
        return jsonResponse({ message: "Verlopen claim gemarkeerd als mislukt; handmatige controle nodig." }, 200)
      }

      return jsonResponse(
        { message: "Post niet beschikbaar om te claimen — al verwerkt, al geclaimd, of niet (meer) gepland." },
        200,
      )
    }

    // Extra idempotentie-check: als er om wat voor reden dan ook al een
    // platform_post_id op deze post staat, is hij al gepubliceerd. Stoppen.
    const { data: freshCheck } = await supabaseAdmin
      .from("posts")
      .select("platform_post_id")
      .eq("id", post_id)
      .maybeSingle()
    if (freshCheck?.platform_post_id) {
      return jsonResponse({ message: "Post had al een platform_post_id, niet opnieuw gepubliceerd." }, 200)
    }

    // Validaties vóór elke Meta-aanroep
    const { data: channel, error: channelError } = await supabaseAdmin
      .from("channels")
      .select("platform, instagram_account_id, access_token, token_expires_at")
      .eq("id", claimed.channel_id)
      .maybeSingle<ChannelRow>()

    if (channelError) {
      const result = await failAttempt(supabaseAdmin, post_id, claimed.retry_count, "no_channel", "Kon kanaal niet ophalen.", currentAccessToken)
      return jsonResponse({ error: "no_channel", final: result.final }, 200)
    }
    // Alleen een Instagram-kanaal kan worden gepubliceerd. Een post op een ander
    // kanaal (bijv. het website-kanaal) wordt niet naar Meta gestuurd.
    if (channel && channel.platform !== "instagram") {
      const result = await failAttempt(supabaseAdmin, post_id, claimed.retry_count, "wrong_channel", "Post is niet aan een Instagram-kanaal gekoppeld.", currentAccessToken)
      return jsonResponse({ error: "wrong_channel", final: result.final }, 200)
    }
    if (!channel?.access_token || !channel.instagram_account_id) {
      const result = await failAttempt(supabaseAdmin, post_id, claimed.retry_count, "no_channel", "Geen actieve Instagram-koppeling.", currentAccessToken)
      return jsonResponse({ error: "no_channel", final: result.final }, 200)
    }
    // Bewust brede afhandeling (optie 1 uit de blueprint): elke auth-gerelateerde
    // fout bij Meta wordt hieronder ook als token_expired geclassificeerd, niet
    // alleen een letterlijk verlopen token_expires_at.
    if (channel.token_expires_at && new Date(channel.token_expires_at) < new Date()) {
      const result = await failAttempt(supabaseAdmin, post_id, claimed.retry_count, "token_expired", "Instagram-token is verlopen.", currentAccessToken)
      return jsonResponse({ error: "token_expired", final: result.final }, 200)
    }
    if (!claimed.image_url) {
      const result = await failAttempt(supabaseAdmin, post_id, claimed.retry_count, "missing_image", "Post heeft geen afbeelding.", currentAccessToken)
      return jsonResponse({ error: "missing_image", final: result.final }, 200)
    }
    if (!claimed.caption) {
      const result = await failAttempt(supabaseAdmin, post_id, claimed.retry_count, "missing_caption", "Post heeft geen caption.", currentAccessToken)
      return jsonResponse({ error: "missing_caption", final: result.final }, 200)
    }

    const accessToken = channel.access_token
    currentAccessToken = accessToken
    const igUserId = channel.instagram_account_id
    const caption = claimed.hashtags ? `${claimed.caption}\n\n${claimed.hashtags}` : claimed.caption

    // Media-container aanmaken
    const createRes = await fetch(
      `${GRAPH_BASE}/${igUserId}/media?${new URLSearchParams({ image_url: claimed.image_url, caption, access_token: accessToken })}`,
      { method: "POST" },
    )
    const createData = await safeJsonFromResponse(createRes)

    if (!createRes.ok || !createData.id) {
      const errorCode = classifyMetaError(createData?.error)
      await failAttempt(supabaseAdmin, post_id, claimed.retry_count, errorCode, metaCodeText(createData?.error), currentAccessToken)
      return jsonResponse({ error: "Container aanmaken mislukt", error_code: errorCode }, 200)
    }

    const creationId = createData.id as string

    // Container-status pollen
    let statusCode = "IN_PROGRESS"
    let attempts = 0
    while (statusCode === "IN_PROGRESS" && attempts < CONTAINER_POLL_MAX_ATTEMPTS) {
      await sleep(CONTAINER_POLL_INTERVAL_MS)
      const statusRes = await fetch(`${GRAPH_BASE}/${creationId}?${new URLSearchParams({ fields: "status_code", access_token: accessToken })}`)
      const statusData = await safeJsonFromResponse(statusRes)
      statusCode = statusData.status_code ?? "ERROR"
      attempts += 1
    }

    if (statusCode !== "FINISHED") {
      // Alleen een kort numeriek statuscode-getal mag in de database of Sentry komen.
      const safeStatus = /^\d{1,4}$/.test(String(statusCode)) ? String(statusCode) : "onbekend"
      const result = await failAttempt(supabaseAdmin, post_id, claimed.retry_count, "temporary_error", `Container-status: ${safeStatus} na ${attempts} pogingen.`, currentAccessToken)
      return jsonResponse({ error: "temporary_error", final: result.final }, 200)
    }

    // Publiceren. Vanaf hier geldt het punt van geen-terugkeer: het verzoek gaat weg,
    // dus een fout daarna mag NOOIT tot een retry of vrijgave van de claim leiden.
    sentPublish = true
    unknownOutcomeGuard = { postId: post_id, client: supabaseAdmin }
    const publishRes = await fetch(
      `${GRAPH_BASE}/${igUserId}/media_publish?${new URLSearchParams({ creation_id: creationId, access_token: accessToken })}`,
      { method: "POST" },
    )
    const publishData = await safeJsonFromResponse(publishRes)

    if (!publishRes.ok || !publishData.id) {
      // Geen retry: we weten niet zeker of Instagram de post toch heeft geplaatst.
      await markOutcomeUnknown(supabaseAdmin, post_id, "media_publish (geen geldige respons)", currentAccessToken)
      return jsonResponse({ error: "uitkomst_onbekend", final: true }, 200)
    }

    // Succes bij Meta — vanaf hier is de post ECHT gepubliceerd op Instagram.
    // Kritiek: als de onderstaande database-update faalt, mag deze post NOOIT
    // opnieuw via de normale flow geprobeerd worden (dat zou een dubbele
    // publicatie op Instagram veroorzaken). Daarom: eerst een paar keer retry
    // op de schrijfactie zelf, en als dat blijft mislukken, een minimale
    // terugval-update die de post in elk geval buiten bereik van de cron zet.
    let updateSucceeded = false
    let lastUpdateError: string | null = null

    for (let attempt = 0; attempt < 3 && !updateSucceeded; attempt++) {
      if (attempt > 0) await sleep(1000 * attempt)

      const { error: updateError } = await supabaseAdmin
        .from("posts")
        .update({
          status: "geplaatst",
          platform_post_id: publishData.id,
          published_at: new Date().toISOString(),
          error_code: null,
          error_message: null,
        })
        .eq("id", post_id)

      if (!updateError) {
        updateSucceeded = true
      } else {
        lastUpdateError = updateError.message
      }
    }

    if (!updateSucceeded) {
      // Terugval: minimale update die de post in elk geval definitief uit de
      // cron-selectie haalt (status niet meer 'gepland', error_code niet
      // retryable) — platform_post_id proberen we alsnog mee te geven zodat
      // een mens het kan matchen met de echte Instagram-post.
      await supabaseAdmin
        .from("posts")
        .update({
          status: "mislukt",
          platform_post_id: publishData.id,
          error_code: "manual_review_required",
          error_message: `Gepubliceerd op Instagram (media-id ${publishData.id}), maar database-update mislukte na 3 pogingen: ${lastUpdateError}. Handmatig controleren en corrigeren.`,
          // claimed_at blijft staan: na verzending nooit vrijgeven. Als deze update
          // ook mislukt, markeert de cron de post na 10 minuten als uitkomst_onbekend.
        })
        .eq("id", post_id)

      await sentryCapture({
        message: "publish-post: KRITIEK — gepubliceerd op Instagram maar database-update mislukt",
        level: "error",
        tags: { post_id, error_code: "manual_review_required" },
        extra: { instagram_media_id: publishData.id, last_update_error: lastUpdateError },
        accessToken: currentAccessToken,
      })

      return jsonResponse(
        { error: "manual_review_required", instagram_media_id: publishData.id, final: true },
        200,
      )
    }

    await sentryCapture({
      message: "publish-post: succesvol gepubliceerd",
      level: "info",
      tags: { post_id, error_code: "none" },
      extra: { retry_count: claimed.retry_count, instagram_media_id: publishData.id },
      accessToken: currentAccessToken,
    })

    return jsonResponse({ success: true, instagram_media_id: publishData.id }, 200)
  } catch (err) {
    // Met token als die al bekend is; anders een vaste tekst (geen redact zonder token-argument).
    const safeErr = currentAccessToken
      ? redact(String(err), currentAccessToken)
      : "Onverwachte fout vóór kanaalkoppeling; details niet gelogd."
    console.error("[publish-post] Onverwachte fout:", safeErr)

    // Na verzending: uitkomst onbekend, dus geen retry en geen vrijgave van de claim.
    if (sentPublish && unknownOutcomeGuard) {
      await markOutcomeUnknown(unknownOutcomeGuard.client, unknownOutcomeGuard.postId, "onverwachte fout na verzenden", currentAccessToken)
      return jsonResponse({ error: "uitkomst_onbekend", final: true }, 200)
    }

    return jsonResponse({ error: "Onverwachte fout" }, 500)
  }
})
