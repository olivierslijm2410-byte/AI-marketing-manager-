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
 * Vergelijkt de teruggelezen Meta-targeting met wat we hebben aangevraagd.
 * Retourneert een lijst van afwijkingen; leeg = correct.
 */
export function verifyAdsetTargeting(actual, expected) {
  const afwijkingen = []
  if (!actual || typeof actual !== "object") return ["targeting_ontbreekt"]
  if (actual.age_min !== expected.age_min) afwijkingen.push("age_min")
  if (actual.age_max !== expected.age_max) afwijkingen.push("age_max")
  const gotCities = (actual.geo_locations?.cities ?? []).map((c) => String(c.key)).sort().join(",")
  const wantCities = expected.geo_locations.cities.map((c) => String(c.key)).sort().join(",")
  if (gotCities !== wantCities) afwijkingen.push("locatie")
  const gotInterests = (actual.flexible_spec ?? []).flatMap((s) => (s.interests ?? []).map((i) => String(i.id))).sort().join(",")
  const wantInterests = (expected.flexible_spec ?? []).flatMap((s) => s.interests.map((i) => String(i.id))).sort().join(",")
  if (gotInterests !== wantInterests) afwijkingen.push("interesses")
  return afwijkingen
}
