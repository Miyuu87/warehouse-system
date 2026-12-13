import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'

const groups = JSON.parse(await readFile(new URL('../app/lib/phase2/groups.json', import.meta.url), 'utf8'))
const sql = await readFile(new URL('../supabase/migrations/20261211225949_phase2_daily_cache.sql', import.meta.url), 'utf8')
const names = ['productCount','eligibleProductCount','excludedProductCount','unclassifiedProductCount','regularPriceConfirmedCount','regularPriceUnconfirmedCount','saleCount','includedSaleCount','canceledSaleCount','outsideWindowSaleCount','detailCount','countedDetailCount','freeDetailCount','unmatchedProductDetailCount','productPages','salePages','requests','relatedGroupCount']
const summary = { ...Object.fromEntries(names.map(name => [name, 0])), productCount: 1000, eligibleProductCount: 1000, saleCount: 1, includedSaleCount: 1, detailCount: 1, countedDetailCount: 1, productPages: 20, salePages: 1, requests: 23, relatedGroupCount: 32 }
function bundle(at) {
  const card = { id: '123', name: 'TEST PUBLIC PRODUCT', price: 1100, regularPrice: null, image: 'https://example.test/product.jpg', preorder: false }
  const payload = entries => ({ version: 1, updatedAt: new Date(at).toISOString(), groups: entries })
  return {
    new: payload({ all: [], wear: [card], goods: [], pre: [] }),
    ranking: payload({ all: [card], wear: [card], goods: [], pre: [] }),
    related: payload(Object.fromEntries(groups.map(id => [id, [card]]))),
  }
}

test('Phase2 PostgreSQL transaction and access guarantees', async t => {
  const db = new PGlite()
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls;')
  await db.exec(sql)
  async function reset(enabled = true) {
    await db.exec('reset role; truncate public.phase2_cache, public.phase2_update_state, public.phase2_runs;')
    await db.query('insert into public.phase2_update_state(id,publish_enabled) values (\'main\',$1)', [enabled])
    await db.exec('set role service_role;')
  }
  async function rpc(name, args) {
    const params = args.map((_, index) => `$${index + 1}`).join(',')
    return (await db.query(`select public.${name}(${params}) as result`, args)).rows[0].result
  }
  const claim = (id, mode = 'publish') => rpc('phase2_claim', [id, mode])
  const success = (id, mode, at, body = bundle(at), stats = summary) => rpc('phase2_success', [id, mode, at, JSON.stringify(body), JSON.stringify(stats)])
  const cache = async () => (await db.query('select generation_id, updated_at, bundle from public.phase2_cache')).rows
  try {
    await t.test('public and authenticated roles cannot access cache or invoke the updater', async () => {
      for (const role of ['anon', 'authenticated']) {
        await db.exec(`set role ${role}`)
        await assert.rejects(db.query('select * from public.phase2_cache'), error => error.code === '42501')
        await assert.rejects(claim(randomUUID(), 'validate'), error => error.code === '42501')
        await db.exec('reset role')
      }
    })
    await t.test('publication starts disabled and validate does not create a public snapshot', async () => {
      await reset(false)
      assert.equal((await claim(randomUUID())).code, 'publish_disabled')
      const id = randomUUID(), c = await claim(id, 'validate')
      assert.equal(c.ok, true)
      const result = await success(id, 'validate', c.at)
      assert.deepEqual({ ok: result.ok, published: result.published }, { ok: true, published: false })
      assert.deepEqual(await cache(), [])
    })
    await t.test('a single active owner excludes overlapping updates', async () => {
      await reset()
      assert.equal((await claim(randomUUID())).ok, true)
      assert.equal((await claim(randomUUID())).code, 'busy')
    })
    await t.test('all three payloads publish together and a lost success response never relabels the run', async () => {
      await reset()
      const id = randomUUID(), c = await claim(id)
      const result = await success(id, 'publish', c.at)
      assert.equal(result.published, true)
      const [saved] = await cache()
      assert.equal(saved.generation_id, id)
      assert.deepEqual(Object.keys(saved.bundle).sort(), ['new','ranking','related'])
      assert.equal(new Set(Object.values(saved.bundle).map(value => value.updatedAt)).size, 1)
      const failure = await rpc('phase2_failure', [id, 'commit_unconfirmed'])
      assert.deepEqual(failure, { ok: true, status: 'published', recorded: false })
      assert.deepEqual(await cache(), [saved])
    })
    await t.test('a malformed partial generation cannot change the last good snapshot', async () => {
      await reset()
      const first = randomUUID(), a = await claim(first)
      await success(first, 'publish', a.at)
      const before = await cache()
      const next = randomUUID(), b = await claim(next)
      const partial = bundle(b.at); delete partial.related
      assert.equal((await success(next, 'publish', b.at, partial)).code, 'invalid_snapshot')
      assert.deepEqual(await cache(), before)
      assert.equal((await db.query('select lease_owner from public.phase2_update_state')).rows[0].lease_owner, null)
    })
    await t.test('expired owners cannot publish or unlock their replacement', async () => {
      await reset()
      const expired = randomUUID(), first = await claim(expired)
      await db.query("update public.phase2_update_state set lease_expires_at = clock_timestamp() - interval '1 second'")
      const replacement = randomUUID(), second = await claim(replacement)
      assert.equal(second.ok, true)
      assert.equal((await success(expired, 'publish', first.at)).code, 'lease_lost')
      await rpc('phase2_failure', [expired, 'upstream_network'])
      assert.equal((await db.query('select lease_owner from public.phase2_update_state')).rows[0].lease_owner, replacement)
      assert.equal((await success(replacement, 'publish', second.at)).published, true)
    })
    await t.test('a lease that expires without replacement also cannot commit', async () => {
      await reset()
      const id = randomUUID(), c = await claim(id)
      await db.query("update public.phase2_update_state set lease_expires_at = clock_timestamp() - interval '1 second'")
      assert.equal((await success(id, 'publish', c.at)).code, 'lease_expired')
      assert.deepEqual(await cache(), [])
    })
    await t.test('older snapshots cannot replace newer published generations', async () => {
      await reset()
      const initial = randomUUID(), a = await claim(initial)
      await success(initial, 'publish', a.at)
      const future = new Date(new Date(a.at).getTime() + 3600_000).toISOString()
      await db.query('update public.phase2_cache set updated_at=$1, bundle=$2', [future, JSON.stringify(bundle(future))])
      const before = await cache()
      const later = randomUUID(), b = await claim(later)
      assert.equal((await success(later, 'publish', b.at)).code, 'stale_snapshot')
      assert.deepEqual(await cache(), before)
    })
    await t.test('DB validation rejects PII fields, unsafe counts, mismatched times and in-flight disable', async () => {
      await reset()
      let id = randomUUID(), c = await claim(id)
      const invalid = bundle(c.at); invalid.new.groups.wear[0].customer = 'PRIVATE_CUSTOMER'
      assert.equal((await success(id, 'publish', c.at, invalid)).code, 'invalid_snapshot')
      id = randomUUID(); c = await claim(id)
      assert.equal((await success(id, 'publish', c.at, bundle(c.at), { ...summary, customer: 'PRIVATE' })).code, 'invalid_summary')
      id = randomUUID(); c = await claim(id)
      assert.equal((await success(id, 'publish', c.at, bundle(c.at), { ...summary, eligibleProductCount: 999 })).code, 'invalid_summary')
      id = randomUUID(); c = await claim(id)
      const wrongTime = bundle(c.at); wrongTime.related.updatedAt = '2000-01-01T00:00:00.000Z'
      assert.equal((await success(id, 'publish', c.at, wrongTime)).code, 'invalid_snapshot')
      id = randomUUID(); c = await claim(id)
      await db.query('update public.phase2_update_state set publish_enabled=false')
      assert.equal((await success(id, 'publish', c.at)).code, 'publish_disabled')
      assert.deepEqual(await cache(), [])
    })
  } finally { await db.close() }
})
