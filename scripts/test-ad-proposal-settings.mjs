import test from 'node:test'
import assert from 'node:assert/strict'
import { parseWebsiteUrl } from '../supabase/functions/_shared/ad-proposal-settings.mjs'

test('optionele URL mag ontbreken', () => {
  for (const value of [null, undefined, '']) assert.equal(parseWebsiteUrl(value), null)
})

test('HTTPS-URL wordt genormaliseerd', () => {
  assert.equal(parseWebsiteUrl('https://example.com'), 'https://example.com/')
})

test('ongeldige of onveilige URL wordt geweigerd', () => {
  for (const value of ['http://example.com', 'javascript:alert(1)', 'https://user:pass@example.com', 'geen URL', 42, 'https://example.com/' + 'a'.repeat(2048)]) {
    assert.throws(() => parseWebsiteUrl(value))
  }
})
