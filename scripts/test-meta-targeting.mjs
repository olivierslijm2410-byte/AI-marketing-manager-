// Unit-tests voor de doelgroep-vertaling naar Meta-targeting. Geen netwerk.
// Draaien: node --test scripts/test-meta-targeting.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseTargeting,
  pickGeoLocation,
  pickInterest,
  resolveTargeting,
  buildAdsetTargeting,
  verifyAdsetTargeting,
  budgetToCents,
  validateBudgets,
  verifySpendCap,
  isNederlandLand,
} from '../supabase/functions/_shared/meta-targeting.mjs'

const geldig = { locatie: 'Utrecht', leeftijd_min: 25, leeftijd_max: 45, interesses: ['koffie'] }

test('geldige doelgroep wordt genormaliseerd', () => {
  const p = parseTargeting({ ...geldig, locatie: '  Utrecht  ' })
  assert.deepEqual(p, { locatie: 'Utrecht', leeftijdMin: 25, leeftijdMax: 45, interesses: ['koffie'] })
})

test('ongeldige doelgroep wordt geweigerd', () => {
  const fout = [
    null,
    [],
    { ...geldig, locatie: '' },
    { ...geldig, leeftijd_min: 17 },
    { ...geldig, leeftijd_max: 66 },
    { ...geldig, leeftijd_min: 40, leeftijd_max: 30 },
    { ...geldig, leeftijd_min: 25.5 },
    { ...geldig, interesses: ['a', 'b', 'c', 'd', 'e', 'f'] },
    { ...geldig, interesses: [''] },
    { ...geldig, interesses: ['x'.repeat(81)] },
  ]
  for (const value of fout) assert.throws(() => parseTargeting(value), /ongeldige_targeting/)
})

test('locatie wordt alleen gekozen bij exacte NL-naam-match', () => {
  const zoek = [
    { key: '1', name: 'Utrecht Zuid', country_code: 'NL' },
    { key: '2', name: 'Utrecht', country_code: 'DE' },
    { key: '3', name: 'utrecht', country_code: 'NL' },
  ]
  assert.deepEqual(pickGeoLocation(zoek, 'Utrecht'), { key: '3', name: 'utrecht' })
  assert.equal(pickGeoLocation([{ key: '2', name: 'Utrecht', country_code: 'DE' }], 'Utrecht'), null)
  assert.equal(pickGeoLocation([], 'Utrecht'), null)
})

test('interesse wordt alleen gekozen bij exacte naam-match', () => {
  assert.deepEqual(pickInterest([{ id: '6003', name: 'Koffie' }], 'koffie'), { id: '6003', name: 'Koffie' })
  assert.equal(pickInterest([{ id: '9', name: 'Koffiezetapparaat' }], 'koffie'), null)
})

test('resolveTargeting gooit bij een onbekende locatie of interesse', async () => {
  const search = async (type) => (type === 'adgeolocation' ? [] : [])
  await assert.rejects(resolveTargeting(parseTargeting(geldig), search), /locatie_onbekend/)
  const search2 = async (type) => (type === 'adgeolocation' ? [{ key: '2409', name: 'Utrecht', country_code: 'NL' }] : [])
  await assert.rejects(resolveTargeting(parseTargeting(geldig), search2), /interesse_onbekend/)
})

test('buildAdsetTargeting zet stad, leeftijd en interesses; geen vast land', () => {
  const resolved = { geo: { key: '2409', name: 'Utrecht' }, interests: [{ id: '6003', name: 'Koffie' }] }
  const t = buildAdsetTargeting(parseTargeting(geldig), resolved)
  assert.deepEqual(t.geo_locations, { cities: [{ key: '2409' }], location_types: ['home', 'recent'] })
  assert.deepEqual(t.targeting_automation, { advantage_audience: 0 })
  assert.equal(t.age_min, 25)
  assert.equal(t.age_max, 45)
  assert.deepEqual(t.flexible_spec, [{ interests: [{ id: '6003', name: 'Koffie' }] }])
  assert.equal(t.geo_locations.countries, undefined)
})

test('buildAdsetTargeting laat flexible_spec weg zonder interesses', () => {
  const t = buildAdsetTargeting(parseTargeting({ ...geldig, interesses: [] }), { geo: { key: '2409' }, interests: [] })
  assert.equal(t.flexible_spec, undefined)
})

test('verifyAdsetTargeting: exact overeenkomend = geen afwijkingen', () => {
  const expected = buildAdsetTargeting(parseTargeting(geldig), { geo: { key: '2409' }, interests: [{ id: '6003', name: 'Koffie' }] })
  assert.deepEqual(verifyAdsetTargeting(structuredClone(expected), expected), [])
})

test('verifyAdsetTargeting: afwijkingen worden per veld gemeld', () => {
  const expected = buildAdsetTargeting(parseTargeting(geldig), { geo: { key: '2409' }, interests: [{ id: '6003', name: 'Koffie' }] })
  assert.deepEqual(verifyAdsetTargeting({ ...structuredClone(expected), age_min: 18 }, expected), ['age_min'])
  assert.deepEqual(verifyAdsetTargeting({ ...structuredClone(expected), geo_locations: { cities: [{ key: '999' }], location_types: ['home', 'recent'] } }, expected), ['locatie'])
  assert.deepEqual(verifyAdsetTargeting({ ...structuredClone(expected), flexible_spec: undefined }, expected), ['interesse_groepering'])
  assert.deepEqual(verifyAdsetTargeting(undefined, expected), ['targeting_ontbreekt'])
})

// ---- Strikte vergelijking: extra landen, locaties en regels worden geweigerd ----
const verwacht = buildAdsetTargeting(parseTargeting(geldig), { geo: { key: '2409' }, interests: [{ id: '6003', name: 'Koffie' }] })
const kopie = () => structuredClone(verwacht)

test('regressie: juiste stad plus land US wordt geweigerd', () => {
  assert.deepEqual(verifyAdsetTargeting({ ...kopie(), geo_locations: { cities: [{ key: '2409' }], countries: ['US'], location_types: ['home', 'recent'] } }, verwacht), ['locatie'])
})

test('extra regio, postcode of uitsluiting wordt geweigerd', () => {
  const extra = (geo) => verifyAdsetTargeting({ ...kopie(), geo_locations: { ...verwacht.geo_locations, ...geo } }, verwacht)
  assert.deepEqual(extra({ regions: [{ key: '3' }] }), ['locatie'])
  assert.deepEqual(extra({ zips: [{ key: 'NL:3511' }] }), ['locatie'])
  assert.deepEqual(extra({ countries: [] }), [], 'lege lijst is geen afwijking')
})

test('extra criteria buiten de geo (custom audiences, uitsluitingen) worden geweigerd', () => {
  assert.deepEqual(verifyAdsetTargeting({ ...kopie(), custom_audiences: [{ id: '1' }] }, verwacht), ['extra_regel:custom_audiences'])
  assert.deepEqual(verifyAdsetTargeting({ ...kopie(), excluded_custom_audiences: [{ id: '2' }] }, verwacht), ['extra_regel:excluded_custom_audiences'])
  assert.deepEqual(verifyAdsetTargeting({ ...kopie(), genders: [1] }, verwacht), ['extra_regel:genders'])
})

test('extra interesse of extra criterium in een interessespecificatie wordt geweigerd', () => {
  const meerInteresse = { ...kopie(), flexible_spec: [{ interests: [{ id: '6003' }, { id: '999' }] }] }
  assert.deepEqual(verifyAdsetTargeting(meerInteresse, verwacht), ['interesses'])
  const andereSpec = { ...kopie(), flexible_spec: [{ interests: [{ id: '6003' }], behaviors: [{ id: '7' }] }] }
  assert.deepEqual(verifyAdsetTargeting(andereSpec, verwacht), ['interesse_groepering'])
})

test('standaard Meta-velden die niet versmallen geven geen afwijking', () => {
  const metStandaard = { ...kopie(), targeting_automation: { advantage_audience: 0 }, publisher_platforms: ['facebook', 'instagram'], device_platforms: ['mobile'] }
  assert.deepEqual(verifyAdsetTargeting(metStandaard, verwacht), [])
})

// ---- Budget: alleen positieve gehele centen ----
test('budgetToCents accepteert positieve bedragen met maximaal 2 decimalen', () => {
  assert.equal(budgetToCents(100), 10000)
  assert.equal(budgetToCents(10.5), 1050)
  assert.equal(budgetToCents(0.01), 1)
  assert.equal(budgetToCents('25.99'), 2599)
})

test('budgetToCents weigert subcent, nul, negatief, null en ontbrekend', () => {
  for (const waarde of [10.005, 0.001, 0, -5, null, undefined, NaN, Infinity, '', 'abc']) {
    assert.throws(() => budgetToCents(waarde), /ongeldig_budget/, `verwacht weigering voor ${String(waarde)}`)
  }
})

// ---- Spend cap die Meta teruggeeft ----
test('verifySpendCap accepteert alleen de exacte positieve cap', () => {
  assert.equal(verifySpendCap(10000, 10000), true)
  assert.equal(verifySpendCap('10000', 10000), true)
  assert.equal(verifySpendCap(9999, 10000), false)
  assert.equal(verifySpendCap('10000.5', 10000), false)
})

test('verifySpendCap weigert ontbrekende, null, nul en negatieve cap', () => {
  assert.equal(verifySpendCap(undefined, 10000), false, 'ontbrekend')
  assert.equal(verifySpendCap(null, 10000), false, 'null')
  assert.equal(verifySpendCap(0, 10000), false, 'nul')
  assert.equal(verifySpendCap('0', 10000), false, 'nul als tekst')
  assert.equal(verifySpendCap(-10000, 10000), false, 'negatief')
  assert.equal(verifySpendCap('', 10000), false, 'leeg')
})

// ---- Targeting-automatisering, stadsradius, location_types, locales en groepering ----
test('targeting_automation: Advantage+ verbreding wordt geweigerd', () => {
  assert.deepEqual(verifyAdsetTargeting({ ...kopie(), targeting_automation: { advantage_audience: 1 } }, verwacht), ['targeting_automation'])
  assert.deepEqual(verifyAdsetTargeting({ ...kopie(), targeting_automation: { advantage_audience: 0, extra: 1 } }, verwacht), ['targeting_automation'])
})

test('stadsradius op de stad wordt geweigerd', () => {
  const met = { ...kopie(), geo_locations: { cities: [{ key: '2409', radius: 50, distance_unit: 'kilometer' }], location_types: ['home', 'recent'] } }
  assert.deepEqual(verifyAdsetTargeting(met, verwacht), ['locatie'])
})

test('location_types die afwijken van home+recent worden geweigerd', () => {
  const alleenHome = { ...kopie(), geo_locations: { cities: [{ key: '2409' }], location_types: ['home'] } }
  assert.deepEqual(verifyAdsetTargeting(alleenHome, verwacht), ['location_types'])
})

test('locales die gezet zijn worden geweigerd', () => {
  assert.deepEqual(verifyAdsetTargeting({ ...kopie(), locales: [24] }, verwacht), ['locales'])
  assert.deepEqual(verifyAdsetTargeting({ ...kopie(), locales: [] }, verwacht), [], 'lege lijst is geen afwijking')
})

test('twee interessegroepen (AND in plaats van OR) worden geweigerd', () => {
  const twee = { ...kopie(), flexible_spec: [{ interests: [{ id: '6003' }] }, { interests: [{ id: '6003' }] }] }
  assert.deepEqual(verifyAdsetTargeting(twee, verwacht), ['interesse_groepering'])
})

test('beschrijvende stadsvelden van Meta (naam, regio) zijn geen afwijking', () => {
  const beschrijvend = { ...kopie(), geo_locations: { cities: [{ key: '2409', name: 'Utrecht', region: 'Utrecht', country: 'NL' }], location_types: ['home', 'recent'] } }
  assert.deepEqual(verifyAdsetTargeting(beschrijvend, verwacht), [])
})

// ---- Dagbudget: positieve centen en niet hoger dan lifetime ----
test('validateBudgets accepteert een dagbudget tot en met het lifetime-budget', () => {
  assert.deepEqual(validateBudgets({ lifetime: 100, daily: 10 }), { lifetimeCents: 10000, dailyCents: 1000 })
  assert.deepEqual(validateBudgets({ lifetime: 100, daily: 100 }), { lifetimeCents: 10000, dailyCents: 10000 })
})

test('validateBudgets weigert dagbudget 0, subcent, negatief en null', () => {
  for (const daily of [0, -1, 5.005, null, undefined]) {
    assert.throws(() => validateBudgets({ lifetime: 100, daily }), /ongeldig_budget/, `dagbudget ${String(daily)}`)
  }
})

test('validateBudgets weigert een dagbudget hoger dan het lifetime-budget', () => {
  assert.throws(() => validateBudgets({ lifetime: 100, daily: 100.01 }), /dagbudget_hoger_dan_lifetime/)
  assert.throws(() => validateBudgets({ lifetime: 100, daily: 150 }), /dagbudget_hoger_dan_lifetime/)
})

// ---- Fail-closed: targeting_automation en location_types moeten expliciet bevestigd zijn ----
const metLocatie = (lt) => ({ ...kopie(), geo_locations: { cities: [{ key: '2409' }], ...(lt === undefined ? {} : { location_types: lt }) } })
const metAuto = (auto) => {
  const k = kopie()
  if (auto === 'ABSENT') delete k.targeting_automation
  else k.targeting_automation = auto
  return k
}

test('targeting_automation: ontbrekend, null, {} en zonder advantage_audience zijn onbevestigd', () => {
  for (const auto of ['ABSENT', null, {}, { other: 1 }]) {
    assert.deepEqual(verifyAdsetTargeting(metAuto(auto), verwacht), ['targeting_automation'], JSON.stringify(auto))
  }
})

test('targeting_automation: advantage_audience 0 is bevestigd, 1 is afwijkend', () => {
  assert.deepEqual(verifyAdsetTargeting(metAuto({ advantage_audience: 0 }), verwacht), [])
  assert.deepEqual(verifyAdsetTargeting(metAuto({ advantage_audience: 1 }), verwacht), ['targeting_automation'])
})

test('location_types: ontbrekend, null, leeg en afwijkend zijn onbevestigd', () => {
  for (const lt of [undefined, null, [], ['home'], ['recent'], ['home', 'recent', 'travel_in']]) {
    assert.deepEqual(verifyAdsetTargeting(metLocatie(lt), verwacht), ['location_types'], JSON.stringify(lt))
  }
})

test('location_types: correct, ook in omgekeerde volgorde, is bevestigd', () => {
  assert.deepEqual(verifyAdsetTargeting(metLocatie(['home', 'recent']), verwacht), [])
  assert.deepEqual(verifyAdsetTargeting(metLocatie(['recent', 'home']), verwacht), [])
})

test('normale Meta-plaatsingsvelden blijven toegestaan', () => {
  const plaatsingen = {
    ...kopie(),
    publisher_platforms: ['facebook', 'instagram'],
    facebook_positions: ['feed', 'story'],
    instagram_positions: ['stream'],
    messenger_positions: [],
    audience_network_positions: [],
    device_platforms: ['mobile', 'desktop'],
  }
  assert.deepEqual(verifyAdsetTargeting(plaatsingen, verwacht), [])
})

test('niet-neutrale velden buiten de lijst blijven een afwijking', () => {
  assert.deepEqual(verifyAdsetTargeting({ ...kopie(), custom_audiences: [{ id: '1' }] }, verwacht), ['extra_regel:custom_audiences'])
})

// ---- Nederland als land: countries NL, geen stadszoekactie, strikte verificatie ----
const NL_RESOLVED = { geo: { kind: 'land', countries: ['NL'], name: 'Nederland' }, interests: [{ id: '6003', name: 'Koffie' }] }
const verwachtNL = buildAdsetTargeting(parseTargeting({ ...geldig, locatie: 'Nederland' }), NL_RESOLVED)
const kopieNL = () => structuredClone(verwachtNL)

test('isNederlandLand herkent exact Nederland, niet een mengvorm', () => {
  assert.equal(isNederlandLand('Nederland'), true)
  assert.equal(isNederlandLand('  nederland  '), true)
  assert.equal(isNederlandLand('Nederland, Utrecht'), false)
  assert.equal(isNederlandLand('Utrecht'), false)
  assert.equal(isNederlandLand('Nederland Zuid'), false)
})

test('Nederland wordt als land opgelost zonder stadszoekactie bij Meta', async () => {
  const aanroepen = []
  const search = async (type, q) => { aanroepen.push([type, q]); return type === 'adinterest' ? [{ id: '6003', name: 'Koffie' }] : [] }
  const r = await resolveTargeting(parseTargeting({ ...geldig, locatie: 'Nederland' }), search)
  assert.deepEqual(r.geo, { kind: 'land', countries: ['NL'], name: 'Nederland' })
  assert.deepEqual(aanroepen.map(([t]) => t), ['adinterest'], 'alleen interesses worden opgezocht')
})

test('Nederland maakt geo_locations countries NL, zonder steden of locatietypes', () => {
  assert.deepEqual(verwachtNL.geo_locations, { countries: ['NL'] })
})

test('regressie: exact Nederland wordt geaccepteerd', () => {
  assert.deepEqual(verifyAdsetTargeting(kopieNL(), verwachtNL), [])
})

test('regressie: Nederland met extra land wordt geweigerd', () => {
  assert.deepEqual(verifyAdsetTargeting({ ...kopieNL(), geo_locations: { countries: ['NL', 'BE'] } }, verwachtNL), ['locatie'])
  assert.deepEqual(verifyAdsetTargeting({ ...kopieNL(), geo_locations: { countries: ['BE'] } }, verwachtNL), ['locatie'])
  assert.deepEqual(verifyAdsetTargeting({ ...kopieNL(), geo_locations: { countries: ['nl'] } }, verwachtNL), ['locatie'], 'kleine letters zijn geen bevestiging')
  assert.deepEqual(verifyAdsetTargeting({ ...kopieNL(), geo_locations: {} }, verwachtNL), ['locatie'], 'ontbrekende countries')
  assert.deepEqual(verifyAdsetTargeting({ ...kopieNL(), geo_locations: { countries: 'NL' } }, verwachtNL), ['locatie'], 'tekst i.p.v. lijst')
})

test('regressie: Nederland met een stad erbij wordt geweigerd', () => {
  assert.deepEqual(verifyAdsetTargeting({ ...kopieNL(), geo_locations: { countries: ['NL'], cities: [{ key: '2409' }] } }, verwachtNL), ['locatie'])
})

test('regressie: Nederland met regio of postcode wordt geweigerd', () => {
  const met = (extra) => verifyAdsetTargeting({ ...kopieNL(), geo_locations: { countries: ['NL'], ...extra } }, verwachtNL)
  assert.deepEqual(met({ regions: [{ key: '3' }] }), ['locatie'])
  assert.deepEqual(met({ zips: [{ key: 'NL:3511' }] }), ['locatie'])
})

test('Nederland met Meta-standaard location_types [home, recent] wordt geaccepteerd', () => {
  const met = (extra) => verifyAdsetTargeting({ ...kopieNL(), geo_locations: { countries: ['NL'], ...extra } }, verwachtNL)
  assert.deepEqual(met({ location_types: ['home', 'recent'] }), [])
  assert.deepEqual(met({ location_types: ['recent', 'home'] }), [])
})

test('Nederland met afwijkende location_types wordt geweigerd', () => {
  const met = (extra) => verifyAdsetTargeting({ ...kopieNL(), geo_locations: { countries: ['NL'], ...extra } }, verwachtNL)
  assert.deepEqual(met({ location_types: ['home'] }), ['location_types'])
  assert.deepEqual(met({ location_types: [] }), ['location_types'])
  assert.deepEqual(met({ location_types: ['home', 'recent', 'travel_in'] }), ['location_types'])
})

test('Nederland met location_types plus stad of regio wordt geweigerd', () => {
  const met = (extra) => verifyAdsetTargeting({ ...kopieNL(), geo_locations: { countries: ['NL'], location_types: ['home', 'recent'], ...extra } }, verwachtNL)
  assert.deepEqual(met({ cities: [{ key: '2409' }] }), ['locatie'])
  assert.deepEqual(met({ regions: [{ key: '3' }] }), ['locatie'])
})

test('regressie: stad-targeting terwijl Nederland gevraagd is, wordt geweigerd', () => {
  const alleenStad = { ...kopieNL(), geo_locations: { cities: [{ key: '2409' }], location_types: ['home', 'recent'] } }
  assert.deepEqual(verifyAdsetTargeting(alleenStad, verwachtNL), ['locatie'])
})

test('regressie: Nederland-targeting terwijl een stad gevraagd is, wordt geweigerd', () => {
  assert.deepEqual(verifyAdsetTargeting({ ...kopie(), geo_locations: { countries: ['NL'] } }, verwacht), ['locatie', 'location_types'])
})

test('regressie: "Nederland, Utrecht" (gemengd) wordt niet als land of stad opgelost', async () => {
  const search = async (type) => (type === 'adgeolocation' ? [{ key: '2409', name: 'Utrecht', country_code: 'NL' }] : [])
  await assert.rejects(resolveTargeting(parseTargeting({ ...geldig, locatie: 'Nederland, Utrecht' }), search), /locatie_onbekend/)
})
