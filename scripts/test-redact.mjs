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

for (const [label, input] of passThrough) {
  const out = redact(input)
  const ok = out === input
  if (!ok) failed += 1
  console.log(`${ok ? "OK  " : "FAIL"} ${label}\n     uit: ${out}`)
}

console.log(failed === 0 ? "\nRESULTAAT: alle tests geslaagd" : `\nRESULTAAT: ${failed} test(s) mislukt`)
process.exit(failed === 0 ? 0 : 1)
