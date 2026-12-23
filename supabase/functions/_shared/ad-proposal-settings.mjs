/** @param {unknown} value @returns {string | null} */
export function parseWebsiteUrl(value) {
  if (value == null || value === '') return null
  if (typeof value !== 'string') throw new Error('ongeldige_url')
  const parsed = new URL(value)
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password || parsed.href.length > 2048) {
    throw new Error('ongeldige_url')
  }
  return parsed.href
}
