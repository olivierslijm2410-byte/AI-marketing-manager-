import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import { isKillswitchActive, pauseOnMeta } from "../_shared/killswitch.mjs"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

const META_API_VERSION = "v23.0"
const META_API_BASE = `https://graph.facebook.com/${META_API_VERSION}`

interface CreateMetaCampaignRequest {
  campaign_id: string
}

interface AdsCampaignRow {
  id: string
  user_id: string
  channel_id: string
  post_id: string | null
  name: string
  objective: string | null
  status: string
  lifetime_budget: number
  daily_budget: number
  currency: string
  meta_campaign_id: string | null
}

interface ChannelRow {
  id: string
  instagram_account_id: string | null
  instagram_ads_account_id: string | null
  facebook_page_id: string | null
  website_url: string | null
}

interface PostRow {
  id: string
  status: string
  platform_post_id: string | null
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

// v1: brede, veilige mapping — geen Pixel/Conversions API-afhankelijkheid,
// geen fijnmazige interesse-targeting (zie toelichting in Stap 3-plan).
function mapObjectiveToMeta(objective: string | null): { campaignObjective: string; optimizationGoal: string } {
  switch (objective) {
    case "bereik":
      return { campaignObjective: "OUTCOME_AWARENESS", optimizationGoal: "REACH" }
    case "verkeer":
      return { campaignObjective: "OUTCOME_TRAFFIC", optimizationGoal: "LINK_CLICKS" }
    case "conversies":
      // Bewust OUTCOME_ENGAGEMENT i.p.v. OUTCOME_SALES: dat laatste vereist een
      // Pixel/Conversions API-koppeling die er nog niet is. Post-engagement is
      // de veiligste brede proxy zonder extra setup.
      return { campaignObjective: "OUTCOME_ENGAGEMENT", optimizationGoal: "POST_ENGAGEMENT" }
    default:
      return { campaignObjective: "OUTCOME_AWARENESS", optimizationGoal: "REACH" }
  }
}

function getAdAccountId(): string {
  const raw = Deno.env.get("META_AD_ACCOUNT_ID") ?? ""
  return raw.startsWith("act_") ? raw : `act_${raw}`
}

function extractMetaErrorMessage(data: Record<string, unknown>): string {
  const error = (data as { error?: { message?: string; error_user_msg?: string } })?.error
  // error_user_msg is Meta's mens-leesbare toelichting (vaak veel specifieker
  // dan het generieke "Invalid parameter" in message).
  return error?.error_user_msg ?? error?.message ?? "Onbekende Meta-fout"
}

async function metaApiCall(
  path: string,
  method: "GET" | "POST",
  body: Record<string, unknown> | undefined,
  label: string,
): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const token = Deno.env.get("META_ADS_SYSTEM_USER_TOKEN")!
  const url = new URL(`${META_API_BASE}${path}`)

  let res: Response
  try {
    if (method === "GET") {
      url.searchParams.set("access_token", token)
      res = await fetch(url.toString(), { method: "GET" })
    } else {
      const form = new URLSearchParams()
      for (const [key, value] of Object.entries(body ?? {})) {
        form.set(key, typeof value === "string" ? value : JSON.stringify(value))
      }
      form.set("access_token", token)
      res = await fetch(url.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      })
    }
  } catch (err) {
    console.log(`[create-meta-campaign] ${label}: netwerkfout: ${String(err)}`)
    return { ok: false, data: { error: { message: `Netwerkfout bij ${label}: ${String(err)}` } } }
  }

  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    console.log(`[create-meta-campaign] ${label}: Meta gaf foutstatus ${res.status}: ${JSON.stringify(data)}`)
  }
  return { ok: res.ok, data }
}

// Best-effort opruimen als een latere stap in de keten faalt: voorkomt dat er
// een half aangemaakte campagne/adset op Meta blijft hangen zonder dat wij
// daar een geldig meta_campaign_id voor hebben opgeslagen.
async function cleanupMetaObject(objectId: string | undefined, label: string) {
  if (!objectId) return
  const result = await metaApiCall(`/${objectId}`, "POST", { status: "DELETED" }, `cleanup ${label}`)
  if (!result.ok) {
    console.error(`[create-meta-campaign] Opruimen van ${label} (${objectId}) is mislukt — mogelijk handmatige controle nodig in Meta Ads Manager.`)
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders })
  }

  try {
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

    const supabaseAdmin: SupabaseClient = createClient(supabaseUrl, supabaseServiceRoleKey)

    // Killswitch: geen nieuwe campagnes op Meta zolang de noodstop actief is (fail-closed).
    if (await isKillswitchActive(supabaseAdmin, user.id)) {
      return jsonResponse({ error: "De noodstop is actief. Schakel deze eerst uit om campagnes aan te maken." }, 423)
    }

    const { campaign_id }: CreateMetaCampaignRequest = await req.json()
    if (!campaign_id) {
      return jsonResponse({ error: "campaign_id is verplicht." }, 400)
    }

    // Stap 1: campagne ophalen. Alleen status 'goedgekeurd' en nog geen
    // meta_campaign_id mag hier doorheen — dit is de idempotency-grens:
    // een tweede aanroep op dezelfde campagne wordt hier al geblokkeerd.
    const { data: campaign, error: campaignError } = await supabaseAdmin
      .from("ads_campaigns")
      .select("id, user_id, channel_id, post_id, name, objective, status, lifetime_budget, daily_budget, currency, meta_campaign_id")
      .eq("id", campaign_id)
      .eq("user_id", user.id)
      .maybeSingle<AdsCampaignRow>()

    if (campaignError) {
      return jsonResponse({ error: "Kon campagne niet ophalen." }, 500)
    }
    if (!campaign) {
      return jsonResponse({ error: "Campagne niet gevonden." }, 404)
    }
    if (campaign.meta_campaign_id) {
      return jsonResponse({ error: "Deze campagne is al aangemaakt op Meta." }, 409)
    }
    if (campaign.status !== "goedgekeurd") {
      return jsonResponse(
        { error: `Campagne staat op status '${campaign.status}', alleen 'goedgekeurd' mag naar Meta gestuurd worden.` },
        400,
      )
    }
    if (!campaign.post_id) {
      return jsonResponse({ error: "Campagne heeft geen gekoppelde post." }, 400)
    }

    // Stap 2: kanaalgegevens (Instagram + gekoppelde Facebook-pagina)
    const { data: channel, error: channelError } = await supabaseAdmin
      .from("channels")
      .select("id, instagram_account_id, instagram_ads_account_id, facebook_page_id, website_url")
      .eq("id", campaign.channel_id)
      .eq("user_id", user.id)
      .maybeSingle<ChannelRow>()

    if (channelError) {
      return jsonResponse({ error: "Kon kanaal niet ophalen." }, 500)
    }
    if (!channel || !channel.instagram_ads_account_id || !channel.facebook_page_id) {
      return jsonResponse(
        { error: "Kanaal mist instagram_ads_account_id of facebook_page_id, nodig voor de Meta-creative." },
        400,
      )
    }

    // Stap 3: post ophalen — moet daadwerkelijk gepubliceerd zijn met een geldig Meta-media-ID
    const { data: post, error: postError } = await supabaseAdmin
      .from("posts")
      .select("id, status, platform_post_id")
      .eq("id", campaign.post_id)
      .eq("user_id", user.id)
      .maybeSingle<PostRow>()

    if (postError) {
      return jsonResponse({ error: "Kon post niet ophalen." }, 500)
    }
    if (!post || post.status !== "geplaatst" || !post.platform_post_id) {
      return jsonResponse(
        { error: "De gekoppelde post is niet (meer) gepubliceerd op Instagram, kan niet als advertentie-basis dienen." },
        400,
      )
    }

    const adAccountId = getAdAccountId()
    const { campaignObjective, optimizationGoal } = mapObjectiveToMeta(campaign.objective)

    // Meta vereist een call-to-action-link op de creative, ook bij bereik-
    // advertenties. Gebruik de eigen website als die bekend is; anders een
    // veilige fallback naar de Facebook-pagina — behalve bij 'verkeer', waar
    // de link de kern van de advertentie is en een gok ongepast zou zijn.
    const ctaLink = channel.website_url ?? `https://www.facebook.com/${channel.facebook_page_id}`
    if (campaign.objective === "verkeer" && !channel.website_url) {
      return jsonResponse(
        { error: "Voor een 'verkeer'-campagne is een website-URL vereist. Vul deze eerst in bij het kanaal." },
        400,
      )
    }

    let createdCampaignId: string | undefined
    let createdAdSetId: string | undefined
    let createdCreativeId: string | undefined

    // --- Stap A: Campagne aanmaken op Meta, status PAUSED ---
    const campaignResult = await metaApiCall(
      `/${adAccountId}/campaigns`,
      "POST",
      {
        name: campaign.name,
        objective: campaignObjective,
        status: "PAUSED",
        special_ad_categories: JSON.stringify([]),
        // Budget wordt op advertentieset-niveau gezet (geen Advantage Campaign
        // Budget), dus Meta vereist dat dit expliciet op false staat.
        is_adset_budget_sharing_enabled: "false",
      },
      "campagne aanmaken",
    )

    if (!campaignResult.ok) {
      const metaError = extractMetaErrorMessage(campaignResult.data)
      await supabaseAdmin
        .from("ads_campaigns")
        .update({ status: "mislukt", meta_error: metaError, updated_at: new Date().toISOString() })
        .eq("id", campaign.id)
      await supabaseAdmin.from("ads_audit_log").insert({
        user_id: user.id,
        ads_campaign_id: campaign.id,
        action: "mislukt",
        result: "failed",
        meta_error: metaError,
      })
      return jsonResponse({ error: `Meta-campagne aanmaken mislukt: ${metaError}` }, 502)
    }
    createdCampaignId = String(campaignResult.data.id)

    // --- Stap B: Advertentieset aanmaken (budget + brede targeting, v1) ---
    const dailyBudgetCents = Math.round(campaign.daily_budget * 100)

    const adSetResult = await metaApiCall(
      `/${adAccountId}/adsets`,
      "POST",
      {
        name: `${campaign.name} - advertentieset`,
        campaign_id: createdCampaignId,
        // Meta staat geen daily_budget EN lifetime_budget tegelijk toe op een
        // advertentieset. We sturen alleen het dagbudget door — dat is de
        // doorlopende limiet die Meta zelf hard afdwingt. Het lifetime_budget
        // blijft ons eigen interne controleplafond, bewaakt via spent_amount-
        // synchronisatie (Stap 6): wij pauzeren de campagne zelf zodra dat
        // bereikt is, in plaats van dit aan Meta's lifetime_budget over te laten.
        daily_budget: dailyBudgetCents,
        billing_event: "IMPRESSIONS",
        optimization_goal: optimizationGoal,
        bid_strategy: "LOWEST_COST_WITHOUT_CAP",
        targeting: JSON.stringify({
          geo_locations: { countries: ["NL"] },
          age_min: 18,
          age_max: 65,
        }),
        status: "PAUSED",
        // EU Digital Services Act vereist expliciete begunstigde/betaler-info
        // bij advertenties gericht op de EU. Wij adverteren voor eigen
        // rekening, dus beide velden zijn de eigen bedrijfsnaam.
        dsa_beneficiary: "OS Digital Commerce",
        dsa_payor: "OS Digital Commerce",
      },
      "advertentieset aanmaken",
    )

    if (!adSetResult.ok) {
      const metaError = extractMetaErrorMessage(adSetResult.data)
      await cleanupMetaObject(createdCampaignId, "campagne")
      await supabaseAdmin
        .from("ads_campaigns")
        .update({ status: "mislukt", meta_error: metaError, updated_at: new Date().toISOString() })
        .eq("id", campaign.id)
      await supabaseAdmin.from("ads_audit_log").insert({
        user_id: user.id,
        ads_campaign_id: campaign.id,
        action: "mislukt",
        result: "failed",
        meta_error: metaError,
      })
      return jsonResponse({ error: `Meta-advertentieset aanmaken mislukt: ${metaError}` }, 502)
    }
    createdAdSetId = String(adSetResult.data.id)

    // --- Stap C: Advertentie-creative aanmaken, verwijzend naar de bestaande Instagram-post ---
    const creativeResult = await metaApiCall(
      `/${adAccountId}/adcreatives`,
      "POST",
      {
        name: `${campaign.name} - creative`,
        object_story_spec: JSON.stringify({
          page_id: channel.facebook_page_id,
          instagram_user_id: channel.instagram_ads_account_id,
          source_instagram_media_id: post.platform_post_id,
          link_data: { link: ctaLink },
        }),
      },
      "creative aanmaken",
    )

    if (!creativeResult.ok) {
      const metaError = extractMetaErrorMessage(creativeResult.data)
      await cleanupMetaObject(createdAdSetId, "advertentieset")
      await cleanupMetaObject(createdCampaignId, "campagne")
      await supabaseAdmin
        .from("ads_campaigns")
        .update({ status: "mislukt", meta_error: metaError, updated_at: new Date().toISOString() })
        .eq("id", campaign.id)
      await supabaseAdmin.from("ads_audit_log").insert({
        user_id: user.id,
        ads_campaign_id: campaign.id,
        action: "mislukt",
        result: "failed",
        meta_error: metaError,
      })
      return jsonResponse({ error: `Meta-creative aanmaken mislukt: ${metaError}` }, 502)
    }
    createdCreativeId = String(creativeResult.data.id)

    // --- Stap D: De advertentie zelf aanmaken (PAUSED) ---
    const adResult = await metaApiCall(
      `/${adAccountId}/ads`,
      "POST",
      {
        name: campaign.name,
        adset_id: createdAdSetId,
        creative: JSON.stringify({ creative_id: createdCreativeId }),
        status: "PAUSED",
      },
      "advertentie aanmaken",
    )

    if (!adResult.ok) {
      const metaError = extractMetaErrorMessage(adResult.data)
      await cleanupMetaObject(createdCreativeId, "creative")
      await cleanupMetaObject(createdAdSetId, "advertentieset")
      await cleanupMetaObject(createdCampaignId, "campagne")
      await supabaseAdmin
        .from("ads_campaigns")
        .update({ status: "mislukt", meta_error: metaError, updated_at: new Date().toISOString() })
        .eq("id", campaign.id)
      await supabaseAdmin.from("ads_audit_log").insert({
        user_id: user.id,
        ads_campaign_id: campaign.id,
        action: "mislukt",
        result: "failed",
        meta_error: metaError,
      })
      return jsonResponse({ error: `Meta-advertentie aanmaken mislukt: ${metaError}` }, 502)
    }

    // Alles gelukt: campagne staat nu als PAUSED op Meta, geen geld uitgegeven.
    // Bewust GEEN status 'actief' hier — dat vereist een aparte, expliciete
    // "zet live"-actie die nog niet bestaat (zie plan-toelichting Stap 3).

    // Als de killswitch tijdens het aanmaken is ingeschakeld, pauzeren we deze
    // nieuwe campagne direct en bevestigd op Meta. Dat voorkomt een gat tussen de check hierboven en de opslag.
    if (await isKillswitchActive(supabaseAdmin, user.id)) {
      const pause = await pauseOnMeta({ metaId: createdCampaignId, token: Deno.env.get("META_ADS_SYSTEM_USER_TOKEN") ?? "" })
      if (pause.status !== "bevestigd") {
        // Meta-ID opslaan, zodat een volgende noodstop deze campagne opnieuw controleert.
        await supabaseAdmin
          .from("ads_campaigns")
          .update({ meta_campaign_id: createdCampaignId, status: "mislukt", meta_error: "noodstop_tijdens_aanmaken", updated_at: new Date().toISOString() })
          .eq("id", campaign.id)
        console.error(`[create-meta-campaign] Killswitch actief maar campagne ${createdCampaignId} niet bevestigd gepauzeerd (${pause.reden}).`)
        return jsonResponse(
          { error: "De noodstop is tijdens het aanmaken geactiveerd; de nieuwe campagne moet handmatig in Meta gecontroleerd worden.", meta_campaign_id: createdCampaignId },
          409,
        )
      }
    }

    const { error: updateError } = await supabaseAdmin
      .from("ads_campaigns")
      .update({
        meta_campaign_id: createdCampaignId,
        status: "gepauzeerd",
        meta_error: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", campaign.id)

    if (updateError) {
      console.error(`[create-meta-campaign] Campagne ${createdCampaignId} aangemaakt op Meta maar kon niet opgeslagen worden in ads_campaigns:`, updateError)
      return jsonResponse(
        {
          error: "Campagne is aangemaakt op Meta (PAUSED), maar kon niet worden opgeslagen in de database. Neem contact op.",
          meta_campaign_id: createdCampaignId,
        },
        500,
      )
    }

    await supabaseAdmin.from("ads_audit_log").insert({
      user_id: user.id,
      ads_campaign_id: campaign.id,
      action: "campagne_aangemaakt",
      new_value: { meta_campaign_id: createdCampaignId, status: "PAUSED" },
      result: "success",
    })

    return jsonResponse(
      { campaign_id: campaign.id, meta_campaign_id: createdCampaignId, status: "gepauzeerd" },
      200,
    )
  } catch (err) {
    return jsonResponse({ error: "Onverwachte fout", details: String(err) }, 500)
  }
})
