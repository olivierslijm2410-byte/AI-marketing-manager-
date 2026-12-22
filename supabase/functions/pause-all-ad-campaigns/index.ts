import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2"
import { buildAuditRows, finalizeOutcome, planKillswitchOutcome } from "../_shared/killswitch.mjs"
import {
  findMetaCampaignsByMarker,
  pauseOnMeta,
  runWithConcurrency,
} from "../_shared/meta-ads.mjs"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

// Lokale statussen die als "actief of onderweg naar actief" gelden.
const PAUSABLE_STATUSES = ["wacht_op_goedkeuring", "goedgekeurd", "actief"]
const PAGE_SIZE = 200
const CONCURRENCY = 5
// Ruim onder de wall-clock-limiet van een Edge Function. Na deze tijd start er geen nieuw Meta-werk meer;
// de UI kan opnieuw proberen (de aanroep is idempotent).
const TIME_BUDGET_MS = 100_000
const RETRYABLE = new Set(["time_out", "netwerkfout", "verificatie_time_out", "verificatie_netwerkfout"])

interface CampaignRow {
  id: string
  status: string
  meta_campaign_id: string | null
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

// Haalt alle rijen op in pagina's, zodat grote accounts niet stilletjes afgekapt worden.
async function fetchAllCampaigns(
  admin: SupabaseClient,
  userId: string,
  apply: (q: any) => any,
): Promise<{ rows: CampaignRow[]; ok: boolean }> {
  const rows: CampaignRow[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const query = apply(
      admin.from("ads_campaigns").select("id, status, meta_campaign_id").eq("user_id", userId).order("id").range(from, from + PAGE_SIZE - 1),
    )
    const { data, error } = await query
    if (error) return { rows, ok: false }
    rows.push(...((data ?? []) as CampaignRow[]))
    if (!data || data.length < PAGE_SIZE) return { rows, ok: true }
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
    const metaToken = Deno.env.get("META_ADS_SYSTEM_USER_TOKEN") ?? ""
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

    // Stap 1: vlag ZETTEN via RPC (rijslot). Lukt dit niet, dan is er niets gepauzeerd.
    const { error: flagError } = await admin.rpc("ads_set_killswitch", { p_user_id: user.id, p_active: true })
    if (flagError) {
      return jsonResponse({ error: "Kon de noodstop niet activeren. Er is niets gepauzeerd; probeer opnieuw." }, 500)
    }

    // Stap 2: alle lokale campagnes die er toe doen (paginering).
    const withMeta = await fetchAllCampaigns(admin, user.id, (q) => q.not("meta_campaign_id", "is", null))
    const pausable = await fetchAllCampaigns(admin, user.id, (q) => q.in("status", PAUSABLE_STATUSES))
    if (!withMeta.ok || !pausable.ok) {
      return jsonResponse(
        { error: "Kon campagnes niet ophalen. De noodstop is actief; er is nog niets op Meta gepauzeerd. Probeer opnieuw.", killswitch_active: true },
        500,
      )
    }

    const byId = new Map<string, CampaignRow>()
    for (const row of [...withMeta.rows, ...pausable.rows]) byId.set(row.id, row)
    const knownMetaIds = new Set([...byId.values()].map((r) => r.meta_campaign_id).filter((v): v is string => !!v))

    // Stap 3: Meta-campagnes van deze gebruiker die lokaal niet bekend zijn (herstel na mislukte opslag).
    const scan = await findMetaCampaignsByMarker({ adAccountId, userId: user.id, token: metaToken })
    const orphanMetaIds = scan.ids.filter((id) => !knownMetaIds.has(id))

    // Stap 4: alle Meta-doelen (lokaal + orphan), met één retry bij een twijfelachtige time-out.
    const deadline = Date.now() + TIME_BUDGET_MS
    type Target = { campaignId: string | null; metaId: string }
    const metaTargets: Target[] = [
      ...[...byId.values()].filter((r) => r.meta_campaign_id).map((r) => ({ campaignId: r.id, metaId: r.meta_campaign_id as string })),
      ...orphanMetaIds.map((id) => ({ campaignId: null, metaId: id })),
    ]

    const metaResults = await runWithConcurrency(
      metaTargets,
      CONCURRENCY,
      async (target: Target) => {
        let meta = await pauseOnMeta({ metaId: target.metaId, token: metaToken })
        if (meta.status === "onbekend" && RETRYABLE.has(meta.reden ?? "") && Date.now() < deadline) {
          meta = await pauseOnMeta({ metaId: target.metaId, token: metaToken })
        }
        return { ...target, meta }
      },
      { deadlineMs: deadline },
    )

    const entries = metaResults.map((r: any, i: number) =>
      r?.overgeslagen
        ? { campaignId: metaTargets[i].campaignId, metaId: metaTargets[i].metaId, meta: { status: "onbekend", reden: "tijdslimiet_bereikt" } }
        : { campaignId: r.campaignId, metaId: r.metaId, meta: r.meta },
    )
    // Lokale campagnes zonder Meta-object: niets extern te pauzeren.
    for (const row of byId.values()) {
      if (!row.meta_campaign_id) entries.push({ campaignId: row.id, metaId: null, meta: null })
    }

    const outcome = planKillswitchOutcome(entries)

    // Stap 5: lokaal bijwerken, ALLEEN voor bevestigde campagnes die een pauzeerbare status hebben.
    const toUpdate = outcome.lokaalPauzeren.filter((id) => PAUSABLE_STATUSES.includes(byId.get(id)?.status ?? ""))
    const updatedIds = new Set<string>()
    let dbOk = true
    for (const ids of chunk(toUpdate, PAGE_SIZE)) {
      const { data, error } = await admin
        .from("ads_campaigns")
        .update({ status: "gepauzeerd", updated_at: new Date().toISOString() })
        .eq("user_id", user.id)
        .in("id", ids)
        .in("status", PAUSABLE_STATUSES)
        .select("id")
      if (error) {
        dbOk = false
        console.error("Kon campagnestatus niet bijwerken na Meta-pauzering")
        break
      }
      for (const row of data ?? []) updatedIds.add(row.id)
    }

    // Stap 6: eindresultaat. Een bevestigde Meta-pauzering telt alleen als gepauzeerd als de database ook is bijgewerkt.
    const updatedList = [...updatedIds]
    const result = finalizeOutcome({
      entries,
      toUpdate,
      updatedIds: updatedList,
      dbOk,
      scanVolledig: scan.volledig,
      scanReden: scan.reden,
    })

    // Stap 7: auditlog. Best-effort en NA de database-stap, zodat alleen echte uitkomsten worden gelogd.
    try {
      const rows = buildAuditRows({
        userId: user.id,
        entries,
        toUpdate,
        updatedIds: updatedList,
        dbOk,
        volledig: result.volledig,
        doelen: metaTargets.length,
      })
      const { error: auditError } = await admin.from("ads_audit_log").insert(rows)
      if (auditError) console.error("Killswitch-auditregels konden niet worden weggeschreven")
    } catch {
      console.error("Onverwachte fout bij killswitch-audit")
    }

    // Respons: alleen wat lokaal daadwerkelijk gepauzeerd is, komt in campaign_ids.
    const volledig = result.volledig
    const body = {
      killswitch_active: true,
      campaign_ids: result.paused,
      paused_count: result.paused.length,
      volledig,
      niet_bevestigd: result.missing,
      ...(volledig ? {} : { error: "Niet alle campagnes zijn bevestigd gepauzeerd. De noodstop blijft actief; probeer opnieuw." }),
    }
    return jsonResponse(body, volledig ? 200 : 502)
  } catch {
    // Geen details naar de client en geen onderdelen van de fout in de log.
    console.error("pause-all-ad-campaigns: onverwachte fout")
    return jsonResponse({ error: "Onverwachte fout. De noodstop is mogelijk deels uitgevoerd; controleer je campagnes.", killswitch_active: true }, 500)
  }
})
