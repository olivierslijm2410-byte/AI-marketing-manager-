// Gedeelde redactie-helper voor Edge Functions (tekst naar console.error, Sentry
// en JSON-responses). Fail-closed: de helper geeft nooit een gedeeltelijk
// gedecodeerde of gedeeltelijk geredigeerde tekst terug. Het is één van twee:
//   - de originele tekst, als die geen token bevat, of
//   - "[redacted]", als:
//       * de tekst het woord "access_token" bevat (hoofdletterongevoelig),
//       * de token-waarde (in ruwe of gedecodeerde vorm) erin staat, of
//       * een decodeerstap faalt (ongeldige %-reeks zoals %ZZ of %FF).

const REDACTED = "[redacted]"
const TOKEN_MARKER = /access_token/i
const PERCENT_RUN = /(?:%[0-9A-Fa-f]{2})+/g
const STRAY_PERCENT = /%(?![0-9A-Fa-f]{2})/
const UNICODE_ESCAPE = /\\u([0-9A-Fa-f]{4})/g

// Gooit een fout bij een ongeldige %-reeks (bv. %FF of een %ZZ). Die fout
// betekent: fail-closed, de helper redigeert de hele tekst.
function decodePercentRuns(text) {
  if (STRAY_PERCENT.test(text)) throw new Error("ongeldige percent-encoding")
  return text.replace(PERCENT_RUN, (run) => decodeURIComponent(run))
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

// true = de tekst moet worden geredigeerd (inclusief fail-closed bij een decodeerfout).
export function containsToken(text, accessToken) {
  const raw = String(text)
  let decoded
  try {
    decoded = decodeRepeatedly(raw)
  } catch {
    return true
  }
  return [raw, decoded].some(
    (v) => TOKEN_MARKER.test(v) || (Boolean(accessToken) && v.includes(accessToken)),
  )
}

// Geeft de tekst terug, of "[redacted]" als er een token in zit of decoderen faalt.
export function redact(text, accessToken) {
  const s = String(text)
  return containsToken(s, accessToken) ? REDACTED : s
}
