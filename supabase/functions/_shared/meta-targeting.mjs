// Doelgroep-vertaling van het campagnevoorstel naar Meta-targeting.
// Vrije tekst (locatie, interesses) wordt eerst opgezocht bij Meta. Lukt dat niet exact, dan
// wordt de campagne NIET aangemaakt (fail-closed): we sturen nooit een andere of lege doelgroep.

const MAX_INTERESTS = 5
// Locatietypes die we expliciet zetten: woonlocatie en recente locatie, binnen de gekozen stad.
const LOCATION_TYPES = ["home", "recent"]
// Targeting-automatisering die we expliciet uitzetten (geen Advantage+ verbreding van de doelgroep).
const TARGETING_AUTOMATION = { advantage_audience: 0 }
// Plaatsings- en apparaatvelden die Meta standaard teruggeeft zonder de doelgroep te versmallen.
const NEUTRALE_SLEUTELS = new Set([
  "publisher_platforms",
  "facebook_positions",
  "instagram_positions",
  "messenger_positions",
  "audience_network_positions",
  "device_platforms",
])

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

// Land-targeting: de exacte invoer "Nederland" target heel Nederland (alle vestigingen), via countries: ["NL"].
const LAND_NAAM = "nederland"
const LAND_CODE = "NL"

/** True als de locatie-invoer exact het land Nederland is (hoofdletterongevoelig, zonder extra delen). */
export function isNederlandLand(locatie) {
  return String(locatie).trim().toLowerCase() === LAND_NAAM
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
  // "Nederland" is een land, geen stad: geen zoekactie bij Meta nodig, de code NL is vast.
  const geo = isNederlandLand(parsed.locatie)
    ? { kind: "land", countries: [LAND_CODE], name: "Nederland" }
    : await resolveStad(parsed.locatie, search)

  const interests = []
  for (const naam of parsed.interesses) {
    const interestResults = await search("adinterest", naam)
    const interest = pickInterest(interestResults, naam)
    if (!interest) throw new Error("interesse_onbekend")
    interests.push(interest)
  }
  return { geo, interests }
}

async function resolveStad(locatie, search) {
  const geoResults = await search("adgeolocation", locatie)
  const geo = pickGeoLocation(geoResults, locatie)
  if (!geo) throw new Error("locatie_onbekend")
  return { kind: "stad", ...geo }
}

/**
 * Bouwt het Meta-targetingobject. Alle interesses zitten in ÉÉN groep (binnen een groep geldt OR);
 * er is precies één groep of geen. Locatie is een stad met woon- en recente locatie, zonder radius.
 */
export function buildAdsetTargeting(parsed, resolved) {
  const geo_locations = resolved.geo.kind === "land"
    ? { countries: [...resolved.geo.countries] }
    : { cities: [{ key: resolved.geo.key }], location_types: [...LOCATION_TYPES] }
  const targeting = {
    geo_locations,
    age_min: parsed.leeftijdMin,
    age_max: parsed.leeftijdMax,
    targeting_automation: { ...TARGETING_AUTOMATION },
  }
  if (resolved.interests.length > 0) {
    targeting.flexible_spec = [{ interests: resolved.interests.map((i) => ({ id: i.id, name: i.name })) }]
  }
  return targeting
}

function isLeeg(waarde) {
  if (waarde === undefined || waarde === null) return true
  if (Array.isArray(waarde)) return waarde.length === 0
  if (typeof waarde === "object") return Object.keys(waarde).length === 0
  return false
}

function setGelijk(a, b) {
  return [...a].map(String).sort().join(",") === [...b].map(String).sort().join(",")
}

/**
 * Vergelijkt de teruggelezen Meta-targeting strikt met wat we hebben aangevraagd.
 * Retourneert de afwijkingen; leeg = correct. Elke afwijking is een reden om de advertentieset terug te draaien.
 */
export function verifyAdsetTargeting(actual, expected) {
  const afwijkingen = []
  if (!actual || typeof actual !== "object") return ["targeting_ontbreekt"]

  if (actual.age_min !== expected.age_min) afwijkingen.push("age_min")
  if (actual.age_max !== expected.age_max) afwijkingen.push("age_max")

  const geo = actual.geo_locations ?? {}
  if (Array.isArray(expected.geo_locations.countries)) {
    // Land (Nederland): precies countries [NL], geen stad, regio of postcode erbij.
    // Meta stuurt bij land-targeting zelf location_types [home, recent] terug. Dat is de standaard, geen extra locatie:
    // alleen die exacte waarde wordt toegestaan. Alle andere sleutels (stad, regio, postcode) blijven geweigerd.
    const landenSleutelsAfwijkend = Object.keys(geo).some((k) => k !== "countries" && k !== "location_types" && !isLeeg(geo[k]))
    const landen = Array.isArray(geo.countries) ? geo.countries : null
    if (landenSleutelsAfwijkend || !landen || !setGelijk(landen, expected.geo_locations.countries)) afwijkingen.push("locatie")
    if (geo.location_types !== undefined && (!Array.isArray(geo.location_types) || !setGelijk(geo.location_types, ["home", "recent"]))) {
      afwijkingen.push("location_types")
    }
  } else {
    // Stad: alleen de gevraagde steden, zonder stadsradius, en met precies de gevraagde locatietypes.
    const geoSleutelsAfwijkend = Object.keys(geo).some((k) => k !== "cities" && k !== "location_types" && !isLeeg(geo[k]))
    const steden = geo.cities ?? []
    const stadSleutelsAfwijkend = steden.some((c) => c?.radius !== undefined || c?.distance_unit !== undefined)
    const gotCities = steden.map((c) => c?.key)
    const wantCities = expected.geo_locations.cities.map((c) => c.key)
    if (geoSleutelsAfwijkend || stadSleutelsAfwijkend || !setGelijk(gotCities, wantCities)) afwijkingen.push("locatie")
    // location_types is verplicht: ontbrekend, null, leeg of afwijkend = onbevestigd (volgorde maakt niet uit).
    if (!Array.isArray(geo.location_types) || !setGelijk(geo.location_types, expected.geo_locations.location_types)) {
      afwijkingen.push("location_types")
    }
  }

  // Interesses: precies één groep (of geen als er geen interesses zijn), met precies de gevraagde interesses.
  const specs = actual.flexible_spec ?? []
  const verwachteGroepen = expected.flexible_spec ?? []
  if (specs.length !== verwachteGroepen.length) {
    afwijkingen.push("interesse_groepering")
  } else if (specs.length === 1) {
    const groep = specs[0] ?? {}
    if (Object.keys(groep).some((k) => k !== "interests" && !isLeeg(groep[k]))) afwijkingen.push("interesse_groepering")
    const gotInterests = (groep.interests ?? []).map((i) => i?.id)
    const wantInterests = verwachteGroepen[0].interests.map((i) => i.id)
    if (!setGelijk(gotInterests, wantInterests)) afwijkingen.push("interesses")
  }

  // Targeting-automatisering: Advantage+ mag de doelgroep niet verbreden.
  // Verplicht en expliciet: ontbrekend, null, {} of zonder advantage_audience = onbevestigd; alleen 0 is toegestaan.
  const auto = actual.targeting_automation
  if (!auto || typeof auto !== "object" || Array.isArray(auto)) {
    afwijkingen.push("targeting_automation")
  } else {
    const andere = Object.keys(auto).some((k) => k !== "advantage_audience" && !isLeeg(auto[k]))
    if (andere || auto.advantage_audience !== 0) afwijkingen.push("targeting_automation")
  }

  // Talen: we beperken niet op taal; een gezette taalselectie is een ongewenste afwijking.
  if (!isLeeg(actual.locales)) afwijkingen.push("locales")

  // Overige, niet-neutrale targetingregels (custom audiences, uitsluitingen, gedrag) mogen niet aanwezig zijn.
  const afgehandeld = new Set(["age_min", "age_max", "geo_locations", "flexible_spec", "targeting_automation", "locales"])
  for (const sleutel of Object.keys(actual)) {
    if (afgehandeld.has(sleutel) || NEUTRALE_SLEUTELS.has(sleutel)) continue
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
 * Valideert lifetime- en dagbudget vóór er iets op Meta gebeurt. Het dagbudget mag niet hoger zijn dan het lifetime-budget.
 * Gooit "ongeldig_budget" of "dagbudget_hoger_dan_lifetime".
 */
export function validateBudgets({ lifetime, daily }) {
  const lifetimeCents = budgetToCents(lifetime)
  const dailyCents = budgetToCents(daily)
  if (dailyCents > lifetimeCents) throw new Error("dagbudget_hoger_dan_lifetime")
  return { lifetimeCents, dailyCents }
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
