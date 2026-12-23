// Doelgroep-vertaling van het campagnevoorstel naar Meta-targeting.
// Vrije tekst (locatie, interesses) wordt eerst opgezocht bij Meta. Lukt dat niet exact, dan
// wordt de campagne NIET aangemaakt (fail-closed): we sturen nooit een andere of lege doelgroep.

const MAX_INTERESTS = 5

/** @param {unknown} targeting  @returns {{locatie: string, leeftijdMin: number, leeftijdMax: number, interesses: string[]}} */
export function parseTargeting(targeting) {
  if (!targeting || typeof targeting !== "object" || Array.isArray(targeting)) throw new Error("ongeldige_targeting")
  const { locatie, leeftijd_min, leeftijd_max, interesses } = targeting
  if (typeof locatie !== "string" || locatie.trim().length < 1 || locatie.trim().length > 120) throw new Error("ongeldige_targeting")
  if (!Number.isInteger(leeftijd_min) || !Number.isInteger(leeftijd_max)) throw new Error("ongeldige_targeting")
  if (leeftijd_min < 18 || leeftijd_max > 65 || leeftijd_min > leeftijd_max) throw new Error("ongeldige_targeting")
  if (!Array.isArray(interesses) || interesses.length > MAX_INTERESTS) throw new Error("ongeldige_targeting")
  if (interesses.some((i) => typeof i !== "string" || i.trim().length < 1 || i.trim().length > 80)) throw new Error("ongeldige_targeting")
  return {
    locatie: locatie.trim(),
    leeftijdMin: leeftijd_min,
    leeftijdMax: leeftijd_max,
    interesses: interesses.map((i) => i.trim()),
  }
}

/** Kiest uit Meta-zoekresultaten een exacte naam-match in Nederland. Geen match: null. */
export function pickGeoLocation(results, query) {
  const q = String(query).trim().toLowerCase()
  const hit = (Array.isArray(results) ? results : []).find(
    (r) => typeof r?.name === "string" && r.name.toLowerCase() === q && r.country_code === "NL" && r.key,
  )
  return hit ? { key: String(hit.key), name: hit.name } : null
}

/** Kiest een exacte interesse-match (hoofdletterongevoelig). Geen match: null. */
export function pickInterest(results, query) {
  const q = String(query).trim().toLowerCase()
  const hit = (Array.isArray(results) ? results : []).find(
    (r) => typeof r?.name === "string" && r.name.toLowerCase() === q && r.id,
  )
  return hit ? { id: String(hit.id), name: hit.name } : null
}

/**
 * Zoekt de locatie en interesses op bij Meta. `search(type, q)` levert de data-array van Meta.
 * Gooit "locatie_onbekend" of "interesse_onbekend" bij geen exacte match.
 */
export async function resolveTargeting(parsed, search) {
  const geoResults = await search("adgeolocation", parsed.locatie)
  const geo = pickGeoLocation(geoResults, parsed.locatie)
  if (!geo) throw new Error("locatie_onbekend")

  const interests = []
  for (const naam of parsed.interesses) {
    const interestResults = await search("adinterest", naam)
    const interest = pickInterest(interestResults, naam)
    if (!interest) throw new Error("interesse_onbekend")
    interests.push(interest)
  }
  return { geo, interests }
}

/** Bouwt het Meta-targetingobject voor de advertentieset. */
export function buildAdsetTargeting(parsed, resolved) {
  const targeting = {
    geo_locations: { cities: [{ key: resolved.geo.key }] },
    age_min: parsed.leeftijdMin,
    age_max: parsed.leeftijdMax,
  }
  if (resolved.interests.length > 0) {
    targeting.flexible_spec = [{ interests: resolved.interests.map((i) => ({ id: i.id, name: i.name })) }]
  }
  return targeting
}

/**
 * Sleutels die Meta standaard teruggeeft zonder de doelgroep te versmallen (plaatsingen, automatisering).
 * Elke andere niet-lege targetingregel die we niet zelf hebben gezet, wordt als afwijking gemeld.
 */
const NEUTRALE_SLEUTELS = new Set([
  "targeting_automation",
  "publisher_platforms",
  "facebook_positions",
  "instagram_positions",
  "messenger_positions",
  "audience_network_positions",
  "device_platforms",
  "locales",
])

function isLeeg(waarde) {
  if (waarde === undefined || waarde === null) return true
  if (Array.isArray(waarde)) return waarde.length === 0
  if (typeof waarde === "object") return Object.keys(waarde).length === 0
  return false
}

/**
 * Vergelijkt de teruggelezen Meta-targeting strikt met wat we hebben aangevraagd.
 * Elke extra locatie (ook een extra land), extra regel of extra interesse is een afwijking.
 * Retourneert een lijst van afwijkingen; leeg = correct.
 */
export function verifyAdsetTargeting(actual, expected) {
  const afwijkingen = []
  if (!actual || typeof actual !== "object") return ["targeting_ontbreekt"]

  if (actual.age_min !== expected.age_min) afwijkingen.push("age_min")
  if (actual.age_max !== expected.age_max) afwijkingen.push("age_max")

  // Locatie: alleen de gevraagde steden. Landen, regio's, postcodes, uitsluitingen e.d. zijn afwijkingen.
  const geo = actual.geo_locations ?? {}
  const geoSleutelsAfwijkend = Object.keys(geo).some((k) => k !== "cities" && k !== "location_types" && !isLeeg(geo[k]))
  const gotCities = (geo.cities ?? []).map((c) => String(c?.key)).sort().join(",")
  const wantCities = expected.geo_locations.cities.map((c) => String(c.key)).sort().join(",")
  if (geoSleutelsAfwijkend || gotCities !== wantCities) afwijkingen.push("locatie")

  // Interesses: exact de gevraagde lijst, geen extra specificaties of andere criteria per specificatie.
  const specs = actual.flexible_spec ?? []
  const specSleutelsAfwijkend = specs.some((s) => Object.keys(s ?? {}).some((k) => k !== "interests" && !isLeeg(s[k])))
  const gotInterests = specs.flatMap((s) => (s?.interests ?? []).map((i) => String(i?.id))).sort().join(",")
  const wantInterests = (expected.flexible_spec ?? []).flatMap((s) => s.interests.map((i) => String(i.id))).sort().join(",")
  if (specSleutelsAfwijkend || gotInterests !== wantInterests) afwijkingen.push("interesses")

  // Overige, niet-neutrale targetingregels (bv. custom audiences, uitsluitingen, gedrag) mogen niet aanwezig zijn.
  for (const sleutel of Object.keys(actual)) {
    if (["age_min", "age_max", "geo_locations", "flexible_spec"].includes(sleutel)) continue
    if (NEUTRALE_SLEUTELS.has(sleutel)) continue
    if (!isLeeg(actual[sleutel])) afwijkingen.push(`extra_regel:${sleutel}`)
  }
  return afwijkingen
}

/**
 * Lifetime-budget (euro's, numeriek) naar gehele centen. Alleen positieve bedragen die exact in
 * centen passen. Subcentbedragen (bv. 10.005) worden geweigerd i.p.v. stilletjes afgerond.
 */
export function budgetToCents(value) {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) throw new Error("ongeldig_budget")
  const cents = Math.round(n * 100)
  if (Math.abs(cents - n * 100) > 1e-6 || !Number.isSafeInteger(cents) || cents <= 0) throw new Error("ongeldig_budget")
  return cents
}

/**
 * Controleert de spend_cap die Meta teruggeeft. Alleen een positief geheel bedrag (getal of cijfertekst)
 * dat exact gelijk is aan de verwachte cap telt. Ontbrekend, null, nul of anders = niet bevestigd.
 */
export function verifySpendCap(spendCap, expectedCents) {
  if (spendCap === undefined || spendCap === null) return false
  if (typeof spendCap === "string" && !/^[0-9]+$/.test(spendCap)) return false
  const n = typeof spendCap === "string" ? Number(spendCap) : spendCap
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) return false
  return n === expectedCents
}
