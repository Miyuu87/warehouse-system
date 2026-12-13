import test from 'node:test'
import assert from 'node:assert/strict'

type Client = typeof import('../app/lib/group-integration/client')
type Engine = typeof import('../app/lib/group-integration/engine')
type Config = typeof import('../app/lib/group-integration/config')
const { createGroupPageReader, collectGroupIntegration, parseGroupPageRequest, projectGroupProduct, GroupReadError, GROUP_PAGE_BUDGET_MS, GROUP_REQUEST_FIELDS } = await import(new URL('../app/lib/group-integration/client.ts', import.meta.url).href) as Client
const { planGroupIntegration } = await import(new URL('../app/lib/group-integration/engine.ts', import.meta.url).href) as Engine
const { GROUP_PRODUCT_FIELDS, GROUP_VARIANT_FIELDS } = await import(new URL('../app/lib/group-integration/config.ts', import.meta.url).href) as Config

type Row = Record<string, unknown>
type Request = import('../app/lib/group-integration/client').GroupPageRequest
type PageResult = import('../app/lib/group-integration/client').GroupPageResult
const ACCOUNT = 'PA01330949'
const TOKEN = 'PRIVATE_TEST_ONLY_TOKEN'
const AT = '2026-12-13T09:30:00+09:00'
const OLD = 1716588, NEW = 3238948

function clock() {
  let time = 0
  const waits: number[] = []
  return { now: () => time, advance: (ms: number) => { time += ms }, waits, wait: async (ms: number) => { waits.push(ms); time += ms } }
}
function product(id = 1, overrides: Row = {}): Row {
  return {
    id, group_ids: [], name: `商品${id}`, display_state: 'showing', unlisted: false,
    sales_price: 1000, sales_price_including_tax: 1100, price: null, members_price: null,
    stocks: 1, stock_managed: true, sale_start_date: null, sale_end_date: null, variants: [], ...overrides,
  }
}
function recursiveFields(value: unknown, fields: Set<string>): unknown {
  if (Array.isArray(value)) return value.map(item => recursiveFields(item, fields))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => fields.has(key)).map(([key, item]) => [key, recursiveFields(item, fields)]))
}
type Call = { url: URL; method: string | undefined; authorization: string | null; redirect: RequestRedirect | undefined; cache: RequestCache | undefined; at: number }
type Mutator = (body: Row, url: URL, calls: readonly Call[]) => Row | Response
function source(products: Row[] = [product()], mutate?: Mutator) {
  const time = clock()
  const calls: Call[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    calls.push({ url, method: init?.method, authorization: new Headers(init?.headers).get('authorization'), redirect: init?.redirect, cache: init?.cache, at: time.now() })
    let body: Row
    if (url.pathname === '/v1/shop.json') body = { shop: { id: ACCOUNT, email: 'PRIVATE_SHOP_EMAIL' } }
    else {
      assert.equal(url.pathname, '/v1/products.json', 'a fixture must never receive an order/write endpoint')
      const offset = Number(url.searchParams.get('offset'))
      const limit = Number(url.searchParams.get('limit'))
      const ids = url.searchParams.get('ids')?.split(',').map(Number)
      const groupId = url.searchParams.get('group_ids')
      let scope = products
      if (url.searchParams.get('include_unlisted') !== 'true') scope = scope.filter(item => !item.unlisted)
      if (url.searchParams.get('display_state')) scope = scope.filter(item => item.display_state === url.searchParams.get('display_state'))
      if (groupId) scope = scope.filter(item => (item.group_ids as number[]).includes(Number(groupId)))
      if (ids) scope = scope.filter(item => ids.includes(item.id as number))
      body = {
        meta: { total: scope.length, offset, limit },
        products: scope.slice(offset, offset + limit).map(item => recursiveFields(structuredClone(item), new Set(url.searchParams.get('fields')?.split(',')))),
      }
    }
    const changed = mutate?.(body, url, calls) ?? body
    return changed instanceof Response ? changed : Response.json(changed)
  }
  const reader = createGroupPageReader({ token: TOKEN, fetchImpl, now: time.now, wait: time.wait })
  return { reader, fetchImpl, time, calls }
}
async function collect(mock: ReturnType<typeof source>, onProgress?: Parameters<typeof collectGroupIntegration>[0]['onProgress']) {
  return collectGroupIntegration({ readPage: mock.reader.readPage, at: AT, now: mock.time.now, wait: mock.time.wait, onProgress })
}
function expectCode(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof GroupReadError)
    assert.equal(error.code, code)
    assert.equal(error.message, code)
    assert.ok(!JSON.stringify(error).includes('PRIVATE_'))
    return true
  }
}

test('complete collection hydrates the exact public and 38-group union, including hidden/unlisted brand members', async () => {
  const products = Array.from({ length: 51 }, (_, index) => product(index + 1))
  products[0] = product(1, { group_ids: [OLD, NEW, 777] })
  products.push(product(90, { display_state: 'hidden', group_ids: [OLD], unlisted: true }))
  products.push(product(91, { display_state: 'hidden', group_ids: [999999] }))
  const mock = source(products)
  const result = await collect(mock)
  assert.equal(result.products.length, 52)
  assert.equal(result.publicProductIds.length, 51)
  assert.equal(Object.keys(result.brandGroupMembers).length, 38)
  assert.deepEqual(result.brandGroupMembers[String(OLD)], [1, 90])
  assert.deepEqual(result.brandGroupMembers[String(NEW)], [1])
  assert.deepEqual(result.brandGroupMembers['2635046'], [])
  assert.deepEqual(result.products.map(item => (item as Row).id), [...Array.from({ length: 51 }, (_, i) => i + 1), 90])
  assert.equal(result.acquisition.publicPages, 2)
  assert.equal(result.acquisition.brandPages, 38)
  assert.equal(result.acquisition.hydrationPages, 2)
  assert.equal(result.acquisition.pageCalls, 43)
  assert.equal(result.acquisition.httpRequests, 43)
  assert.equal(result.now, '2026-12-13T00:30:00.000Z')
  assert.equal(planGroupIntegration(result).scope.hydratedProductCount, 52)
  const hydration = mock.calls.filter(call => call.url.searchParams.has('ids'))
  assert.deepEqual(hydration.map(call => call.url.searchParams.get('ids')!.split(',').length), [50, 2])
  assert.ok(mock.calls.filter(call => call.url.searchParams.has('group_ids') || call.url.searchParams.has('ids')).every(call => call.url.searchParams.get('include_unlisted') === 'true'))
  assert.ok(mock.calls.every(call => call.url.origin === 'https://api.shop-pro.jp' && call.method === 'GET' && call.redirect === 'error' && call.cache === 'no-store'))
  assert.ok(mock.calls.every(call => call.authorization === `Bearer ${TOKEN}`))
  assert.ok(!JSON.stringify(result).includes('PRIVATE_'))
})

test('all brand scopes paginate independently; overlap between scopes is normal and union hydration is unique', async () => {
  const products = Array.from({ length: 51 }, (_, index) => product(index + 1, { group_ids: [OLD, NEW], display_state: 'hidden' }))
  const mock = source(products)
  const result = await collect(mock)
  assert.deepEqual(result.publicProductIds, [])
  assert.equal(result.brandGroupMembers[String(OLD)].length, 51)
  assert.equal(result.brandGroupMembers[String(NEW)].length, 51)
  assert.equal(result.products.length, 51)
  assert.equal(result.acquisition.brandPages, 40)
  for (const groupId of [OLD, NEW]) assert.deepEqual(mock.calls.filter(call => call.url.searchParams.get('group_ids') === String(groupId)).map(call => call.url.searchParams.get('offset')), ['0', '50'])
})

test('empty scopes are complete without inventing a Phase2 minimum or an empty ids request', async () => {
  const mock = source([])
  const result = await collect(mock)
  assert.equal(result.products.length, 0)
  assert.equal(result.acquisition.hydrationPages, 0)
  assert.equal(Object.keys(result.brandGroupMembers).length, 38)
  assert.ok(Object.values(result.brandGroupMembers).every(ids => ids.length === 0))
  assert.ok(!mock.calls.some(call => call.url.searchParams.has('ids')))
})

test('group-filtered group_ids and all other returned fields are discarded before hydration', async () => {
  const mock = source([product(1, { group_ids: [OLD, NEW, 777] })], (body, url) => {
    if (!url.searchParams.has('group_ids')) return body
    return { ...body, products: (body.products as Row[]).map(item => ({ ...item, group_ids: [Number(url.searchParams.get('group_ids'))], expl: 'PRIVATE_FILTERED_DESCRIPTION' })) }
  })
  const result = await collect(mock)
  assert.deepEqual((result.products[0] as Row).group_ids, [OLD, NEW, 777])
  assert.ok(!JSON.stringify(result).includes('PRIVATE_'))
})

test('the request fields survive a recursive upstream filter and keep variant model_number', async () => {
  const p = product(1, {
    members_price: 900, cost: 'PRIVATE_COST', expl: 'PRIVATE_HTML', images: ['PRIVATE_IMAGE'], customer: { name: 'PRIVATE_CUSTOMER' },
    variants: [{ id: 22, model_number: 'SKU-M', stocks: 3, cost: 'PRIVATE_VARIANT_COST', customizations: ['PRIVATE_CUSTOM'] }],
  })
  const mock = source([p])
  const page = await mock.reader.readPage({ kind: 'products_by_ids', ids: [1] })
  assert.equal(page.kind, 'products_by_ids')
  if (page.kind !== 'products_by_ids') assert.fail()
  assert.deepEqual(Object.keys(page.products[0]).sort(), [...GROUP_PRODUCT_FIELDS].sort())
  assert.deepEqual(page.products[0].variants, [{ id: 22, model_number: 'SKU-M', stocks: 3 }])
  assert.equal(page.products[0].members_price, 900)
  assert.ok(GROUP_VARIANT_FIELDS.every(field => GROUP_REQUEST_FIELDS.includes(field)))
  assert.ok(!JSON.stringify(page).includes('PRIVATE_'))
})

test('projection never supplies a default for a missing required field or variant model_number', () => {
  const missing = product(); delete missing.members_price
  assert.throws(() => projectGroupProduct(missing), expectCode('product_field_missing'))
  assert.throws(() => projectGroupProduct(product(1, { variants: [{ id: 10, stocks: 1 }] })), expectCode('product_field_missing'))
  assert.throws(() => projectGroupProduct(product(1, { group_ids: ['1716588'] })), expectCode('invalid_product_id'))
  assert.throws(() => projectGroupProduct(product(1, { variants: [{ id: 10, stocks: 1, model_number: 'x' }, { id: 10, stocks: 0, model_number: 'y' }] })), expectCode('duplicate_variant_id'))
  const result = projectGroupProduct(product(1, { stock_managed: false, stocks: null, variants: [{ id: 10, stocks: null, model_number: null }] }))
  assert.equal(result.stocks, null)
})

test('a wrong or missing account fails before any product request; no shop fields escape', async () => {
  for (const shop of [{ id: 'PRIVATE_WRONG_ACCOUNT', email: 'PRIVATE_EMAIL' }, {}, null]) {
    const mock = source([product()], () => ({ shop }))
    await assert.rejects(mock.reader.readPage({ kind: 'public_ids', offset: 0 }), expectCode(shop === null ? 'shop_format' : 'shop_account_mismatch'))
    assert.equal(mock.calls.length, 1)
    assert.equal(mock.calls[0].url.pathname, '/v1/shop.json')
  }
})

test('a single product page checks the account itself and remains separate from the full driver', async () => {
  const mock = source(Array.from({ length: 60 }, (_, i) => product(i + 1)))
  const page = await mock.reader.readPage({ kind: 'public_ids', offset: 0 })
  assert.equal(page.kind, 'public_ids')
  assert.equal(mock.calls.length, 2)
  assert.equal(page.httpRequests, 2)
  if (page.kind !== 'public_ids') assert.fail()
  assert.equal(page.productIds.length, 50)
  assert.equal(page.meta.total, 60)
  await mock.reader.readPage({ kind: 'public_ids', offset: 50 })
  assert.equal(mock.calls.length, 3, 'one reader reuses its verified credential identity')
})

test('request scope cannot introduce another group, URL, fields, method, negative offset or oversized hydration', () => {
  const bad: unknown[] = [
    { kind: 'brand_ids', groupId: 777, offset: 0 }, { kind: 'public_ids', offset: -50 }, { kind: 'public_ids', offset: 1 },
    { kind: 'public_ids', offset: 0, url: 'https://private.example.test' }, { kind: 'shop', method: 'POST' },
    { kind: 'products_by_ids', ids: [] }, { kind: 'products_by_ids', ids: Array.from({ length: 51 }, (_, i) => i + 1) },
    { kind: 'products_by_ids', ids: [1, 1] }, { kind: 'products_by_ids', ids: ['1'] }, { kind: 'sales' },
  ]
  for (const input of bad) assert.throws(() => parseGroupPageRequest(input), GroupReadError)
  assert.deepEqual(parseGroupPageRequest({ kind: 'products_by_ids', ids: [2, 1] }), { kind: 'products_by_ids', ids: [2, 1] })
})

test('missing or malformed pagination cannot be mistaken for an empty collection', async () => {
  const cases: [Row, string][] = [
    [{ products: [] }, 'pagination_meta_missing'],
    [{ meta: { total: '1', offset: 0, limit: 50 }, products: [{ id: 1 }] }, 'pagination_total_invalid'],
    [{ meta: { total: -1, offset: 0, limit: 50 }, products: [] }, 'pagination_total_invalid'],
    [{ meta: { total: 1, offset: 50, limit: 50 }, products: [{ id: 1 }] }, 'pagination_offset_mismatch'],
    [{ meta: { total: 1, offset: 0, limit: 100 }, products: [{ id: 1 }] }, 'pagination_limit_mismatch'],
    [{ meta: { total: 1, offset: 0, limit: 50 }, products: [] }, 'page_incomplete'],
    [{ meta: { total: 1, offset: 0, limit: 50 } }, 'page_format'],
    [{ meta: { total: 0, offset: 0, limit: 50 }, products: [{ id: 1 }] }, 'page_incomplete'],
  ]
  for (const [body, code] of cases) {
    const mock = source([product()], (normal, url) => url.pathname === '/v1/products.json' ? body : normal)
    await assert.rejects(mock.reader.readPage({ kind: 'public_ids', offset: 0 }), expectCode(code))
  }
})

test('duplicates within one page or across pages of one scope abort the driver', async () => {
  const two = source([product(1), product(2)], (body, url) => url.searchParams.get('display_state') ? { ...body, products: [{ id: 1 }, { id: 1 }] } : body)
  await assert.rejects(collect(two), expectCode('duplicate_source_id'))
  const many = source(Array.from({ length: 51 }, (_, i) => product(i + 1)), (body, url) => url.searchParams.get('display_state') && url.searchParams.get('offset') === '50' ? { ...body, products: [{ id: 1 }] } : body)
  await assert.rejects(collect(many), expectCode('duplicate_source_id'))
})

test('totals cannot change between pages of the same scope', async () => {
  const mock = source(Array.from({ length: 51 }, (_, i) => product(i + 1)), (body, url) => url.searchParams.get('display_state') && url.searchParams.get('offset') === '50'
    ? { meta: { total: 52, offset: 50, limit: 50 }, products: [{ id: 51 }, { id: 52 }] } : body)
  await assert.rejects(collect(mock), expectCode('source_changed_during_read'))
})

test('hydration checks exact IDs, not just equal cardinality, while allowing changed response order', async () => {
  const replaced = source([product(1), product(2)], (body, url) => url.searchParams.has('ids') ? { ...body, products: [product(1), product(999)] } : body)
  await assert.rejects(replaced.reader.readPage({ kind: 'products_by_ids', ids: [1, 2] }), expectCode('hydration_scope_mismatch'))
  const duplicate = source([product(1), product(2)], (body, url) => url.searchParams.has('ids') ? { ...body, products: [product(1), product(1)] } : body)
  await assert.rejects(duplicate.reader.readPage({ kind: 'products_by_ids', ids: [1, 2] }), expectCode('duplicate_source_id'))
  const missing = source([product(1)])
  await assert.rejects(missing.reader.readPage({ kind: 'products_by_ids', ids: [1, 2] }), expectCode('hydration_scope_mismatch'))
  const reversed = source([product(1), product(2)], (body, url) => url.searchParams.has('ids') ? { ...body, products: [...body.products as Row[]].reverse() } : body)
  assert.deepEqual((await collect(reversed)).products.map(item => (item as Row).id), [1, 2])
})

test('group membership changes between ID discovery and canonical hydration fail closed', async () => {
  const mock = source([product(1, { group_ids: [OLD] })], (body, url) => url.searchParams.has('ids') ? { ...body, products: [product(1, { group_ids: [] })] } : body)
  await assert.rejects(collect(mock), expectCode('snapshot_group_mismatch'))
})

test('the driver validates remote page scope, account and exact hydration instead of trusting a page endpoint', async () => {
  for (const mutate of [
    (page: PageResult): unknown => ({ ...page, accountId: 'PRIVATE_WRONG' }),
    (page: PageResult): unknown => ({ ...page, kind: 'brand_ids', groupId: OLD }),
    (page: PageResult): unknown => ({ ...page, httpRequests: -1 }),
  ]) {
    const mock = source([])
    await assert.rejects(collectGroupIntegration({ readPage: async request => mutate(await mock.reader.readPage(request)) as PageResult, at: AT, now: mock.time.now, wait: mock.time.wait }), GroupReadError)
  }
  const mock = source([product(1)])
  await assert.rejects(collectGroupIntegration({
    readPage: async request => {
      const page = await mock.reader.readPage(request)
      return request.kind === 'products_by_ids' ? { ...page, kind: 'products_by_ids', products: [product(999)] } as PageResult : page
    }, at: AT, now: mock.time.now, wait: mock.time.wait,
  }), expectCode('hydration_scope_mismatch'))
})

test('403 and invalid JSON do not retry or include upstream body, token, headers or message in errors', async () => {
  const forbidden = source([], () => new Response('PRIVATE_BODY', { status: 403, headers: { 'x-debug': TOKEN } }))
  await assert.rejects(forbidden.reader.readPage({ kind: 'shop' }), expectCode('upstream_http_403'))
  assert.equal(forbidden.calls.length, 1)
  const json = source([], () => new Response('PRIVATE_INVALID_JSON', { status: 200 }))
  await assert.rejects(json.reader.readPage({ kind: 'shop' }), expectCode('upstream_json'))
  assert.equal(json.calls.length, 1)
})

test('429, 5xx and network failures attempt each GET at most three times', async () => {
  for (const status of [429, 503]) {
    const mock = source([], () => new Response('PRIVATE_ERROR', { status, headers: { 'Retry-After': '2' } }))
    await assert.rejects(mock.reader.readPage({ kind: 'shop' }), expectCode(status === 429 ? 'upstream_rate_limit' : 'upstream_unavailable'))
    assert.equal(mock.calls.length, 3)
    assert.deepEqual(mock.calls.map(call => call.at), [0, 2000, 4000])
  }
  const time = clock()
  let attempts = 0
  const reader = createGroupPageReader({ token: TOKEN, now: time.now, wait: time.wait, fetchImpl: async () => { attempts++; throw new Error('PRIVATE_NETWORK_MESSAGE') } })
  await assert.rejects(reader.readPage({ kind: 'shop' }), expectCode('upstream_network'))
  assert.equal(attempts, 3)
})

test('transient retry succeeds and every actual request is at least one second apart', async () => {
  const mock = source([product()], (body, _url, calls) => calls.length === 1 ? new Response('PRIVATE_TEMPORARY', { status: 503, headers: { 'Retry-After': '0' } }) : body)
  const result = await mock.reader.readPage({ kind: 'public_ids', offset: 0 })
  assert.equal(result.httpRequests, 3)
  for (let i = 1; i < mock.calls.length; i++) assert.ok(mock.calls[i].at - mock.calls[i - 1].at >= 1000)
})

test('long Retry-After is not shortened to fit a one-page function', async () => {
  const mock = source([], () => new Response('PRIVATE_ERROR', { status: 429, headers: { 'Retry-After': '600' } }))
  await assert.rejects(mock.reader.readPage({ kind: 'shop' }), expectCode('upstream_rate_limit'))
  assert.equal(mock.calls.length, 1)
  assert.deepEqual(mock.time.waits, [])
})

test('the 55-second page budget bounds account verification plus page retries', async () => {
  const time = clock()
  const starts: number[] = []
  let calls = 0
  const reader = createGroupPageReader({ token: TOKEN, now: time.now, wait: time.wait, fetchImpl: async (_input, init) => {
    assert.ok(init?.signal)
    starts.push(time.now()); calls++; time.advance(10_000)
    return calls === 3 ? Response.json({ shop: { id: ACCOUNT } }) : new Response('PRIVATE_TIMEOUT', { status: 503 })
  } })
  await assert.rejects(reader.readPage({ kind: 'public_ids', offset: 0 }), expectCode('upstream_unavailable'))
  assert.equal(starts.length, 4)
  assert.ok(time.now() < GROUP_PAGE_BUDGET_MS)
  assert.ok(starts.every(start => start + 10_000 <= GROUP_PAGE_BUDGET_MS))
})

test('the external driver spaces independently hosted pages after completion, not just after start', async () => {
  const time = clock()
  const times: { start: number; end: number }[] = []
  const readPage = async (request: Request): Promise<PageResult> => {
    const start = time.now()
    time.advance(1700)
    times.push({ start, end: time.now() })
    if (request.kind === 'shop') return { kind: 'shop', accountId: ACCOUNT, httpRequests: 1 }
    assert.notEqual(request.kind, 'products_by_ids')
    return { kind: request.kind, ...(request.kind === 'brand_ids' ? { groupId: request.groupId } : {}), accountId: ACCOUNT, httpRequests: 2, meta: { total: 0, offset: 0, limit: 50 }, productIds: [] } as PageResult
  }
  const result = await collectGroupIntegration({ readPage, at: AT, now: time.now, wait: time.wait })
  assert.equal(result.acquisition.pageCalls, 40)
  for (let i = 1; i < times.length; i++) assert.ok(times[i].start - times[i - 1].end >= 1000)
})

test('progress contains only counts and scope, and injected transport errors are sanitized', async () => {
  const mock = source([product(1, { name: 'PRIVATE_PRODUCT_NAME' })])
  const events: unknown[] = []
  await collect(mock, event => { events.push(event) })
  assert.ok(events.length > 0)
  assert.ok(!JSON.stringify(events).includes('PRIVATE_'))
  await assert.rejects(collectGroupIntegration({ readPage: async () => { throw new Error('PRIVATE_TRANSPORT') }, at: AT }), expectCode('page_reader_failed'))
  const another = source([])
  await assert.rejects(collect(another, () => { throw new Error('PRIVATE_CALLBACK') }), expectCode('progress_callback_failed'))
})

test('explicit collection time and credentials are required before any request', async () => {
  assert.throws(() => createGroupPageReader({ token: '' }), expectCode('credential_missing'))
  assert.throws(() => createGroupPageReader({ token: 'private\ntoken' }), expectCode('credential_missing'))
  const readPage = async (): Promise<PageResult> => { assert.fail('must not call a page reader') }
  await assert.rejects(collectGroupIntegration({ readPage, at: '2026-12-13T09:30:00' }), expectCode('invalid_collection_time'))
  await assert.rejects(collectGroupIntegration({ readPage, at: new Date('invalid') }), expectCode('invalid_collection_time'))
})

test('clock, waiting and reader-supplied error text cannot escape the driver boundary', async () => {
  const mock = source([])
  await assert.rejects(collectGroupIntegration({ readPage: mock.reader.readPage, at: AT, now: () => { throw new Error('PRIVATE_CLOCK') } }), expectCode('clock_failed'))
  const another = source([])
  await assert.rejects(collectGroupIntegration({ readPage: another.reader.readPage, at: AT, now: another.time.now, wait: async () => { throw new Error('PRIVATE_WAIT') } }), expectCode('wait_failed'))
  await assert.rejects(collectGroupIntegration({ readPage: async () => { throw new GroupReadError('PRIVATE_ERROR_CODE') }, at: AT }), expectCode('page_reader_failed'))
})

test('a failed explicit account recheck invalidates a previously verified reader', async () => {
  let wrongShop = false
  const mock = source([product()], (body, url) => url.pathname === '/v1/shop.json' && wrongShop ? { shop: { id: 'PRIVATE_WRONG' } } : body)
  await mock.reader.readPage({ kind: 'shop' })
  wrongShop = true
  await assert.rejects(mock.reader.readPage({ kind: 'shop' }), expectCode('shop_account_mismatch'))
  await assert.rejects(mock.reader.readPage({ kind: 'public_ids', offset: 0 }), expectCode('shop_account_mismatch'))
  assert.ok(mock.calls.every(call => call.url.pathname === '/v1/shop.json'))
})
