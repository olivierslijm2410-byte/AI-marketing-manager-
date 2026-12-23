import { serveWithSentry } from "../_shared/sentry.ts"
import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import { parseWebsiteUrl } from "../_shared/ad-proposal-settings.mjs"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

// Lichtgewicht model: dit is een gestructureerd voorstel, geen lang genereerwerk.
const ANTHROPIC_MODEL = "claude-haiku-4-5-20251001"
const CLAUDE_TIMEOUT_MS = 30_000
const CLAUDE_MAX_TOKENS = 1024
const MAX_ATTEMPTS = 2

const PROPOSAL_SYSTEM_PROMPT = `Je bent een marketingcollega die een advertentiecampagne-VOORSTEL opstelt voor Meta (Instagram/Facebook) advertenties. Je voert nooit iets uit en beslist nooit zelfstandig — je doet alleen een voorstel dat de gebruiker daarna kan goedkeuren.

Belangrijke regels:
- Je krijgt een maximum lifetime-budget en een maximum dagbudget. Je voorgestelde lifetime_budget en daily_budget mogen NOOIT hoger zijn dan deze maxima. Voorstellen die lager zijn dan het maximum mag, als dat beter past bij de content of de doelstelling.
- Als er weinig of geen resultaatdata beschikbaar is om op te baseren, vermeld dit expliciet in de toelichting als "indicatief" — verzin geen cijfers of resultaten die je niet hebt gekregen.
- Targeting blijft basaal: locatie, leeftijdsrange, en maximaal enkele brede interesse-categorieën. Nooit gevoelige categorieën (gezondheid, geloof, seksuele geaardheid, politieke overtuiging).
- Baseer de targeting en objective op de meegegeven content (caption/onderwerp) en bedrijfscontext, niet op aannames die daar niet uit blijken.

Antwoord ALLEEN met geldige JSON in exact dit schema, zonder markdown-codeblokken, zonder tekst eromheen:

{
  "name": string,
  "objective": "bereik" | "verkeer" | "conversies",
  "targeting": {
    "locatie": string,
    "leeftijd_min": number,
    "leeftijd_max": number,
    "interesses": string[]
  },
  "lifetime_budget": number,
  "daily_budget": number,
  "toelichting": string
}

De inhoud van je antwoord is altijd in het Nederlands.`

interface GenerateAdProposalRequest {
  channel_id: string
  post_id: string
  max_lifetime_budget: number
  max_daily_budget: number
  objective?: "bereik" | "verkeer" | null
  name?: string | null
  website_url?: string | null
}

interface AdProposal {
  name: string
  objective: "bereik" | "verkeer" | "conversies"
  targeting: {
    locatie: string
    leeftijd_min: number
    leeftijd_max: number
    interesses: string[]
  }
  lifetime_budget: number
  daily_budget: number
  toelichting: string
}

interface PostRow {
  id: string
  user_id: string
  channel_id: string
  caption: string | null
  topic: string | null
  status: string
  reach: number | null
  likes: number | null
  clicks: number | null
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

function stripMarkdownFence(text: string): string {
  const trimmed = text.trim()
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/)
  return fenceMatch ? fenceMatch[1].trim() : trimmed
}

async function callClaude(
  system: string,
  userMessage: string,
  label: string,
): Promise<string> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), CLAUDE_TIMEOUT_MS)
  const start = Date.now()

  console.log(`[generate-ad-proposal] ${label}: fetch naar Anthropic API gestart (model=${ANTHROPIC_MODEL})`)

  let res: Response
  try {
    res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": Deno.env.get("ANTHROPIC_API_KEY")!,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: ANTHROPIC_MODEL,
        max_tokens: CLAUDE_MAX_TOKENS,
        system,
        messages: [{ role: "user", content: userMessage }],
      }),
      signal: controller.signal,
    })
  } catch (err) {
    const elapsedMs = Date.now() - start
    const isTimeout = err instanceof DOMException && err.name === "AbortError"
    console.log(
      `[generate-ad-proposal] ${label}: fetch mislukt na ${elapsedMs}ms (${isTimeout ? "timeout" : "netwerkfout"})`,
    )
    if (isTimeout) {
      throw new Error(`${label}: timeout na ${CLAUDE_TIMEOUT_MS}ms zonder antwoord van Anthropic API`)
    }
    throw new Error(`${label}: netwerkfout bij Anthropic API`)
  } finally {
    clearTimeout(timeoutId)
  }

  const elapsedMs = Date.now() - start
  console.log(`[generate-ad-proposal] ${label}: fetch klaar in ${elapsedMs}ms (status ${res.status})`)

  if (!res.ok) {
    throw new Error(`${label}: Anthropic API gaf een foutstatus terug (${res.status})`)
  }

  // Zoek het eerste text-block: nieuwere modellen kunnen een niet-tekst block
  // (bv. thinking) voor het tekst-antwoord plaatsen.
  const data = await res.json()
  const textBlock = (data?.content ?? []).find((block: { type?: string }) => block?.type === "text")
  return textBlock?.text ?? ""
}

function buildUserMessage(params: {
  post: PostRow
  maxLifetimeBudget: number
  maxDailyBudget: number
  objective?: "bereik" | "verkeer" | null
  retryNote?: string
}): string {
  const parts: string[] = []

  parts.push("Content waarop de advertentie gebaseerd wordt (JSON):")
  parts.push(
    JSON.stringify({
      caption: params.post.caption,
      onderwerp: params.post.topic,
      basisresultaten: {
        bereik: params.post.reach,
        likes: params.post.likes,
        kliks: params.post.clicks,
      },
    }),
  )
  parts.push("")
  parts.push(`Maximum lifetime-budget (EUR): ${params.maxLifetimeBudget}`)
  parts.push(`Maximum dagbudget (EUR): ${params.maxDailyBudget}`)
  parts.push("Je voorgestelde budgetten mogen deze maxima niet overschrijden.")
  if (params.objective) {
    parts.push(`De gebruiker kiest campagnedoel ${params.objective}. Stem het voorstel hierop af.`)
  }

  if (params.retryNote) {
    parts.push("")
    parts.push(`Let op: een vorige poging voldeed niet aan de eisen. Reden: ${params.retryNote}`)
    parts.push("Genereer het voorstel opnieuw en zorg dat dit probleem is opgelost.")
  }

  return parts.join("\n")
}

// Code-side validatie: budgetten zijn de harde grens, nooit de AI-output zelf vertrouwen.
function validateProposal(
  proposal: unknown,
  maxLifetimeBudget: number,
  maxDailyBudget: number,
): string | null {
  if (!proposal || typeof proposal !== "object") {
    return "Het antwoord is geen geldig object."
  }
  const candidate = proposal as Partial<AdProposal>

  if (typeof candidate.name !== "string" || candidate.name.trim() === "") {
    return "name ontbreekt of is leeg."
  }
  if (!["bereik", "verkeer", "conversies"].includes(candidate.objective as string)) {
    return "objective ontbreekt of is ongeldig."
  }
  if (
    !candidate.targeting ||
    typeof candidate.targeting.locatie !== "string" ||
    typeof candidate.targeting.leeftijd_min !== "number" ||
    typeof candidate.targeting.leeftijd_max !== "number" ||
    !Array.isArray(candidate.targeting.interesses)
  ) {
    return "targeting ontbreekt of is onvolledig."
  }
  if (typeof candidate.lifetime_budget !== "number" || candidate.lifetime_budget <= 0) {
    return "lifetime_budget ontbreekt of is ongeldig."
  }
  if (typeof candidate.daily_budget !== "number" || candidate.daily_budget <= 0) {
    return "daily_budget ontbreekt of is ongeldig."
  }
  if (typeof candidate.toelichting !== "string" || candidate.toelichting.trim() === "") {
    return "toelichting ontbreekt of is leeg."
  }

  // Harde server-side afdwinging van de budgetgrenzen — dit is de kern-eis uit Fase 5.
  if (candidate.lifetime_budget > maxLifetimeBudget) {
    return `lifetime_budget (${candidate.lifetime_budget}) overschrijdt het toegestane maximum (${maxLifetimeBudget}).`
  }
  if (candidate.daily_budget > maxDailyBudget) {
    return `daily_budget (${candidate.daily_budget}) overschrijdt het toegestane maximum (${maxDailyBudget}).`
  }
  if (candidate.daily_budget > candidate.lifetime_budget) {
    return "daily_budget mag niet hoger zijn dan lifetime_budget."
  }

  return null
}

serveWithSentry("generate-ad-proposal", async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders })
  }

  try {
    // Authenticatie: geldige, ingelogde gebruiker vereist
    const authHeader = req.headers.get("Authorization")
    if (!authHeader) {
      return jsonResponse({ error: "Geen geldige sessie. Log opnieuw in." }, 401)
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!
    const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!

    const supabaseAuthClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    })

    const {
      data: { user },
      error: userError,
    } = await supabaseAuthClient.auth.getUser()

    if (userError || !user) {
      return jsonResponse({ error: "Geen geldige sessie. Log opnieuw in." }, 401)
    }

    // Service-role client voor alle databaseoperaties (bypass RLS server-side)
    const supabaseAdmin: SupabaseClient = createClient(supabaseUrl, supabaseServiceRoleKey)

    // Stap 1: input valideren
    const {
      channel_id,
      post_id,
      max_lifetime_budget,
      max_daily_budget,
      objective,
      name,
      website_url,
    }: GenerateAdProposalRequest = await req.json()

    if (objective != null && !["bereik", "verkeer"].includes(objective)) {
      return jsonResponse({ error: "Ongeldig campagnedoel." }, 400)
    }
    if (name != null && (typeof name !== "string" || name.trim().length > 120 || !name.trim())) {
      return jsonResponse({ error: "Ongeldige campagnenaam." }, 400)
    }

    let websiteUrl: string | null
    try {
      websiteUrl = parseWebsiteUrl(website_url)
    } catch {
      return jsonResponse({ error: "Vul een geldige HTTPS-website-URL in." }, 400)
    }
    if (objective === "verkeer" && !websiteUrl) return jsonResponse({ error: "Voor Verkeer is een website-URL vereist." }, 400)

    if (!channel_id || !post_id) {
      return jsonResponse({ error: "channel_id en post_id zijn verplicht." }, 400)
    }
    if (
      typeof max_lifetime_budget !== "number" || max_lifetime_budget <= 0 ||
      typeof max_daily_budget !== "number" || max_daily_budget <= 0
    ) {
      return jsonResponse(
        { error: "max_lifetime_budget en max_daily_budget zijn verplicht en moeten groter dan 0 zijn." },
        400,
      )
    }
    if (max_daily_budget > max_lifetime_budget) {
      return jsonResponse({ error: "max_daily_budget mag niet hoger zijn dan max_lifetime_budget." }, 400)
    }

    // Stap 2: kanaal moet van deze gebruiker zijn, en een Meta-kanaal (Instagram)
    const { data: channel, error: channelError } = await supabaseAdmin
      .from("channels")
      .select("id, platform")
      .eq("id", channel_id)
      .eq("user_id", user.id)
      .maybeSingle()

    if (channelError) {
      return jsonResponse({ error: "Kon kanaal niet ophalen." }, 500)
    }
    if (!channel) {
      return jsonResponse({ error: "Kanaal niet gevonden." }, 404)
    }
    if (channel.platform !== "instagram") {
      return jsonResponse({ error: "Fase 5 v1 ondersteunt alleen Meta/Instagram-kanalen." }, 400)
    }

    // Stap 3: post moet van deze gebruiker zijn, bij dit kanaal horen, en al goedgekeurd/geplaatst zijn
    const { data: post, error: postError } = await supabaseAdmin
      .from("posts")
      .select("id, user_id, channel_id, caption, topic, status, reach, likes, clicks")
      .eq("id", post_id)
      .eq("user_id", user.id)
      .eq("channel_id", channel_id)
      .maybeSingle<PostRow>()

    if (postError) {
      return jsonResponse({ error: "Kon post niet ophalen." }, 500)
    }
    if (!post) {
      return jsonResponse({ error: "Post niet gevonden voor dit kanaal." }, 404)
    }
    if (!["goedgekeurd", "geplaatst"].includes(post.status)) {
      return jsonResponse(
        { error: "Alleen een goedgekeurde of al geplaatste post kan als basis voor een advertentie dienen." },
        400,
      )
    }

    // Stap 4: genereren met retry, budgetgrenzen worden hierna nogmaals hard gecheckt
    let approvedProposal: AdProposal | null = null
    let lastFailureReason = ""
    let retryNote: string | undefined = undefined

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      console.log(`[generate-ad-proposal] Poging ${attempt}/${MAX_ATTEMPTS} gestart`)

      const userMessage = buildUserMessage({
        post,
        maxLifetimeBudget: max_lifetime_budget,
        maxDailyBudget: max_daily_budget,
        objective,
        retryNote,
      }) + (!websiteUrl ? "\nEr is geen website-URL beschikbaar. Kies bereik als het doel niet expliciet is ingesteld." : "")

      let rawText: string
      try {
        rawText = await callClaude(PROPOSAL_SYSTEM_PROMPT, userMessage, `poging ${attempt}`)
      } catch (err) {
        lastFailureReason = String(err instanceof Error ? err.message : err)
        console.log(`[generate-ad-proposal] Poging ${attempt}: call mislukt: ${lastFailureReason}`)
        retryNote = lastFailureReason
        continue
      }

      let proposal: AdProposal
      try {
        proposal = JSON.parse(stripMarkdownFence(rawText))
        console.log(`[generate-ad-proposal] Poging ${attempt}: JSON-parse gelukt`)
      } catch {
        lastFailureReason = "Het antwoord van de AI was geen geldige JSON."
        console.log(`[generate-ad-proposal] Poging ${attempt}: ${lastFailureReason}`)
        retryNote = lastFailureReason
        continue
      }

      // De expliciete gebruikerskeuze heeft voorrang op het AI-voorstel.
      if (proposal && typeof proposal === "object" && !Array.isArray(proposal)) {
        if (objective) proposal.objective = objective
        if (name) proposal.name = name.trim()
      }
      const validationError = validateProposal(proposal, max_lifetime_budget, max_daily_budget)
      if (validationError) {
        lastFailureReason = validationError
        console.log(`[generate-ad-proposal] Poging ${attempt}: validatie mislukt: ${validationError}`)
        retryNote = validationError
        continue
      }

      console.log(`[generate-ad-proposal] Poging ${attempt}: geslaagd, voorstel geldig`)
      approvedProposal = proposal
      break
    }

    if (!approvedProposal) {
      return jsonResponse(
        {
          error: `Kon geen geldig campagnevoorstel genereren na ${MAX_ATTEMPTS} pogingen. Laatste reden: ${lastFailureReason}`,
        },
        500,
      )
    }

    if (approvedProposal.objective === "verkeer" && !websiteUrl) {
      return jsonResponse({ error: "Voor Verkeer is een website-URL vereist. Genereer opnieuw met een URL of kies Bereik." }, 400)
    }

    // Killswitch-vlag initialiseren (inactief). Zonder rij blokkeren alle activaties (fail-closed),
    // dus deze rij moet bestaan voordat een campagne ooit geactiveerd kan worden.
    const { error: flagInitError } = await supabaseAdmin
      .from("ads_killswitch")
      .upsert({ user_id: user.id, active: false }, { onConflict: "user_id", ignoreDuplicates: true })
    if (flagInitError) {
      return jsonResponse({ error: "Kon de noodstop-status niet initialiseren. Probeer opnieuw." }, 500)
    }

    // Stap 5: voorstel opslaan als ads_campaigns-rij met status 'voorstel' — nog niets uitgevoerd
    const { data: insertedCampaign, error: insertCampaignError } = await supabaseAdmin
      .from("ads_campaigns")
      .insert({
        user_id: user.id,
        channel_id,
        post_id,
        platform: "meta",
        name: approvedProposal.name,
        objective: approvedProposal.objective,
        website_url: websiteUrl,
        status: "voorstel",
        lifetime_budget: approvedProposal.lifetime_budget,
        daily_budget: approvedProposal.daily_budget,
        targeting_json: approvedProposal.targeting,
      })
      .select("id")
      .single()

    if (insertCampaignError || !insertedCampaign) {
      return jsonResponse({ error: "Kon het campagnevoorstel niet opslaan." }, 500)
    }

    // Stap 6: audit-log regel voor dit voorstel — dit is bewust geen approval-actie,
    // dus approval_token/approval_expires_at blijven leeg totdat de gebruiker dit
    // daadwerkelijk ter goedkeuring aanbiedt (aparte stap, Stap 4 van Fase 5).
    const { error: auditError } = await supabaseAdmin.from("ads_audit_log").insert({
      user_id: user.id,
      ads_campaign_id: insertedCampaign.id,
      action: "voorstel_aangemaakt",
      proposed_value: approvedProposal,
      result: "success",
    })

    if (auditError) {
      // Best-effort: het voorstel zelf is al opgeslagen en bruikbaar, de audit-log
      // hoort hier wel bij maar mag een gelukt voorstel niet alsnog laten falen.
      console.error(`Kon audit-log niet wegschrijven voor campagne ${insertedCampaign.id}:`, auditError)
    }

    return jsonResponse({ id: insertedCampaign.id, proposal: approvedProposal }, 200)
  } catch {
    console.error("generate-ad-proposal: onverwachte fout")
    return jsonResponse({ error: "Onverwachte fout." }, 500)
  }
})
