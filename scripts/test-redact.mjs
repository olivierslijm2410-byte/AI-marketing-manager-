// Test voor de redactie-helper. Draaien: node scripts/test-redact.mjs
// Controleert dat geen enkele testwaarde in de uitvoer terugkomt.
import { redact } from "../supabase/functions/_shared/redact.mjs"

const SECRET = "SECRETVALUE123"
const SECRET_TOKEN = SECRET

const cases = [
  ["access_token=X", `access_token=${SECRET}`],
  ['"access_token":"X"', `{"access_token":"${SECRET}"}`],
  ['"access_token":["X"]', `{"access_token":["${SECRET}"]}`],
  ['"access_token":{"value":"X"}', `{"access_token":{"value":"${SECRET}"}}`],
  ["access_token%3DX", `access_token%3D${SECRET}`],
  ["access_token%253DX", `access_token%253D${SECRET}`],
  ["dubbel gecodeerd (%25253D)", `access_token%25253D${SECRET}`],
  ["unicode-escape \\u003d", `access_token\\u003d${SECRET}`],
  ["hoofdletters ACCESS_TOKEN=X", `ACCESS_TOKEN=${SECRET}`],
  ["URL met query-token", `https://graph.instagram.com/x?access_token=${SECRET}&foo=1`],
  ["token-waarde zonder label", `Het token is ${SECRET} en verder tekst`],
]

// Ronde 4: token als argument, gecodeerde en ongeldige reeksen.
// Elk van deze moet [redacted] geven.
const FAKE = "FAKE_SECRET"
const round4 = [
  ["a) %-gecodeerde token-waarde (FAKE_SECRET) met token als argument", "%46%41%4B%45%5F%53%45%43%52%45%54", FAKE],
  ["b) ongeldige %ZZ + %61ccess_token=FAKE_SECRET", "%ZZ %61ccess_token=FAKE_SECRET", FAKE],
  ["c) \\u0061ccess_token=FAKE_SECRET", "\\u0061ccess_token=FAKE_SECRET", FAKE],
]

// Dit moet WEL onveranderd blijven (geen token, dus geen redactie).
const passThrough = [
  ["gewone foutcode", "code 190 type OAuthException"],
]

let failed = 0

for (const [label, input] of cases) {
  const out = redact(input, SECRET_TOKEN)
  const ok = out === "[redacted]" && !out.includes(SECRET)
  if (!ok) failed += 1
  console.log(`${ok ? "OK  " : "FAIL"} ${label}\n     uit: ${out}`)
}

for (const [label, input, token] of round4) {
  const out = redact(input, token)
  const ok = out === "[redacted]" && !out.includes(FAKE)
  if (!ok) failed += 1
  console.log(`${ok ? "OK  " : "FAIL"} ${label}\n     in:  ${input}\n     uit: ${out}`)
}

// Ronde 5: fail-closed. Een ongeldige %-reeks (%FF, %ZZ) redigeert de HELE tekst.
const round5 = [
  ["a) geldige %-reeks gevolgd door ongeldig %FF, met token FAKE_SECRET", "%46%41%4B%45%5F%53%45%43%52%45%54%FF", FAKE],
  ["b) before %ZZ after %61ccess_token=FAKE_SECRET", "before %ZZ after %61ccess_token=FAKE_SECRET", FAKE],
  ["c) %ZZ gevolgd door geldige %-reeks van FAKE_SECRET, met token FAKE_SECRET", "%ZZ %46%41%4B%45%5F%53%45%43%52%45%54", FAKE],
]

for (const [label, input, token] of round5) {
  const out = redact(input, token)
  const ok = out === "[redacted]" && !out.includes(FAKE)
  if (!ok) failed += 1
  console.log(`${ok ? "OK  " : "FAIL"} ${label}\n     in:  ${input}\n     uit: ${out}`)
}

for (const [label, input] of passThrough) {
  const out = redact(input)
  const ok = out === input
  if (!ok) failed += 1
  console.log(`${ok ? "OK  " : "FAIL"} ${label}\n     uit: ${out}`)
}

// Ronde 6: decode-limiet is fail-closed. Meer lagen dan MAX_DECODE_ROUNDS = hele tekst redigeren.
// Basis met een spatie, zodat elke encoderingslaag echt iets verandert (%20 -> %2520 -> ...).
// Zonder fail-closed zou de limiet deze tekst ongewijzigd laten.
let sixLayers = "FAKE SECRET"
for (let i = 0; i < 6; i++) sixLayers = encodeURIComponent(sixLayers)
let sevenLayers = "FAKE SECRET"
for (let i = 0; i < 7; i++) sevenLayers = encodeURIComponent(sevenLayers)

const round6 = [
  ['a) redact("%252525252546AKE_SECRET", "FAKE_SECRET")', "%252525252546AKE_SECRET", FAKE],
  [`b) zes encoderingslagen (${sixLayers.length} tekens), token FAKE_SECRET`, sixLayers, FAKE],
  [`c) zeven encoderingslagen (${sevenLayers.length} tekens), token FAKE_SECRET`, sevenLayers, FAKE],
]

for (const [label, input, token] of round6) {
  const out = redact(input, token)
  const ok = out === "[redacted]" && !out.includes(FAKE)
  if (!ok) failed += 1
  console.log(`${ok ? "OK  " : "FAIL"} ${label}\n     uit: ${out}`)
}

// Controle: gewone tekst zonder geheim wordt NIET weggemaakt.
const plainControl = [["gewone foutcode 190", "gewone foutcode 190"]]
for (const [label, input] of plainControl) {
  const out = redact(input)
  const ok = out === input
  if (!ok) failed += 1
  console.log(`${ok ? "OK  " : "FAIL"} ${label} (ongewijzigd)\n     uit: ${out}`)
}

// Tokenwaarde zonder label: alleen met het token als argument.
{
  const withArg = redact("FAKE_SECRET", "FAKE_SECRET")
  const okArg = withArg === "[redacted]"
  if (!okArg) failed += 1
  console.log(`${okArg ? "OK  " : "FAIL"} redact("FAKE_SECRET", "FAKE_SECRET")\n     uit: ${withArg}`)

  const noArg = redact("FAKE_SECRET")
  const okNoArg = noArg === "FAKE_SECRET"
  if (!okNoArg) failed += 1
  console.log(`${okNoArg ? "OK  " : "FAIL"} redact("FAKE_SECRET") zonder argument ongewijzigd — BEKENDE BEPERKING\n     uit: ${noArg}`)
}

console.log(failed === 0 ? "\nRESULTAAT: alle tests geslaagd" : `\nRESULTAAT: ${failed} test(s) mislukt`)
process.exit(failed === 0 ? 0 : 1)
