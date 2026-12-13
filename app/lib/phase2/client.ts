// Server-side only. Never return or persist raw ColorMe sales responses.
export type Row = Record<string, unknown>
export class ColorMeReadError extends Error {
  readonly code: string
  constructor(code: string) { super(code); this.name = 'ColorMeReadError'; this.code = code }
}

export const PRODUCT_FIELDS = [
  'id', 'name', 'display_state', 'unlisted', 'category', 'group_ids',
  'stocks', 'stock_managed', 'options', 'variants', 'min_num', 'max_num',
  'sale_start_date', 'sale_end_date', 'sales_price', 'sales_price_including_tax',
  'price', 'tax_reduced', 'image_url', 'make_date', 'update_date',
] as const
export const SALES_FIELDS = ['id', 'make_date', 'canceled', 'details', 'segment'] as const
const DETAIL_FIELDS = ['id', 'product_id', 'product_num', 'price_with_tax'] as const
const VARIANT_FIELDS = ['id', 'product_id', 'option1_value', 'option2_value', 'stocks', 'option_price_including_tax'] as const
const SEGMENT_FIELDS = ['id', 'parent_sale_id', 'splitted'] as const
// Request nested sales field names as well: the API may filter inside nested objects.
// Keep the retained projection separate so extra upstream fields are never persisted.
const SALES_QUERY_FIELDS = [...new Set<string>([...SALES_FIELDS, ...DETAIL_FIELDS, ...SEGMENT_FIELDS])]
const API_ORIGIN = 'https://api.shop-pro.jp'

function row(value: unknown, code: string): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ColorMeReadError(code)
  return value as Row
}
function pick(source: Row, keys: readonly string[]): Row {
  return Object.fromEntries(keys.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]))
}
function integer(value: unknown, code: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ColorMeReadError(code)
  return value
}
function id(value: unknown): string {
  const text = String(value ?? '')
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) <= 0) throw new ColorMeReadError('invalid_id')
  return text
}

export function projectProduct(input: unknown): Row {
  const source = row(input, 'product_format')
  const product = pick(source, PRODUCT_FIELDS)
  // API fields are a first filter, not a reason to retain unrelated upstream data.
  if (Array.isArray(source.variants)) product.variants = source.variants.map(value => pick(row(value, 'variant_format'), VARIANT_FIELDS))
  return product
}
export function projectSale(input: unknown): Row {
  const source = row(input, 'sale_format')
  const sale = pick(source, SALES_FIELDS)
  if (!Array.isArray(source.details)) throw new ColorMeReadError('sale_details_missing')
  sale.details = source.details.map(value => pick(row(value, 'sale_detail_format'), DETAIL_FIELDS))
  if (source.segment && typeof source.segment === 'object') sale.segment = pick(row(source.segment, 'segment_format'), SEGMENT_FIELDS)
  // customer, addresses, contact information, notes and customizations never leave this projection.
  return sale
}

export function colormeJstDate(date: Date): string {
  if (!Number.isFinite(date.getTime())) throw new ColorMeReadError('invalid_date')
  return new Date(date.getTime() + 9 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')
}

type ReaderOptions = {
  fetchImpl?: typeof fetch
  now?: () => number
  wait?: (ms: number) => Promise<void>
  minimumIntervalMs?: number
  budgetMs?: number
}
export function createColorMeReader(options: ReaderOptions = {}) {
  const request = options.fetchImpl ?? fetch
  const now = options.now ?? Date.now
  const wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const minimumIntervalMs = options.minimumIntervalMs ?? 1000
  const deadline = now() + (options.budgetMs ?? 240_000)
  let nextRequestAt = 0
  let requestCount = 0

  async function read(path: '/v1/products.json' | '/v1/sales.json' | '/v1/shop.json', token: string, query: Record<string, string | number> = {}): Promise<Row> {
    if (!token) throw new ColorMeReadError('credential_missing')
    const url = new URL(path, API_ORIGIN)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value))
    for (let attempt = 0; attempt < 3; attempt++) {
      const delay = Math.max(0, nextRequestAt - now())
      if (now() + delay + 15_000 > deadline) throw new ColorMeReadError('acquisition_timeout')
      if (delay) await wait(delay)
      nextRequestAt = now() + minimumIntervalMs
      let response: Response
      requestCount++
      try {
        response = await request(url, {
          method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
        })
      } catch {
        if (attempt === 2) throw new ColorMeReadError('upstream_network')
        nextRequestAt = Math.max(nextRequestAt, now() + (attempt + 1) * 2000)
        continue
      }
      if (response.status === 429 || response.status >= 500) {
        if (attempt === 2) throw new ColorMeReadError(response.status === 429 ? 'upstream_rate_limit' : 'upstream_unavailable')
        const retryAfter = response.headers.get('retry-after')
        const retryDate = retryAfter ? Date.parse(retryAfter) : NaN
        const retryMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000
          : Number.isFinite(retryDate) ? Math.max(0, retryDate - now()) : (attempt + 1) * 3000
        if (now() + retryMs + 15_000 > deadline) { await response.body?.cancel(); throw new ColorMeReadError('upstream_rate_limit') }
        nextRequestAt = Math.max(nextRequestAt, now() + retryMs)
        await response.body?.cancel()
        continue
      }
      if (!response.ok) { await response.body?.cancel(); throw new ColorMeReadError(`upstream_http_${response.status}`) }
      let body: unknown
      try { body = await response.json() } catch { throw new ColorMeReadError('upstream_json') }
      return row(body, 'upstream_format')
    }
    throw new ColorMeReadError('upstream_unavailable')
  }

  async function allPages(kind: 'products' | 'sales', token: string, query: Record<string, string | number>): Promise<{ items: Row[]; total: number; pages: number }> {
    const limit = kind === 'products' ? 50 : 100
    const items: Row[] = []
    const seen = new Set<string>()
    let expectedTotal: number | null = null
    let pages = 0
    for (let offset = 0; ; offset += limit) {
      if (pages >= 500) throw new ColorMeReadError('page_guard')
      const result = await read(`/v1/${kind}.json`, token, { ...query, limit, offset })
      const meta = row(result.meta, 'pagination_meta_missing')
      const total = integer(meta.total, 'pagination_total_invalid')
      if (integer(meta.offset, 'pagination_offset_invalid') !== offset) throw new ColorMeReadError('pagination_offset_mismatch')
      if (integer(meta.limit, 'pagination_limit_invalid') !== limit) throw new ColorMeReadError('pagination_limit_mismatch')
      if (expectedTotal === null) expectedTotal = total
      if (total !== expectedTotal) throw new ColorMeReadError('source_changed_during_read')
      const page = result[kind]
      if (!Array.isArray(page)) throw new ColorMeReadError('page_format')
      const expectedLength = Math.min(limit, Math.max(0, expectedTotal - offset))
      if (page.length !== expectedLength) throw new ColorMeReadError('page_incomplete')
      for (const input of page) {
        const item = kind === 'products' ? projectProduct(input) : projectSale(input)
        const baseId = id(item.id)
        const segment = item.segment && typeof item.segment === 'object' ? item.segment as Row : null
        const segmentId = segment?.id != null ? String(segment.id) : null
        if (segmentId !== null && (!/^\d+$/.test(segmentId) || !Number.isSafeInteger(Number(segmentId)))) throw new ColorMeReadError('segment_id_invalid')
        const key = kind === 'sales' && segmentId !== null ? `${baseId}:${segmentId}` : baseId
        if (seen.has(key)) throw new ColorMeReadError('duplicate_source_id')
        seen.add(key)
        items.push(item)
      }
      pages++
      if (items.length === expectedTotal) break
    }
    if (expectedTotal === null || items.length !== expectedTotal) throw new ColorMeReadError('total_mismatch')
    return { items, total: expectedTotal, pages }
  }

  return {
    async collect({ productToken, salesToken, at, expectedAccountId = 'PA01330949' }: { productToken: string; salesToken: string; at: Date; expectedAccountId?: string }) {
      // Verify both existing credentials belong to the same approved shop before reading sales.
      const productShop = row((await read('/v1/shop.json', productToken)).shop, 'shop_format')
      const salesShop = row((await read('/v1/shop.json', salesToken)).shop, 'shop_format')
      if (productShop.id !== expectedAccountId || salesShop.id !== expectedAccountId) throw new ColorMeReadError('shop_account_mismatch')
      const shop = pick(productShop, ['tax_type', 'tax', 'tax_rounding_method', 'reduce_tax_rate'])
      const windowStart = new Date(at.getTime() - 7 * 24 * 3600_000)
      const products = await allPages('products', productToken, {
        display_state: 'showing', sort: '-make_date', make_date_max: colormeJstDate(at), fields: PRODUCT_FIELDS.join(','),
      })
      const sales = await allPages('sales', salesToken, {
        after: colormeJstDate(windowStart), before: colormeJstDate(at), fields: SALES_QUERY_FIELDS.join(','),
      })
      return {
        products: products.items, sales: sales.items, shop,
        acquisition: { accountId: expectedAccountId, productTotal: products.total, productPages: products.pages, saleTotal: sales.total, salePages: sales.pages,
          requests: requestCount, windowStart: windowStart.toISOString(), windowEnd: at.toISOString() },
      }
    },
  }
}
