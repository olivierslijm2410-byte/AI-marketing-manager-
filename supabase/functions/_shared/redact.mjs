// Gedeelde redactie-helper voor Edge Functions (tekst naar console.error, Sentry
// en JSON-responses). Regel: als een tekst, in welke codering dan ook, het
// woord "access_token" bevat (of de token-waarde zelf), dan wordt de HELE tekst
// vervangen door "[redacted]". Geen gedeeltelijke redactie.

const REDACTED = "[redacted]"
const TOKEN_MARKER = /access_token/i

// Decodeert herhaald: URL-encoding (ook dubbel) en \uXXXX-escapes.
function decodeRepeatedly(text) {
  let current = String(text)
  for (let i = 0; i < 5; i++) {
    let next = current
    try {
      next = decodeURIComponent(current)
    } catch {
      // ongeldige percent-encoding: laat de tekst zoals die is
    }
    next = next.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    if (next === current) break
    current = next
  }
  return current
}

export function containsToken(text, accessToken) {
  const s = String(text)
  if (accessToken && s.includes(accessToken)) return true
  return TOKEN_MARKER.test(s) || TOKEN_MARKER.test(decodeRepeatedly(s))
}

// Geeft de tekst terug, of "[redacted]" als er een token in zit.
export function redact(text, accessToken) {
  const s = String(text)
  return containsToken(s, accessToken) ? REDACTED : s
}
