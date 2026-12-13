import test from 'node:test'
import assert from 'node:assert/strict'
type Client = typeof import('../app/lib/phase2/client')
const { createColorMeReader, projectSale, projectProduct, colormeJstDate } = await import(new URL('../app/lib/phase2/client.ts', import.meta.url).href) as Client

const at = new Date('2026-12-12T06:00:00+09:00')
const shop = { id: 'PA01330949', tax_type: 'excluded', tax: 10, tax_rounding_method: 'round_down', reduce_tax_rate: 8 }
function products(count: number) { return Array.from({ length: count }, (_, index) => ({ id: index + 1, name: `product-${index + 1}` })) }
type Mutator = (body: Record<string, unknown>, url: URL, calls: number) => Record<string, unknown> | Response
function mockSource(count = 51, mutate?: Mutator) {
  const calls: { url: URL; method?: string; authorization: string | null }[] = []
  const source = products(count)
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    calls.push({ url, method: init?.method, authorization: headers.get('authorization') })
    let body: Record<string, unknown>
    if (url.pathname === '/v1/shop.json') body = { shop }
    else {
      const kind = url.pathname === '/v1/products.json' ? 'products' : 'sales'
      const limit = Number(url.searchParams.get('limit'))
      const offset = Number(url.searchParams.get('offset'))
      body = { meta: { total: kind === 'products' ? count : 0, offset, limit }, [kind]: kind === 'products' ? source.slice(offset, offset + limit) : [] }
    }
    const changed = mutate?.(body, url, calls.length) ?? body
    return changed instanceof Response ? changed : Response.json(changed)
  }
  return { fetchImpl, calls }
}
async function collect(mock: ReturnType<typeof mockSource>) {
  return createColorMeReader({ fetchImpl: mock.fetchImpl, minimumIntervalMs: 0, wait: async () => {} }).collect({ productToken: 'products-test-only', salesToken: 'sales-test-only', at })
}

test('all pages match total and offsets; source calls are GET and use separate credentials', async () => {
  const mock = mockSource(51)
  const result = await collect(mock)
  assert.equal(result.products.length, 51)
  assert.equal(result.acquisition.productPages, 2)
  assert.equal(result.acquisition.productTotal, 51)
  assert.equal(result.acquisition.salePages, 1)
  assert.equal(result.acquisition.saleTotal, 0)
  assert.ok(mock.calls.every(call => call.method === 'GET' && call.url.origin === 'https://api.shop-pro.jp'))
  const productCalls = mock.calls.filter(call => call.url.pathname === '/v1/products.json')
  assert.deepEqual(productCalls.map(call => call.url.searchParams.get('offset')), ['0', '50'])
  assert.ok(productCalls.every(call => call.authorization === 'Bearer products-test-only'))
  const salesCall = mock.calls.find(call => call.url.pathname === '/v1/sales.json')!
  assert.equal(salesCall.authorization, 'Bearer sales-test-only')
  assert.equal(salesCall.url.searchParams.get('after'), '2026-12-05 06:00:00')
  assert.equal(salesCall.url.searchParams.get('before'), '2026-12-12 06:00:00')
  assert.equal(productCalls[0].url.searchParams.get('make_date_max'), '2026-12-12 06:00:00')
  assert.ok(!salesCall.url.search.includes('customer'))
})

test('matching page counts do not hide duplicate product IDs', async () => {
  const mock = mockSource(51, (body, url) => url.pathname === '/v1/products.json' && url.searchParams.get('offset') === '50' ? { ...body, products: [{ id: 1 }] } : body)
  await assert.rejects(collect(mock), { message: 'duplicate_source_id' })
})

test('a total that changes during acquisition rejects the complete candidate', async () => {
  const mock = mockSource(51, (body, url) => url.pathname === '/v1/products.json' && url.searchParams.get('offset') === '50' ? { ...body, meta: { total: 52, limit: 50, offset: 50 } } : body)
  await assert.rejects(collect(mock), { message: 'source_changed_during_read' })
})

test('short pages and wrong offsets never count as pagination success', async () => {
  await assert.rejects(collect(mockSource(51, (body, url) => url.pathname === '/v1/products.json' ? { ...body, products: [] } : body)), { message: 'page_incomplete' })
  await assert.rejects(collect(mockSource(51, (body, url) => url.pathname === '/v1/products.json' ? { ...body, meta: { total: 51, limit: 50, offset: 1 } } : body)), { message: 'pagination_offset_mismatch' })
})

test('wrong shop is detected before any product or sales pages are read', async () => {
  const mock = mockSource(1, (body, url, calls) => url.pathname === '/v1/shop.json' && calls === 2 ? { shop: { ...shop, id: 'PA_WRONG' } } : body)
  await assert.rejects(collect(mock), { message: 'shop_account_mismatch' })
  assert.equal(mock.calls.length, 2)
})

test('sales are projected before retention; customization and customer PII are discarded', () => {
  const result = projectSale({ id: 12, make_date: 1797030000, canceled: false,
    customer: { name: 'PRIVATE_CUSTOMER', mail: 'private@example.test' }, sale_deliveries: [{ address: 'PRIVATE_ADDRESS' }],
    details: [{ id: 120, product_id: 1, product_num: 2, price_with_tax: 1100, customizations: [{ value: 'PRIVATE_ENGRAVING' }], product_name: 'omit' }],
    segment: { id: 12, parent_sale_id: null, splitted: false, secret: 'PRIVATE_SEGMENT' },
  })
  const text = JSON.stringify(result)
  assert.ok(!text.includes('PRIVATE_'))
  assert.deepEqual((result.details as unknown[])[0], { id: 120, product_id: 1, product_num: 2, price_with_tax: 1100 })
})

test('nested sales details and segment identity survive recursive upstream field filtering', async () => {
  function filterFields(value: unknown, allowed: Set<string>): unknown {
    if (Array.isArray(value)) return value.map(item => filterFields(item, allowed))
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).filter(([key]) => allowed.has(key)).map(([key, item]) => [key, filterFields(item, allowed)]))
  }
  const mock = mockSource(1, (body, url) => {
    const allowed = new Set((url.searchParams.get('fields') ?? '').split(','))
    if (url.pathname === '/v1/sales.json') return {
      meta: { total: 1, limit: 100, offset: 0 },
      sales: filterFields([{ id: 12, make_date: 1797030000, canceled: false,
        details: [{ id: 120, product_id: 1, product_num: 2, price_with_tax: 1200, customizations: [{ value: 'PRIVATE_NAME' }] }],
        segment: { id: 0, parent_sale_id: 12, splitted: false }, customer: { name: 'PRIVATE_CUSTOMER' },
      }], allowed),
    }
    return body
  })
  const result = await collect(mock)
  assert.deepEqual(result.sales[0].details, [{ id: 120, product_id: 1, product_num: 2, price_with_tax: 1200 }])
  assert.deepEqual(result.sales[0].segment, { id: 0, parent_sale_id: 12, splitted: false })
  assert.ok(!JSON.stringify(result).includes('PRIVATE_'))
})

test('product projections discard cost, internal notes and HTML', () => {
  const result = projectProduct({ id: 1, name: 'Public name', cost: 'PRIVATE_COST', memo: 'PRIVATE_MEMO', expl: 'PRIVATE_HTML', variants: [{ id: 5, stocks: 1, option_price_including_tax: 100, cost: 'PRIVATE' }] })
  assert.ok(!JSON.stringify(result).includes('PRIVATE'))
  assert.equal((result.variants as Record<string, unknown>[])[0].id, 5)
})

test('authorization failures do not retry and do not expose upstream error bodies', async () => {
  const mock = mockSource(1, () => new Response('SECRET_TOKEN_OR_PII', { status: 403 }))
  await assert.rejects(collect(mock), { message: 'upstream_http_403' })
  assert.equal(mock.calls.length, 1)
})

test('429 retry is bounded and respects Retry-After', async () => {
  const delays: number[] = []
  let clock = 0
  const mock = mockSource(1, () => new Response('not logged', { status: 429, headers: { 'Retry-After': '2' } }))
  const reader = createColorMeReader({ fetchImpl: mock.fetchImpl, now: () => clock, wait: async ms => { delays.push(ms); clock += ms }, minimumIntervalMs: 0 })
  await assert.rejects(reader.collect({ productToken: 'test', salesToken: 'test', at }), { message: 'upstream_rate_limit' })
  assert.equal(mock.calls.length, 3)
  assert.deepEqual(delays, [2000, 2000])
})

test('collection budget aborts before a request that could exceed the deadline', async () => {
  const mock = mockSource(1)
  const reader = createColorMeReader({ fetchImpl: mock.fetchImpl, budgetMs: 1000 })
  await assert.rejects(reader.collect({ productToken: 'test', salesToken: 'test', at }), { message: 'acquisition_timeout' })
  assert.equal(mock.calls.length, 0)
})

test('a long Retry-After fails safely instead of retrying before the upstream permits it', async () => {
  const mock = mockSource(1, () => new Response('not logged', { status: 429, headers: { 'Retry-After': '600' } }))
  const reader = createColorMeReader({ fetchImpl: mock.fetchImpl, wait: async () => { assert.fail('must not wait beyond the run budget') }, minimumIntervalMs: 0 })
  await assert.rejects(reader.collect({ productToken: 'test', salesToken: 'test', at }), { message: 'upstream_rate_limit' })
  assert.equal(mock.calls.length, 1)
})

test('segment zero is retained as an explicit source identity without treating it as missing', async () => {
  const mock = mockSource(1, (body, url) => url.pathname === '/v1/sales.json' ? {
    meta: { total: 1, limit: 100, offset: 0 }, sales: [{ id: 55, segment: { id: 0, splitted: false }, make_date: 1, canceled: false, details: [] }],
  } : body)
  const result = await collect(mock)
  assert.equal(result.acquisition.saleTotal, 1)
  assert.deepEqual(result.sales[0].segment, { id: 0, splitted: false })
})

test('JST boundaries do not depend on host timezone', () => {
  assert.equal(colormeJstDate(new Date('2026-12-11T21:00:00Z')), '2026-12-12 06:00:00')
})
