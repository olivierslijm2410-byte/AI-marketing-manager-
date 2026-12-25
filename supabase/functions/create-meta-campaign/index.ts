import { serveWithSentry } from "../_shared/sentry.ts"
import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import { isKillswitchActive } from "../_shared/killswitch.mjs"
import { metaCodeText, metaDeleteConfirmed, metaRequest, pauseOnMeta } from "../_shared/meta-ads.mjs"
import { creationFailureOutcome } from "../_shared/killswitch.mjs"
import { buildAdsetTargeting, parseTargeting, resolveTargeting, validateBudgets, verifyAdsetTargeting, verifySpendCap } from "../_shared/meta-targeting.mjs"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

interface AdsCampaignRow {
  id: string
  user_id: string
  channel_id: string
  post_id: string | null
  name: string
  objective: string | null
  website_url: string | null
  status: string
  lifetime_budget: number
  daily_budget: number
  currency: string
  meta_campaign_id: string | null
  targeting_json: unknown
}

interface ChannelRow {
  id: string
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

// v1: brede, veilige mapping — geen Pixel/Conversions API-afhankelijkheid.
function mapObjectiveToMeta(objective: string | null): { campaignObjective: string; optimizationGoal: string } {
  switch (objective) {
    case "bereik":
      return { campaignObjective: "OUTCOME_AWARENESS", optimizationGoal: "REACH" }
    case "verkeer":
      return { campaignObjective: "OUTCOME_TRAFFIC", optimizationGoal: "LINK_CLICKS" }
    case "conversies":
      // OUTCOME_ENGAGEMENT i.p.v. OUTCOME_SALES: dat vereist een Pixel/Conversions API-koppeling.
      return { campaignObjective: "OUTCOME_ENGAGEMENT", optimizationGoal: "POST_ENGAGEMENT" }
    default:
      return { campaignObjective: "OUTCOME_AWARENESS", optimizationGoal: "REACH" }
  }
}

// Meta verwacht strings in de form-body; objecten worden als JSON meegestuurd.
function formParams(values: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(values)) {
    out[key] = typeof value === "string" ? value : JSON.stringify(value)
  }
  return out
}

serveWithSentry("create-meta-campaign", async (req) => {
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
    const token = Deno.env.get("META_ADS_SYSTEM_USER_TOKEN") ?? ""
    const adAccountRaw = Deno.env.get("META_AD_ACCOUNT_ID") ?? ""
    const adAccountId = adAccountRaw.startsWith("act_") ? adAccountRaw : `act_${adAccountRaw}`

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

    const admin: SupabaseClient = createClient(supabaseUrl, supabaseServiceRoleKey)

    const { campaign_id } = (await req.json().catch(() => ({}))) as { campaign_id?: string }
    if (!campaign_id) {
      return jsonResponse({ error: "campaign_id is verplicht." }, 400)
    }

    // Vroege, goedkope controles (de definitieve, atomische controle volgt in de claim hieronder).
    if (await isKillswitchActive(admin, user.id)) {
      return jsonResponse({ error: "De noodstop is actief. Schakel deze eerst uit om campagnes aan te maken." }, 423)
    }

    const { data: campaign, error: campaignError } = await admin
      .from("ads_campaigns")
      .select("id, user_id, channel_id, post_id, name, objective, status, lifetime_budget, daily_budget, currency, meta_campaign_id, website_url, targeting_json")
      .eq("id", campaign_id)
      .eq("user_id", user.id)
      .maybeSingle<AdsCampaignRow>()

    if (campaignError) return jsonResponse({ error: "Kon campagne niet ophalen." }, 500)
    if (!campaign) return jsonResponse({ error: "Campagne niet gevonden." }, 404)
    if (campaign.meta_campaign_id) return jsonResponse({ error: "Deze campagne is al aangemaakt op Meta." }, 409)
    if (campaign.status !== "goedgekeurd") {
      return jsonResponse({ error: "Alleen een goedgekeurde campagne kan naar Meta worden gestuurd." }, 400)
    }
    if (!campaign.post_id) return jsonResponse({ error: "Campagne heeft geen gekoppelde post." }, 400)

    // Budget vóór elke Meta-aanroep: positieve gehele centen, en het dagbudget niet hoger dan het lifetime-budget.
    let lifetimeCents: number
    let dailyCents: number
    try {
      ;({ lifetimeCents, dailyCents } = validateBudgets({ lifetime: campaign.lifetime_budget, daily: campaign.daily_budget }))
    } catch (err) {
      if (err instanceof Error && err.message === "dagbudget_hoger_dan_lifetime") {
        return jsonResponse({ error: "Het dagbudget mag niet hoger zijn dan het lifetime-budget." }, 400)
      }
      return jsonResponse({ error: "Budgetten moeten positieve bedragen zijn met maximaal 2 decimalen." }, 400)
    }

    const { data: channel, error: channelError } = await admin
      .from("channels")
      .select("id, instagram_ads_account_id, facebook_page_id, website_url")
      .eq("id", campaign.channel_id)
      .eq("user_id", user.id)
      .maybeSingle<ChannelRow>()

    if (channelError) return jsonResponse({ error: "Kon kanaal niet ophalen." }, 500)
    if (!channel || !channel.instagram_ads_account_id || !channel.facebook_page_id) {
      return jsonResponse({ error: "Kanaal mist de gegevens die nodig zijn voor de Meta-advertentie." }, 400)
    }

    const { data: post, error: postError } = await admin
      .from("posts")
      .select("id, status, platform_post_id")
      .eq("id", campaign.post_id)
      .eq("user_id", user.id)
      .maybeSingle<PostRow>()

    if (postError) return jsonResponse({ error: "Kon post niet ophalen." }, 500)
    if (!post || post.status !== "geplaatst" || !post.platform_post_id) {
      return jsonResponse({ error: "De gekoppelde post is niet (meer) gepubliceerd op Instagram." }, 400)
    }

    const ctaLink = campaign.website_url ?? channel.website_url ?? `https://www.facebook.com/${channel.facebook_page_id}`
    if (campaign.objective === "verkeer" && !campaign.website_url && !channel.website_url) {
      return jsonResponse({ error: "Voor een 'verkeer'-campagne is een website-URL vereist." }, 400)
    }

    // Doelgroep vertalen naar Meta-targeting VÓÓR er iets op Meta wordt aangemaakt. Lukt dat niet exact,
    // dan wordt er niets aangemaakt en stoppen we (fail-closed): nooit een andere of lege doelgroep.
    let parsedTargeting: ReturnType<typeof parseTargeting>
    let expectedTargeting: ReturnType<typeof buildAdsetTargeting>
    try {
      parsedTargeting = parseTargeting(campaign.targeting_json)
      const resolved = await resolveTargeting(parsedTargeting, async (type: string, q: string) => {
        const params: Record<string, string> = type === "adgeolocation"
          ? { type, q, location_types: JSON.stringify(["city"]) }
          : { type, q }
        const res = await metaRequest({ method: "GET", path: "/search", params, token })
        if (res.kind !== "ok" || !Array.isArray(res.body?.data)) throw new Error("meta_zoeken_mislukt")
        return res.body.data
      })
      expectedTargeting = buildAdsetTargeting(parsedTargeting, resolved)
    } catch (err) {
      const msg = err instanceof Error ? err.message : ""
      if (msg === "ongeldige_targeting") return jsonResponse({ error: "De doelgroep van deze campagne is ongeldig." }, 400)
      if (msg === "locatie_onbekend") return jsonResponse({ error: "De locatie is bij Meta niet gevonden (alleen plaatsen in Nederland). Pas de locatie aan." }, 400)
      if (msg === "interesse_onbekend") return jsonResponse({ error: "Een interesse is bij Meta niet gevonden. Pas de interesses aan." }, 400)
      return jsonResponse({ error: "De doelgroep kon niet worden opgezocht bij Meta. Probeer het opnieuw." }, 502)
    }

    // Stap 1: ATOMISCHE CLAIM. Alleen één aanroep krijgt hem; de vlag wordt in dezelfde transactie gecontroleerd.
    const { error: claimError } = await admin.rpc("ads_claim_meta_creation", { p_user_id: user.id, p_campaign_id: campaign.id })
    if (claimError) {
      const msg = String(claimError.message ?? "")
      if (msg.includes("killswitch_actief") || msg.includes("killswitch_ontbreekt")) {
        return jsonResponse({ error: "De noodstop is actief. Schakel deze eerst uit om campagnes aan te maken." }, 423)
      }
      return jsonResponse({ error: "Deze campagne wordt al aangemaakt of is al aangemaakt op Meta." }, 409)
    }

    const markFailed = async (metaError: string) => {
      await admin
        .from("ads_campaigns")
        .update({ status: "mislukt", meta_error: metaError, updated_at: new Date().toISOString() })
        .eq("id", campaign.id)
        .eq("user_id", user.id)
      await admin.from("ads_audit_log").insert({
        user_id: user.id,
        ads_campaign_id: campaign.id,
        action: "mislukt",
        result: "failed",
        meta_error: metaError,
      })
    }

    // Opruimen van objecten die al op Meta bestaan (alleen code-gebaseerde logging).
    // Geeft true terug als het object zeker verwijderd is (of niet bestond).
    const cleanup = async (objectId: string | null, label: string): Promise<boolean> => {
      if (!objectId) return true
      const res = await metaRequest({ method: "POST", path: `/${encodeURIComponent(objectId)}`, params: { status: "DELETED" }, token })
      if (!metaDeleteConfirmed(res)) {
        console.error(`Opruimen van ${label} niet bevestigd door Meta; handmatige controle in Meta Ads Manager nodig.`)
        return false
      }
      return true
    }

    // Opruimen in volgorde. Geeft per object de uitkomst terug: alleen `bevestigd: true` als Meta de verwijdering
    // van dit ID expliciet bevestigt (success:true). Elk object wordt los beoordeeld.
    const ruimOp = async (objecten: { id: string | null; label: string }[]): Promise<{ id: string; label: string; bevestigd: boolean }[]> => {
      const uitkomsten: { id: string; label: string; bevestigd: boolean }[] = []
      for (const o of objecten) {
        if (!o.id) continue
        uitkomsten.push({ id: o.id, label: o.label, bevestigd: await cleanup(o.id, o.label) })
      }
      return uitkomsten
    }

    // Mislukking afhandelen. De campagne is pas verwijderd als Meta dat voor DIT campagne-ID bevestigt, en de
    // verwijderuitkomst is in het register vastgelegd. Onderdelen worden apart gerapporteerd. Elke onzekerheid of
    // registerfout geeft handmatige controle; het register blijft dan staan, zodat de noodstop het ziet.
    const mislukt = async (
      reden: string,
      opruimen: { id: string | null; label: string }[],
      publiekeFout: string,
      bewaarMetaId: string | null,
    ) => {
      // Duurzame markering VÓÓR de eerste externe delete. Lukt die niet (of is er geen registerrij), dan wordt er
      // niets bij Meta verwijderd: de campagne blijft in het register en de noodstop pakt haar aan.
      const heeftOnderdelen = opruimen.some((o) => o.id)
      let gestartOk = true
      if (bewaarMetaId && heeftOnderdelen) {
        const { data: gestart, error: gestartError } = await admin
          .from("ads_meta_objecten")
          .update({ verwijdering_gestart_at: new Date().toISOString() })
          .eq("meta_campaign_id", bewaarMetaId)
          .eq("user_id", user.id)
          .is("verwijderd_bevestigd_at", null)
          .select("meta_campaign_id")
        gestartOk = !gestartError && (gestart ?? []).length === 1
        if (!gestartOk) console.error("Verwijdering-markering kon niet worden vastgelegd; Meta niet aangeroepen")
      }
      const uitkomsten = gestartOk
        ? await ruimOp(opruimen)
        : opruimen.filter((o) => o.id).map((o) => ({ id: o.id as string, label: o.label, bevestigd: false }))
      const campagneUitkomst = bewaarMetaId ? uitkomsten.find((u) => u.id === bewaarMetaId) : undefined
      const campagneVerwijderd = campagneUitkomst?.bevestigd === true
      const nietBevestigd = uitkomsten.filter((u) => !u.bevestigd)

      // Verwijderuitkomst vastleggen in het register (alleen als de campagne bij het register hoort).
      let registerOk = true
      if (bewaarMetaId) {
        const { error: recordError } = await admin.rpc("ads_record_meta_deletion", {
          p_user_id: user.id,
          p_meta_campaign_id: bewaarMetaId,
          p_bevestigd: campagneVerwijderd,
          p_uitkomsten: uitkomsten,
        })
        registerOk = !recordError
        if (recordError) console.error("Verwijderuitkomst kon niet in het register worden vastgelegd.")
      }

      if (registerOk && campagneVerwijderd && nietBevestigd.length === 0) {
        await markFailed(reden)
        return jsonResponse({ error: `${publiekeFout} De objecten op Meta zijn teruggedraaid (Meta heeft het verwijderen bevestigd).` }, 502)
      }

      // Handmatige controle: sla de open ID's op, zodat de noodstop en de gebruiker ze zien.
      const open = nietBevestigd.map((u) => `${u.label} (${u.id})`).join(", ")
      const detail = `handmatige_controle_nodig (${reden}; niet bevestigd verwijderd: ${open || "geen"}${registerOk ? "" : "; registerfout"}${gestartOk ? "" : "; verwijdering_niet_gestart"})`
      await admin
        .from("ads_campaigns")
        .update({
          status: "mislukt",
          meta_error: "handmatige_controle_nodig",
          ...(bewaarMetaId ? { meta_campaign_id: bewaarMetaId } : {}),
          updated_at: new Date().toISOString(),
        })
        .eq("id", campaign.id)
        .eq("user_id", user.id)
      await admin.from("ads_audit_log").insert({
        user_id: user.id,
        ads_campaign_id: campaign.id,
        action: "mislukt",
        result: "failed",
        meta_error: detail,
      })
      const bericht = !gestartOk
        ? "De verwijdering kon niet worden gestart (registerfout); er is niets bij Meta verwijderd."
        : !registerOk
        ? "De verwijdering kon niet worden vastgelegd in de database."
        : campagneVerwijderd
          ? `De campagne is verwijderd bevestigd, maar niet alle onderdelen. Niet bevestigd: ${open}.`
          : `Het verwijderen op Meta is NIET bevestigd voor: ${open || "de campagne"}.`
      return jsonResponse({ error: `${publiekeFout} ${bericht} Handmatige controle in Meta Ads Manager is nodig.` }, 500)
    }

    // Stap 2: campagne op Meta, PAUSED. De naam is door de gebruiker in te vullen en bewijst niets over eigendom;
    // eigendom wordt vastgelegd in het server-side register (ads_meta_objecten) in stap 2a.
    const { campaignObjective, optimizationGoal } = mapObjectiveToMeta(campaign.objective)
    const campaignRes = await metaRequest({
      method: "POST",
      path: `/${adAccountId}/campaigns`,
      params: formParams({
        name: campaign.name,
        objective: campaignObjective,
        status: "PAUSED",
        special_ad_categories: [],
        is_adset_budget_sharing_enabled: "false",
        // Externe budgetbegrenzing: Meta stopt met uitgeven zodra het lifetime-budget (in centen) is bereikt.
        spend_cap: lifetimeCents,
      }),
      token,
    })

    if (campaignRes.kind !== "ok" || !campaignRes.body?.id) {
      const reden = campaignRes.kind === "meta_fout" ? metaCodeText(campaignRes.body) : `aanmaken_onbekend (${campaignRes.kind})`
      await markFailed(reden)
      return jsonResponse({ error: "Meta-campagne aanmaken mislukt. Controleer Meta Ads Manager voordat je opnieuw probeert." }, 502)
    }
    const metaCampaignId = String(campaignRes.body.id)

    // Stap 2a: eigendom vastleggen in het register, VOOR alles wat daarna kan mislukken.
    // Lukt dat niet, dan verwijderen we de Meta-campagne: een niet-geregistreerde campagne kan de noodstop niet veilig bereiken.
    let registered = false
    for (let attempt = 0; attempt < 3 && !registered; attempt++) {
      const { error: registerError } = await admin
        .from("ads_meta_objecten")
        .insert({ meta_campaign_id: metaCampaignId, user_id: user.id, campaign_id: campaign.id })
      registered = !registerError
    }
    if (!registered) {
      console.error("Meta-campagne aangemaakt, maar eigendom kon niet worden vastgelegd; verwijderen bij Meta wordt geprobeerd.")
      // Duurzame markering op de campagne VÓÓR het verwijderen: de noodstop ziet dan een open geval (handmatige controle).
      const { data: gemarkeerd, error: markeerError } = await admin
        .from("ads_campaigns")
        .update({ meta_campaign_id: metaCampaignId, meta_error: "handmatige_controle_nodig", updated_at: new Date().toISOString() })
        .eq("id", campaign.id)
        .eq("user_id", user.id)
        .select("id")
      const markeringOk = !markeerError && (gemarkeerd ?? []).length === 1
      const cleanedUp = markeringOk ? await cleanup(metaCampaignId, "campagne (niet geregistreerd)") : false
      const outcome = creationFailureOutcome({ cleanedUp })
      if (outcome.status === "teruggedraaid") {
        // Meta heeft de campagne bevestigd verwijderd: het tijdelijke markerings-ID hoort niet op de campagne te blijven.
        const { error: clearError } = await admin
          .from("ads_campaigns")
          .update({ meta_campaign_id: null })
          .eq("id", campaign.id)
          .eq("user_id", user.id)
        if (clearError) console.error("Meta-ID van teruggedraaide campagne kon niet worden leeggemaakt")
        await markFailed(outcome.metaError)
        return jsonResponse({ error: "Campagne kon niet veilig worden vastgelegd en is teruggedraaid. Probeer opnieuw." }, 500)
      }
      // Niet teruggedraaid: het Meta-ID vastleggen op de campagne, zodat handmatige controle en de noodstop het zien.
      // De noodstop meldt geen volledig succes zolang deze campagne handmatige controle vraagt.
      await admin
        .from("ads_campaigns")
        .update({ meta_campaign_id: metaCampaignId, status: "mislukt", meta_error: outcome.metaError, updated_at: new Date().toISOString() })
        .eq("id", campaign.id)
        .eq("user_id", user.id)
      await admin.from("ads_audit_log").insert({
        user_id: user.id,
        ads_campaign_id: campaign.id,
        action: "mislukt",
        new_value: { meta_campaign_id: metaCampaignId },
        result: "failed",
        meta_error: outcome.metaError,
      })
      return jsonResponse(
        {
          error: `Meta-campagne ${metaCampaignId} is aangemaakt, maar kon niet worden vastgelegd of teruggedraaid. Handmatige controle in Meta Ads Manager is nodig.`,
        },
        500,
      )
    }

    // Controle vóór live gebruik: de spend_cap moet op Meta exact staan. Anders gaat er geen advertentieset aan.
    const capRes = await metaRequest({ method: "GET", path: `/${metaCampaignId}`, params: { fields: "spend_cap" }, token })
    if (capRes.kind !== "ok" || !verifySpendCap(capRes.body?.spend_cap, lifetimeCents)) {
      return mislukt(
        `spend_cap_onbevestigd (${capRes.kind})`,
        [{ id: metaCampaignId, label: "campagne (spend_cap onbevestigd)" }],
        "De budgetbegrenzing kon niet op Meta worden bevestigd.",
        metaCampaignId,
      )
    }

    // Stap 2b: Meta-ID DIRECT opslaan. Zo blijft een latere fout herstelbaar via de noodstop.
    const { data: stored, error: storeError } = await admin
      .from("ads_campaigns")
      .update({ meta_campaign_id: metaCampaignId, updated_at: new Date().toISOString() })
      .eq("id", campaign.id)
      .eq("user_id", user.id)
      .select("id")
    if (storeError || !stored || stored.length !== 1) {
      console.error("Meta-campagne aangemaakt en geregistreerd, maar Meta-ID kon niet op de campagne worden opgeslagen; de noodstop pauzeert haar via het register.")
      return jsonResponse({ error: "Campagne is op Meta aangemaakt maar kon niet worden vastgelegd. Neem contact op." }, 500)
    }

    // Stap 3: advertentieset (PAUSED, dagbudget; lifetime blijft intern).
    const adSetRes = await metaRequest({
      method: "POST",
      path: `/${adAccountId}/adsets`,
      params: formParams({
        name: `${campaign.name} - advertentieset`,
        campaign_id: metaCampaignId,
        daily_budget: dailyCents,
        billing_event: "IMPRESSIONS",
        optimization_goal: optimizationGoal,
        bid_strategy: "LOWEST_COST_WITHOUT_CAP",
        targeting: expectedTargeting,
        status: "PAUSED",
        dsa_beneficiary: "OS Digital Commerce",
        dsa_payor: "OS Digital Commerce",
      }),
      token,
    })
    if (adSetRes.kind !== "ok" || !adSetRes.body?.id) {
      return mislukt(
        adSetRes.kind === "meta_fout" ? metaCodeText(adSetRes.body) : `advertentieset_onbekend (${adSetRes.kind})`,
        [{ id: metaCampaignId, label: "campagne" }],
        "Meta-advertentieset aanmaken mislukt.",
        metaCampaignId,
      )
    }
    const adSetId = String(adSetRes.body.id)

    // Controle: de teruggelezen doelgroep op Meta moet overeenkomen met wat we hebben aangevraagd.
    const setRes = await metaRequest({ method: "GET", path: `/${adSetId}`, params: { fields: "targeting" }, token })
    const afwijkingen = setRes.kind === "ok" ? verifyAdsetTargeting(setRes.body?.targeting, expectedTargeting) : ["meta_leesfout"]
    if (afwijkingen.length > 0) {
      // Diagnose: alleen de NAMEN van de teruggelezen geo-sleutels en de afwijkingen, nooit de waarden.
      const teruggelezenGeo = setRes.kind === "ok" ? Object.keys(setRes.body?.targeting?.geo_locations ?? {}) : []
      console.error(`targeting_onbevestigd: afwijkingen=${afwijkingen.join(",")} geo_sleutels=${teruggelezenGeo.join(",") || "geen"}`)
      return mislukt(
        `targeting_onbevestigd (${afwijkingen.join(",")})`,
        [
          { id: adSetId, label: "advertentieset (targeting onbevestigd)" },
          { id: metaCampaignId, label: "campagne (targeting onbevestigd)" },
        ],
        "De doelgroep kon niet worden bevestigd op Meta.",
        metaCampaignId,
      )
    }

    // Stap 4: creative.
    const creativeRes = await metaRequest({
      method: "POST",
      path: `/${adAccountId}/adcreatives`,
      params: formParams({
        name: `${campaign.name} - creative`,
        object_story_spec: {
          page_id: channel.facebook_page_id,
          instagram_user_id: channel.instagram_ads_account_id,
          source_instagram_media_id: post.platform_post_id,
          link_data: { link: ctaLink },
        },
      }),
      token,
    })
    if (creativeRes.kind !== "ok" || !creativeRes.body?.id) {
      return mislukt(
        creativeRes.kind === "meta_fout" ? metaCodeText(creativeRes.body) : `creative_onbekend (${creativeRes.kind})`,
        [
          { id: adSetId, label: "advertentieset" },
          { id: metaCampaignId, label: "campagne" },
        ],
        "Meta-creative aanmaken mislukt.",
        metaCampaignId,
      )
    }
    const creativeId = String(creativeRes.body.id)

    // Stap 5: advertentie (PAUSED).
    const adRes = await metaRequest({
      method: "POST",
      path: `/${adAccountId}/ads`,
      params: formParams({
        name: campaign.name,
        adset_id: adSetId,
        creative: { creative_id: creativeId },
        status: "PAUSED",
      }),
      token,
    })
    if (adRes.kind !== "ok") {
      return mislukt(
        adRes.kind === "meta_fout" ? metaCodeText(adRes.body) : `advertentie_onbekend (${adRes.kind})`,
        [
          { id: creativeId, label: "creative" },
          { id: adSetId, label: "advertentieset" },
          { id: metaCampaignId, label: "campagne" },
        ],
        "Meta-advertentie aanmaken mislukt.",
        metaCampaignId,
      )
    }

    // Stap 6: als de noodstop tijdens het aanmaken is ingeschakeld, pauzeren we de nieuwe campagne
    // en vereisen we een bevestiging van Meta voordat we 'gepauzeerd' opslaan.
    if (await isKillswitchActive(admin, user.id)) {
      const pause = await pauseOnMeta({ metaId: metaCampaignId, token })
      if (pause.status !== "bevestigd") {
        await markFailed(`noodstop_tijdens_aanmaken (${pause.reden ?? "onbekend"})`)
        return jsonResponse(
          { error: "De noodstop is tijdens het aanmaken geactiveerd. De campagne staat op Meta en moet worden gecontroleerd.", killswitch_active: true },
          409,
        )
      }
    }

    // Stap 7: afronden. Meta-ID staat al in de database; nu de status.
    const { error: finishError } = await admin
      .from("ads_campaigns")
      .update({ status: "gepauzeerd", meta_error: null, updated_at: new Date().toISOString() })
      .eq("id", campaign.id)
      .eq("user_id", user.id)
    if (finishError) {
      console.error("Campagne op Meta aangemaakt; status kon niet worden bijgewerkt.")
      return jsonResponse({ error: "Campagne is op Meta aangemaakt, maar de status kon niet worden bijgewerkt." }, 500)
    }

    try {
      await admin.from("ads_audit_log").insert({
        user_id: user.id,
        approved_by_user_id: user.id,
        ads_campaign_id: campaign.id,
        action: "campagne_aangemaakt",
        new_value: { status: "PAUSED" },
        result: "success",
      })
    } catch {
      console.error("Auditregel voor aanmaken kon niet worden weggeschreven")
    }

    return jsonResponse({ campaign_id: campaign.id, status: "gepauzeerd" }, 200)
  } catch {
    console.error("create-meta-campaign: onverwachte fout")
    return jsonResponse({ error: "Onverwachte fout." }, 500)
  }
})
