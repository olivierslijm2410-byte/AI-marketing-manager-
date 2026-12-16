// Gedeelde redactie-helper voor Edge Functions (tekst naar console.error, Sentry
// en JSON-responses). Regel: als een tekst, in welke codering dan ook, het
// woord "access_token" bevat, of de meegegeven token-waarde, dan wordt de HELE
// tekst vervangen door "[redacted]". Geen gedeeltelijke redactie.

const REDACTED = "[redacted]"
const TOKEN_MARKER = /access_token/i
const PERCENT_RUN = /(?:%[0-9A-Fa-f]{2})+/g
const UNICODE_ESCAPE = /\\u([0-9A-Fa-f]{4})/g

// Decodeert per %-reeks. Een ongeldige reeks (bv. %ZZ) blijft staan, de rest
// van de tekst wordt wel gedecodeerd.
function decodePercentRuns(text) {
  return text.replace(PERCENT_RUN, (run) => {
    try {
      return decodeURIComponent(run)
    } catch {
      return run
    }
  })
}

function decodeUnicodeEscapes(text) {
  return text.replace(UNICODE_ESCAPE, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

// Herhaalt decoderen tot de tekst niet meer verandert (max. 5 rondes voor dubbele/triple codering).
function decodeRepeatedly(text) {
  let current = String(text)
  for (let i = 0; i < 5; i++) {
    const next = decodeUnicodeEscapes(decodePercentRuns(current))
    if (next === current) break
    current = next
  }
  return current
}

// Controleert op het label access_token en op de token-waarde, zowel in de
// ruwe tekst als in de gedecodeerde vorm.
export function containsToken(text, accessToken) {
  const raw = String(text)
  const decoded = decodeRepeatedly(raw)
  return [raw, decoded].some(
    (v) => TOKEN_MARKER.test(v) || (Boolean(accessToken) && v.includes(accessToken)),
  )
}

// Geeft de tekst terug, of "[redacted]" als er een token in zit.
export function redact(text, accessToken) {
  const s = String(text)
  return containsToken(s, accessToken) ? REDACTED : s
}
