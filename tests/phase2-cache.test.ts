import test from 'node:test'
import assert from 'node:assert/strict'
type Cache = typeof import('../app/lib/phase2/cache')
const { authorizePhase2Update, parsePhase2UpdateMode, validatePhase2Bundle, phase2PublicPayload } = await import(new URL('../app/lib/phase2/cache.ts', import.meta.url).href) as Cache
const at = '2026-12-11T21:00:00.000Z'
const card = { id: '12', name: 'Public product', price: 1100, regularPrice: null, image: 'https://example.test/12.jpg', preorder: false }
function bundle() {
  return { new: { version: 1, updatedAt: at, groups: { all: [], wear: [card], goods: [], pre: [] } },
    ranking: { version: 1, updatedAt: at, groups: { all: [card], wear: [card], goods: [], pre: [] } },
    related: { version: 1, updatedAt: at, groups: { '3236537': [card] } } }
}
test('update authentication is disabled without a dedicated strong secret', () => {
  const secret = 'a'.repeat(64)
  assert.equal(authorizePhase2Update(null, undefined), 'disabled')
  assert.equal(authorizePhase2Update('Bearer short', 'short'), 'disabled')
  assert.equal(authorizePhase2Update(`Bearer ${secret}`, secret), 'authorized')
  assert.equal(authorizePhase2Update(`Bearer ${secret.slice(1)}x`, secret), 'unauthorized')
  assert.equal(authorizePhase2Update(`Basic ${secret}`, secret), 'unauthorized')
})
test('an absent mode validates only; unknown switches are rejected', () => {
  assert.equal(parsePhase2UpdateMode(''), 'validate')
  assert.equal(parsePhase2UpdateMode('{}'), 'validate')
  assert.equal(parsePhase2UpdateMode('{"mode":"publish"}'), 'publish')
  assert.throws(() => parsePhase2UpdateMode('{"mode":"publish","skipValidation":true}'))
})
test('the public contract rejects fields outside the card allowlist and unequal generations', () => {
  const bad = bundle()
  Object.assign(bad.new.groups.wear[0], { customer: 'PRIVATE' })
  assert.throws(() => validatePhase2Bundle(bad, at, ['3236537']))
  delete (card as unknown as Record<string, unknown>).customer
  const mixed = bundle(); mixed.related.updatedAt = '2020-01-01T00:00:00.000Z'
  assert.throws(() => validatePhase2Bundle(mixed, at, ['3236537']))
})
test('public responses preserve stored timestamps and exclude DB metadata', () => {
  const result = phase2PublicPayload('new.json', { bundle: bundle(), updated_at: at, secret: 'PRIVATE' }, ['3236537'])
  const decoded = JSON.parse(result.body)
  assert.equal(decoded.updatedAt, at)
  assert.ok(!result.body.includes('PRIVATE'))
  assert.equal(result.lastModified, new Date(at).toUTCString())
  assert.equal(phase2PublicPayload('new.json', { bundle: bundle(), updated_at: at }, ['3236537']).etag, result.etag)
  assert.throws(() => phase2PublicPayload('../../secret', { bundle: bundle(), updated_at: at }, ['3236537']))
})
