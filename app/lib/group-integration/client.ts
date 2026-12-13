/** Read-only ColorMe transport and collection. No DB, writes, schedules or run locks. */
// @ts-expect-error Native Node TypeScript tests require the explicit .ts extension.
import { BRAND_MAPPINGS, GROUP_INTEGRATION_ACCOUNT_ID, GROUP_PRODUCT_FIELDS, GROUP_VARIANT_FIELDS } from './config.ts'
import type { GroupIntegrationPlanInput } from './engine'

export type GroupProductRow = Record<string, unknown>
export const GROUP_PAGE_SIZE = 50
export const GROUP_PAGE_BUDGET_MS = 55_000
const REQUEST_TIMEOUT_MS = 10_000
const MINIMUM_INTERVAL_MS = 1_000
const MAX_ATTEMPTS = 3
const MAX_PAGES_PER_SCOPE = 10_000
const API_ORIGIN = 'https://api.shop-pro.jp'
const BRAND_IDS = new Set<number>(BRAND_MAPPINGS.flatMap(mapping => [mapping.oldGroupId, mapping.newGroupId]))
/** Include nested keys too: projection still removes an unwanted top-level model_number. */
export const GROUP_REQUEST_FIELDS = [...new Set<string>([...GROUP_PRODUCT_FIELDS, ...GROUP_VARIANT_FIELDS])] as readonly string[]
const SAFE_ERROR_CODES = new Set([
  'credential_missing', 'invalid_product_id', 'invalid_id_list', 'duplicate_source_id',
  'product_field_missing', 'product_field_invalid', 'invalid_page_request', 'unauthorized_group',
  'invalid_hydration_size', 'product_format', 'variant_format', 'duplicate_variant_id',
  'pagination_meta_missing', 'pagination_total_invalid', 'pagination_offset_invalid',
  'pagination_offset_mismatch', 'pagination_limit_invalid', 'pagination_limit_mismatch',
  'page_out_of_range', 'page_guard', 'page_incomplete', 'hydration_scope_mismatch',
  'page_format', 'page_reader_format', 'page_scope_mismatch', 'shop_account_mismatch', 'request_count_invalid',
  'page_timeout', 'upstream_network', 'upstream_rate_limit', 'upstream_unavailable',
  'upstream_json', 'upstream_format', 'shop_format', 'reader_busy', 'page_read_failed',
  'invalid_collection_time', 'page_reader_failed', 'progress_callback_failed',
  'source_changed_during_read', 'total_mismatch', 'snapshot_group_mismatch', 'clock_failed', 'wait_failed',
])

export class GroupReadError extends Error {
  readonly code: string
  constructor(code: string) {
    const safe = SAFE_ERROR_CODES.has(code) || /^upstream_http_[1-5][0-9]{2}$/.test(code) ? code : 'page_reader_failed'
    super(safe); this.name = 'GroupReadError'; this.code = safe
  }
}

export type GroupPageRequest =
  | { kind: 'shop' }
  | { kind: 'public_ids'; offset: number }
  | { kind: 'brand_ids'; groupId: number; offset: number }
  | { kind: 'products_by_ids'; ids: readonly number[] }

export type GroupPageMeta = { total: number; offset: number; limit: 50 }
type PageBase = { accountId: string; httpRequests: number }
export type GroupPageResult =
  | (PageBase & { kind: 'shop' })
  | (PageBase & { kind: 'public_ids'; meta: GroupPageMeta; productIds: number[] })
  | (PageBase & { kind: 'brand_ids'; groupId: number; meta: GroupPageMeta; productIds: number[] })
  | (PageBase & { kind: 'products_by_ids'; meta: GroupPageMeta; products: GroupProductRow[] })

export type GroupPageReader = (request: GroupPageRequest) => Promise<GroupPageResult>
type ReaderOptions = {
  token: string
  fetchImpl?: typeof fetch
  now?: () => number
  wait?: (milliseconds: number) => Promise<void>
}

function timing(options: Pick<ReaderOptions, 'now' | 'wait'>) {
  const clock = options.now ?? Date.now
  const pause = options.wait ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)))
  return {
    now(): number {
      try {
        const value = clock()
        if (!Number.isFinite(value)) return fail('clock_failed')
        return value
      } catch { return fail('clock_failed') }
    },
    async wait(milliseconds: number): Promise<void> {
      try { await pause(milliseconds) } catch { return fail('wait_failed') }
    },
  }
}

function fail(code: string): never { throw new GroupReadError(code) }
function object(value: unknown, code: string): GroupProductRow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(code)
  return value as GroupProductRow
}
function integer(value: unknown, code: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) return fail(code)
  return value
}
function productId(value: unknown): number { return integer(value, 'invalid_product_id', 1) }
function idList(value: unknown): number[] {
  if (!Array.isArray(value)) return fail('invalid_id_list')
  const result = value.map(productId)
  if (new Set(result).size !== result.length) return fail('duplicate_source_id')
  return result
}
function required(source: GroupProductRow, key: string): unknown {
  if (!Object.hasOwn(source, key) || source[key] === undefined) return fail('product_field_missing')
  return source[key]
}
function nullableInteger(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return fail('product_field_invalid')
  return value
}
function publicationDate(value: unknown): number | null {
  const result = nullableInteger(value)
  if (result !== null && (result < 0 || result > 253402300799)) return fail('product_field_invalid')
  return result
}
function exactRequestKeys(source: GroupProductRow, keys: readonly string[]): void {
  if (Object.keys(source).length !== keys.length || Object.keys(source).some(key => !keys.includes(key))) fail('invalid_page_request')
}

/** A route can use this on its JSON body; arbitrary URLs, methods and fields are rejected. */
export function parseGroupPageRequest(value: unknown): GroupPageRequest {
  const input = object(value, 'invalid_page_request')
  if (input.kind === 'shop') {
    exactRequestKeys(input, ['kind'])
    return { kind: 'shop' }
  }
  if (input.kind === 'public_ids' || input.kind === 'brand_ids') {
    exactRequestKeys(input, input.kind === 'public_ids' ? ['kind', 'offset'] : ['kind', 'groupId', 'offset'])
    const offset = integer(input.offset, 'invalid_page_request')
    if (offset % GROUP_PAGE_SIZE !== 0) return fail('invalid_page_request')
    if (input.kind === 'public_ids') return { kind: 'public_ids', offset }
    const groupId = integer(input.groupId, 'invalid_page_request', 1)
    if (!BRAND_IDS.has(groupId)) return fail('unauthorized_group')
    return { kind: 'brand_ids', groupId, offset }
  }
  if (input.kind === 'products_by_ids') {
    exactRequestKeys(input, ['kind', 'ids'])
    const ids = idList(input.ids)
    if (ids.length === 0 || ids.length > GROUP_PAGE_SIZE) return fail('invalid_hydration_size')
    return { kind: 'products_by_ids', ids }
  }
  return fail('invalid_page_request')
}

/** Never retain descriptions, image arrays, costs, customer data or variant internals. */
export function projectGroupProduct(value: unknown): GroupProductRow {
  const source = object(value, 'product_format')
  const id = productId(required(source, 'id'))
  const groupIds = idList(required(source, 'group_ids'))
  const state = required(source, 'display_state')
  const name = required(source, 'name')
  const unlisted = required(source, 'unlisted')
  const managed = required(source, 'stock_managed')
  if (typeof state !== 'string' || !['showing', 'hidden', 'showing_for_members', 'sale_for_members'].includes(state)) return fail('product_field_invalid')
  if (typeof name !== 'string' || !name.trim() || typeof unlisted !== 'boolean' || typeof managed !== 'boolean') return fail('product_field_invalid')
  const gross = nullableInteger(required(source, 'sales_price_including_tax'))
  if (gross === null) return fail('product_field_invalid')
  const variantInput = required(source, 'variants')
  if (!Array.isArray(variantInput)) return fail('variant_format')
  const seen = new Set<number>()
  const variants = variantInput.map(value => {
    const variant = object(value, 'variant_format')
    const variantId = productId(required(variant, 'id'))
    if (seen.has(variantId)) return fail('duplicate_variant_id')
    seen.add(variantId)
    const model = required(variant, 'model_number')
    if (model !== null && typeof model !== 'string') return fail('product_field_invalid')
    return { id: variantId, model_number: model, stocks: nullableInteger(required(variant, 'stocks')) }
  })
  return {
    id, group_ids: groupIds, display_state: state, unlisted,
    sales_price: nullableInteger(required(source, 'sales_price')), sales_price_including_tax: gross,
    price: nullableInteger(required(source, 'price')), members_price: nullableInteger(required(source, 'members_price')),
    stocks: nullableInteger(required(source, 'stocks')), stock_managed: managed,
    sale_start_date: publicationDate(required(source, 'sale_start_date')),
    sale_end_date: publicationDate(required(source, 'sale_end_date')), variants, name,
  }
}

function pageMeta(value: unknown, offset: number): GroupPageMeta {
  const source = object(value, 'pagination_meta_missing')
  const total = integer(source.total, 'pagination_total_invalid')
  if (integer(source.offset, 'pagination_offset_invalid') !== offset) return fail('pagination_offset_mismatch')
  if (integer(source.limit, 'pagination_limit_invalid') !== GROUP_PAGE_SIZE) return fail('pagination_limit_mismatch')
  if (offset > 0 && offset >= total) return fail('page_out_of_range')
  if (Math.ceil(total / GROUP_PAGE_SIZE) > MAX_PAGES_PER_SCOPE) return fail('page_guard')
  return { total, offset, limit: GROUP_PAGE_SIZE }
}
function pageLength(length: number, meta: GroupPageMeta): void {
  if (length !== Math.min(GROUP_PAGE_SIZE, Math.max(0, meta.total - meta.offset))) fail('page_incomplete')
}
function exactHydration(products: readonly GroupProductRow[], expected: readonly number[], meta: GroupPageMeta): void {
  const actual = products.map(product => productId(product.id))
  const expectedSet = new Set(expected)
  if (new Set(actual).size !== actual.length) return fail('duplicate_source_id')
  if (meta.total !== expected.length || actual.length !== expected.length || actual.some(id => !expectedSet.has(id))) fail('hydration_scope_mismatch')
}

/** Validate a normalized page again at the remote-reader boundary, retaining only safe fields. */
function normalizedPage(request: GroupPageRequest, value: unknown): GroupPageResult {
  const source = object(value, 'page_reader_format')
  if (source.kind !== request.kind) return fail('page_scope_mismatch')
  if (source.accountId !== GROUP_INTEGRATION_ACCOUNT_ID) return fail('shop_account_mismatch')
  const base = { accountId: GROUP_INTEGRATION_ACCOUNT_ID, httpRequests: integer(source.httpRequests, 'request_count_invalid', 1) }
  if (request.kind === 'shop') return { ...base, kind: 'shop' }
  const meta = pageMeta(source.meta, request.kind === 'products_by_ids' ? 0 : request.offset)
  if (request.kind === 'products_by_ids') {
    if (!Array.isArray(source.products)) return fail('page_format')
    const products = source.products.map(projectGroupProduct)
    pageLength(products.length, meta)
    exactHydration(products, request.ids, meta)
    return { ...base, kind: request.kind, meta, products }
  }
  const productIds = idList(source.productIds)
  pageLength(productIds.length, meta)
  if (request.kind === 'brand_ids') {
    if (source.groupId !== request.groupId) return fail('page_scope_mismatch')
    return { ...base, kind: request.kind, groupId: request.groupId, meta, productIds }
  }
  return { ...base, kind: request.kind, meta, productIds }
}

/**
 * One bounded page operation. A new instance first verifies its credential's shop.
 * Reuse it in a CLI; an HTTP route may create one per request. Do not collect here.
 */
export function createGroupPageReader(options: ReaderOptions): { readPage: GroupPageReader } {
  if (typeof options.token !== 'string' || !options.token || /\s/.test(options.token)) return fail('credential_missing')
  const token = options.token
  const request = options.fetchImpl ?? fetch
  const { now, wait } = timing(options)
  let nextRequestAt = 0
  let verifiedAccount = false
  let inFlight = false
  let requests = 0

  async function read(path: '/v1/shop.json' | '/v1/products.json', query: Record<string, string | number>, deadline: number): Promise<GroupProductRow> {
    const url = new URL(path, API_ORIGIN)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value))
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const delay = Math.max(0, nextRequestAt - now())
      if (now() + delay + REQUEST_TIMEOUT_MS > deadline) return fail('page_timeout')
      if (delay > 0) await wait(delay)
      if (now() + REQUEST_TIMEOUT_MS > deadline) return fail('page_timeout')
      nextRequestAt = now() + MINIMUM_INTERVAL_MS
      let response: Response
      requests++
      try {
        response = await request(url, {
          method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
      } catch {
        if (attempt === MAX_ATTEMPTS - 1) return fail('upstream_network')
        nextRequestAt = Math.max(nextRequestAt, now() + (attempt + 1) * 2000)
        continue
      }
      if (now() >= deadline) { await response.body?.cancel(); return fail('page_timeout') }
      if (response.status === 429 || response.status >= 500) {
        const retryAfter = response.headers.get('retry-after')
        const retryDate = retryAfter ? Date.parse(retryAfter) : NaN
        const retryMs = retryAfter && /^[0-9]+$/.test(retryAfter) ? Number(retryAfter) * 1000
          : Number.isFinite(retryDate) ? Math.max(0, retryDate - now()) : (attempt + 1) * 2000
        nextRequestAt = Math.max(nextRequestAt, now() + retryMs)
        await response.body?.cancel()
        if (attempt === MAX_ATTEMPTS - 1 || nextRequestAt + REQUEST_TIMEOUT_MS > deadline) return fail(response.status === 429 ? 'upstream_rate_limit' : 'upstream_unavailable')
        continue
      }
      if (!response.ok) { await response.body?.cancel(); return fail(`upstream_http_${response.status}`) }
      let body: unknown
      try { body = await response.json() } catch { return fail('upstream_json') }
      if (now() >= deadline) return fail('page_timeout')
      return object(body, 'upstream_format')
    }
    return fail('upstream_unavailable')
  }
  async function verifyAccount(deadline: number): Promise<void> {
    verifiedAccount = false
    const shop = object((await read('/v1/shop.json', { fields: 'id' }, deadline)).shop, 'shop_format')
    if (shop.id !== GROUP_INTEGRATION_ACCOUNT_ID) return fail('shop_account_mismatch')
    verifiedAccount = true
  }

  return {
    async readPage(input: GroupPageRequest): Promise<GroupPageResult> {
      const page = parseGroupPageRequest(input)
      if (inFlight) return fail('reader_busy')
      inFlight = true
      const deadline = now() + GROUP_PAGE_BUDGET_MS
      const before = requests
      try {
        if (page.kind === 'shop' || !verifiedAccount) await verifyAccount(deadline)
        if (page.kind === 'shop') return { kind: 'shop', accountId: GROUP_INTEGRATION_ACCOUNT_ID, httpRequests: requests - before }
        const query: Record<string, string | number> = { limit: GROUP_PAGE_SIZE, offset: page.kind === 'products_by_ids' ? 0 : page.offset }
        if (page.kind === 'public_ids') Object.assign(query, { display_state: 'showing', fields: 'id' })
        if (page.kind === 'brand_ids') Object.assign(query, { group_ids: page.groupId, include_unlisted: 'true', fields: 'id' })
        if (page.kind === 'products_by_ids') Object.assign(query, { ids: page.ids.join(','), include_unlisted: 'true', fields: GROUP_REQUEST_FIELDS.join(',') })
        const raw = await read('/v1/products.json', query, deadline)
        const meta = pageMeta(raw.meta, query.offset as number)
        if (!Array.isArray(raw.products)) return fail('page_format')
        pageLength(raw.products.length, meta)
        const base = { accountId: GROUP_INTEGRATION_ACCOUNT_ID, httpRequests: requests - before, meta }
        if (page.kind === 'products_by_ids') {
          const products = raw.products.map(projectGroupProduct)
          exactHydration(products, page.ids, meta)
          return { ...base, kind: page.kind, products }
        }
        // Group-filtered group_ids may be incomplete. Nothing except id is retained.
        const productIds = idList(raw.products.map(value => object(value, 'product_format').id))
        return page.kind === 'brand_ids'
          ? { ...base, kind: page.kind, groupId: page.groupId, productIds }
          : { ...base, kind: page.kind, productIds }
      } catch (error) {
        if (error instanceof GroupReadError) throw new GroupReadError(error.code)
        return fail('page_read_failed')
      } finally { inFlight = false }
    },
  }
}

export type GroupCollectionProgress = {
  stage: GroupPageRequest['kind']; pageCalls: number; httpRequests: number
  groupId?: number; offset?: number; total?: number; collected?: number
}
export type GroupCollection = GroupIntegrationPlanInput & {
  now: string
  acquisition: {
    complete: true; accountId: string; evaluatedAt: string; pageCalls: number; httpRequests: number
    publicTotal: number; publicPages: number; brandPages: number; hydrationPages: number; hydratedTotal: number
    brandTotals: Record<string, number>
  }
}
type CollectionOptions = {
  readPage: GroupPageReader
  at: Date | string
  now?: () => number
  wait?: (milliseconds: number) => Promise<void>
  onProgress?: (progress: GroupCollectionProgress) => void | Promise<void>
}

/**
 * External CLI/durable-worker driver, not a single Vercel request. The supplied
 * reader may call a private one-page endpoint. It never starts or finishes a run.
 */
export async function collectGroupIntegration(options: CollectionOptions): Promise<GroupCollection> {
  if (!(options.at instanceof Date) && (typeof options.at !== 'string' || !/(Z|[+-][0-9]{2}:[0-9]{2})$/.test(options.at))) return fail('invalid_collection_time')
  const date = options.at instanceof Date ? options.at : new Date(options.at)
  if (!Number.isFinite(date.getTime())) return fail('invalid_collection_time')
  const evaluatedAt = date.toISOString()
  const { now, wait } = timing(options)
  let lastPageFinished: number | undefined
  let pageCalls = 0, httpRequests = 0, publicPages = 0, brandPages = 0, hydrationPages = 0

  async function page(request: GroupPageRequest): Promise<GroupPageResult> {
    // A new server-side reader has no knowledge of the preceding HTTP request.
    // Space calls after completion so even separately hosted readers stay polite.
    if (lastPageFinished !== undefined) {
      const delay = Math.max(0, lastPageFinished + MINIMUM_INTERVAL_MS - now())
      if (delay > 0) await wait(delay)
    }
    let result: unknown
    try { result = await options.readPage(request) } catch (error) {
      if (error instanceof GroupReadError) throw new GroupReadError(error.code)
      return fail('page_reader_failed')
    } finally { lastPageFinished = now() }
    const verified = normalizedPage(request, result)
    pageCalls++
    httpRequests += verified.httpRequests
    if (!Number.isSafeInteger(httpRequests)) return fail('request_count_invalid')
    return verified
  }
  async function progress(value: Omit<GroupCollectionProgress, 'pageCalls' | 'httpRequests'>): Promise<void> {
    try { await options.onProgress?.({ ...value, pageCalls, httpRequests }) } catch { return fail('progress_callback_failed') }
  }
  async function allIds(kind: 'public_ids' | 'brand_ids', groupId?: number): Promise<number[]> {
    const result: number[] = []
    const seen = new Set<number>()
    let total: number | undefined
    for (let offset = 0, pages = 0; ; offset += GROUP_PAGE_SIZE, pages++) {
      if (pages >= MAX_PAGES_PER_SCOPE) return fail('page_guard')
      const request: GroupPageRequest = kind === 'public_ids' ? { kind, offset } : { kind, groupId: groupId!, offset }
      const response = await page(request)
      if (response.kind !== 'public_ids' && response.kind !== 'brand_ids') return fail('page_scope_mismatch')
      if (total === undefined) total = response.meta.total
      if (response.meta.total !== total) return fail('source_changed_during_read')
      for (const id of response.productIds) {
        if (seen.has(id)) return fail('duplicate_source_id')
        seen.add(id); result.push(id)
      }
      if (kind === 'public_ids') publicPages++; else brandPages++
      await progress({ stage: kind, ...(groupId === undefined ? {} : { groupId }), offset, total, collected: result.length })
      if (result.length === total) return result
      if (result.length > total) return fail('total_mismatch')
    }
  }

  await page({ kind: 'shop' })
  await progress({ stage: 'shop' })
  const publicProductIds = await allIds('public_ids')
  const union = new Set(publicProductIds)
  const brandGroupMembers: Record<string, number[]> = {}
  const brandTotals: Record<string, number> = {}
  for (const groupId of BRAND_IDS) {
    const ids = await allIds('brand_ids', groupId)
    brandGroupMembers[String(groupId)] = ids
    brandTotals[String(groupId)] = ids.length
    ids.forEach(id => union.add(id))
  }
  const unionIds = [...union].sort((left, right) => left - right)
  const products: GroupProductRow[] = []
  const seenProducts = new Set<number>()
  for (let index = 0; index < unionIds.length; index += GROUP_PAGE_SIZE) {
    const ids = unionIds.slice(index, index + GROUP_PAGE_SIZE)
    const response = await page({ kind: 'products_by_ids', ids })
    if (response.kind !== 'products_by_ids') return fail('page_scope_mismatch')
    for (const product of response.products) {
      const id = productId(product.id)
      if (!union.has(id)) return fail('hydration_scope_mismatch')
      if (seenProducts.has(id)) return fail('duplicate_source_id')
      seenProducts.add(id); products.push(product)
    }
    hydrationPages++
    await progress({ stage: 'products_by_ids', offset: index, total: unionIds.length, collected: products.length })
  }
  if (seenProducts.size !== union.size) return fail('hydration_scope_mismatch')
  // Cross-check filtered ID sets against the canonical, unfiltered ids= snapshots.
  for (const groupId of BRAND_IDS) {
    const expected = new Set(brandGroupMembers[String(groupId)])
    const actual = products.filter(product => (product.group_ids as number[]).includes(groupId)).map(product => product.id as number)
    if (actual.length !== expected.size || actual.some(id => !expected.has(id))) return fail('snapshot_group_mismatch')
  }
  products.sort((left, right) => (left.id as number) - (right.id as number))
  return {
    products, publicProductIds, brandGroupMembers, now: evaluatedAt,
    acquisition: {
      complete: true, accountId: GROUP_INTEGRATION_ACCOUNT_ID, evaluatedAt, pageCalls, httpRequests,
      publicTotal: publicProductIds.length, publicPages, brandPages, hydrationPages, hydratedTotal: products.length, brandTotals,
    },
  }
}
