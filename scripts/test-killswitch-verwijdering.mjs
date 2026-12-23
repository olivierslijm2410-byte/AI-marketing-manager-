// Unit-tests voor de register-verdeling van de killswitch (verwijderde campagnes). Geen netwerk.
// Draaien: node --test scripts/test-killswitch-verwijdering.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { splitRegistryRows, summarizeKillswitchRun, buildKillswitchAuditRows } from '../supabase/functions/_shared/killswitch.mjs'

const U = 'user-1'
const basis = (over) => ({ user_id: U, meta_campaign_id: 'M-1', campaign_id: 'c-1', verwijderd_bevestigd_at: null, verwijder_uitkomsten: [], ...over })
const alleBevestigd = [{ id: 'M-1', label: 'campagne', bevestigd: true }, { id: 'AS1', label: 'advertentieset', bevestigd: true }]

test('niet-verwijderde campagne gaat naar de doelen (wordt gepauzeerd)', () => {
  const v = splitRegistryRows([basis({})], U)
  assert.equal(v.doelen.length, 1)
  assert.equal(v.verwijderdOk.length, 0)
  assert.equal(v.handmatig.length, 0)
})

test('campagne én onderdelen bevestigd verwijderd: overslaan, geen handmatige controle', () => {
  const v = splitRegistryRows([basis({ verwijderd_bevestigd_at: '2026-12-23T10:00:00Z', verwijder_uitkomsten: alleBevestigd })], U)
  assert.equal(v.verwijderdOk.length, 1)
  assert.equal(v.doelen.length, 0)
  assert.equal(v.handmatig.length, 0)
})

test('campagne verwijderd maar een onderdeel niet: handmatige controle met het open ID', () => {
  const uit = [{ id: 'M-1', label: 'campagne', bevestigd: true }, { id: 'AS1', label: 'advertentieset', bevestigd: false }]
  const v = splitRegistryRows([basis({ verwijderd_bevestigd_at: '2026-12-23T10:00:00Z', verwijder_uitkomsten: uit })], U)
  assert.equal(v.verwijderdOk.length, 0)
  assert.equal(v.handmatig.length, 1)
  assert.deepEqual(v.handmatig[0].objecten, ['AS1'])
  assert.equal(v.handmatig[0].reden, 'handmatige_controle_nodig')
})

test('verwijderd zonder vastgelegde uitkomsten: fail-closed als handmatige controle', () => {
  const v = splitRegistryRows([basis({ verwijderd_bevestigd_at: '2026-12-23T10:00:00Z', verwijder_uitkomsten: [] })], U)
  assert.equal(v.handmatig.length, 1)
  assert.deepEqual(v.handmatig[0].objecten, ['onbekend'])
})

test('rijen van een andere gebruiker en lege IDs worden genegeerd', () => {
  const v = splitRegistryRows([basis({ user_id: 'ander' }), basis({ meta_campaign_id: '' }), basis({ meta_campaign_id: null })], U)
  assert.equal(v.doelen.length + v.verwijderdOk.length + v.handmatig.length, 0)
})

test('samenvatting: bevestigd verwijderde campagne is volledig; open onderdeel maakt de run onvolledig', () => {
  const ok = summarizeKillswitchRun({ results: [{ campaignId: null, metaId: 'M-1', meta: { status: 'verwijderd' }, dbOk: true }] })
  assert.equal(ok.volledig, true)
  const open = summarizeKillswitchRun({ results: [], unresolved: [{ campaignId: 'c-1', metaId: 'M-1', reden: 'handmatige_controle_nodig' }] })
  assert.equal(open.volledig, false)
  assert.equal(open.missing[0].reden, 'handmatige_controle_nodig')
  assert.equal(open.missing[0].meta_campaign_id, 'M-1')
})

test('auditlog: een eerder verwijderde campagne krijgt geen nieuwe killswitch-regel', () => {
  const rows = buildKillswitchAuditRows({ userId: U, results: [{ campaignId: null, metaId: 'M-1', meta: { status: 'verwijderd' }, dbOk: true }], volledig: true, doelen: 1 })
  assert.equal(rows.filter((r) => r.new_value?.meta_campaign_id === 'M-1').length, 0)
})
