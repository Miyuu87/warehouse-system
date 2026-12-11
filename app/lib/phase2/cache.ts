import { createHash, timingSafeEqual } from 'node:crypto'
import type { Phase2Card, Phase2Output, Phase2Payload } from './engine'

export const PHASE2_FILES = ['new.json', 'ranking.json', 'related.json'] as const
export const PHASE2_MINIMUM_ELIGIBLE_PRODUCTS = 1000
export const PHASE2_GROUP_NAMES = ['all', 'wear', 'goods', 'pre'] as const
export type Phase2File = typeof PHASE2_FILES[number]
export type Phase2Mode = 'validate' | 'publish'
export type Phase2Bundle = { new: Phase2Payload; ranking: Phase2Payload; related: Phase2Payload }
export type Phase2AcquisitionSummary = {
  productTotal: number; productPages: number; saleTotal: number; salePages: number; requests: number
}
export type Phase2RunSummary = Record<string, number>

/** Safe machine codes only. Never put upstream bodies or credentials in errors. */
export class Phase2CacheError extends Error {
  readonly code: string
  constructor(code: string) { super(code); this.name = 'Phase2CacheError'; this.code = code }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Phase2CacheError('invalid_snapshot')
  return value as Record<string, unknown>
}
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const keys = Object.keys(value)
  if (keys.length !== expected.length || keys.some(key => !expected.includes(key))) throw new Phase2CacheError('invalid_snapshot')
}
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Phase2CacheError('invalid_counts')
  return value
}
function instant(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) throw new Phase2CacheError('invalid_snapshot')
  const date = new Date(value)
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) throw new Phase2CacheError('invalid_snapshot')
  return value
}
function groupIds(values: readonly (number | string)[]): string[] {
  const result = values.map(value => String(value))
  if (result.length === 0 || new Set(result).size !== result.length || result.some(value => !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))) {
    throw new Phase2CacheError('invalid_group_configuration')
  }
  return result
}
function card(value: unknown): Phase2Card {
  const input = object(value)
  exactKeys(input, ['id', 'name', 'price', 'regularPrice', 'image', 'preorder'])
  if (typeof input.id !== 'string' || !/^[1-9]\d*$/.test(input.id) || !Number.isSafeInteger(Number(input.id))) throw new Phase2CacheError('invalid_snapshot')
  if (typeof input.name !== 'string' || !input.name.trim()) throw new Phase2CacheError('invalid_snapshot')
  const price = count(input.price)
  if (price === 0) throw new Phase2CacheError('invalid_snapshot')
  const regularPrice = input.regularPrice === null ? null : count(input.regularPrice)
  if (regularPrice !== null && regularPrice <= price) throw new Phase2CacheError('invalid_snapshot')
  if (typeof input.image !== 'string' || typeof input.preorder !== 'boolean') throw new Phase2CacheError('invalid_snapshot')
  let image: URL
  try { image = new URL(input.image) } catch { throw new Phase2CacheError('invalid_snapshot') }
  if (image.protocol !== 'https:' || image.username || image.password || !image.hostname) throw new Phase2CacheError('invalid_snapshot')
  return { id: input.id, name: input.name, price, regularPrice, image: input.image, preorder: input.preorder }
}
function payload(value: unknown, expectedAt: string, expectedGroups: readonly string[]): Phase2Payload {
  const input = object(value)
  exactKeys(input, ['version', 'updatedAt', 'groups'])
  if (input.version !== 1 || instant(input.updatedAt) !== expectedAt) throw new Phase2CacheError('invalid_snapshot')
  const groups = object(input.groups)
  exactKeys(groups, expectedGroups)
  const projected: Record<string, Phase2Card[]> = {}
  for (const key of expectedGroups) {
    const values = groups[key]
    if (!Array.isArray(values) || values.length > 12) throw new Phase2CacheError('invalid_snapshot')
    const cards = values.map(card)
    if (new Set(cards.map(item => item.id)).size !== cards.length) throw new Phase2CacheError('invalid_snapshot')
    projected[key] = cards
  }
  return { version: 1, updatedAt: expectedAt, groups: projected }
}

export function authorizePhase2Update(header: string | null, secret: string | undefined): 'authorized' | 'unauthorized' | 'disabled' {
  if (!secret || secret.length < 32 || secret.length > 4096 || /\s/.test(secret)) return 'disabled'
  const match = header && header.length <= 8192 ? /^Bearer ([^\s]+)$/i.exec(header) : null
  const candidate = match?.[1] ?? ''
  // Fixed-length digests avoid comparing differently sized buffers or secret-dependent prefixes.
  return timingSafeEqual(createHash('sha256').update(candidate).digest(), createHash('sha256').update(secret).digest()) ? 'authorized' : 'unauthorized'
}

export function parsePhase2UpdateMode(text: string): Phase2Mode {
  if (!text.trim()) return 'validate'
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new Phase2CacheError('invalid_request') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Phase2CacheError('invalid_request')
  const input = parsed as Record<string, unknown>
  if (Object.keys(input).some(key => key !== 'mode')) throw new Phase2CacheError('invalid_request')
  if (input.mode === undefined) return 'validate'
  if (input.mode !== 'validate' && input.mode !== 'publish') throw new Phase2CacheError('invalid_request')
  return input.mode
}

/** Validates and projects the complete three-file generation; no metadata is retained. */
export function validatePhase2Bundle(value: unknown, expectedAt: string, relatedGroupIds: readonly (number | string)[]): Phase2Bundle {
  const bundle = object(value)
  exactKeys(bundle, ['new', 'ranking', 'related'])
  const at = instant(expectedAt)
  const projected = {
    new: payload(bundle.new, at, PHASE2_GROUP_NAMES),
    ranking: payload(bundle.ranking, at, PHASE2_GROUP_NAMES),
    related: payload(bundle.related, at, groupIds(relatedGroupIds)),
  }
  // new.all is intentionally rendered by the native product list, not this feed.
  if (projected.new.groups.all.length !== 0) throw new Phase2CacheError('invalid_snapshot')
  return projected
}

export function validatePhase2Result(result: Phase2Output, expectedAt: string, relatedGroupIds: readonly (number | string)[]): Phase2Bundle {
  const eligible = count(result.stats.eligibleProductCount)
  if (eligible < PHASE2_MINIMUM_ELIGIBLE_PRODUCTS) throw new Phase2CacheError('eligible_product_count_below_minimum')
  if (count(result.stats.productInputCount) < eligible) throw new Phase2CacheError('invalid_counts')
  if (count(result.stats.saleInputCount) === 0) throw new Phase2CacheError('empty_sales')
  return validatePhase2Bundle({ new: result.new, ranking: result.ranking, related: result.related }, expectedAt, relatedGroupIds)
}

/** Only aggregate numeric counts may be written to the run history. */
export function summarizePhase2Run(result: Phase2Output, acquisition: Phase2AcquisitionSummary): Phase2RunSummary {
  if (count(acquisition.productTotal) !== count(result.stats.productInputCount) || count(acquisition.saleTotal) !== count(result.stats.saleInputCount)) throw new Phase2CacheError('total_mismatch')
  const summary: Phase2RunSummary = {
    productCount: result.stats.productInputCount,
    eligibleProductCount: result.stats.eligibleProductCount,
    excludedProductCount: result.stats.excludedProductCount,
    unclassifiedProductCount: result.stats.unclassifiedProductCount,
    regularPriceConfirmedCount: result.stats.regularPriceConfirmedCount,
    regularPriceUnconfirmedCount: result.stats.regularPriceUnconfirmedCount,
    saleCount: result.stats.saleInputCount,
    includedSaleCount: result.stats.includedSaleCount,
    canceledSaleCount: result.stats.canceledSaleCount,
    outsideWindowSaleCount: result.stats.outsideWindowSaleCount,
    detailCount: result.stats.detailInputCount,
    countedDetailCount: result.stats.countedDetailCount,
    freeDetailCount: result.stats.freeDetailCount,
    unmatchedProductDetailCount: result.stats.unmatchedProductDetailCount,
    productPages: acquisition.productPages,
    salePages: acquisition.salePages,
    requests: acquisition.requests,
    relatedGroupCount: Object.keys(result.related.groups).length,
  }
  for (const value of Object.values(summary)) count(value)
  return summary
}

/** Returns only the original version-1 public payload, without run or DB metadata. */
export function phase2PublicPayload(file: string, snapshot: unknown, relatedGroupIds: readonly (number | string)[]): { body: string; etag: string; lastModified: string } {
  if (!(PHASE2_FILES as readonly string[]).includes(file)) throw new Phase2CacheError('not_found')
  const row = object(snapshot)
  if (typeof row.updated_at !== 'string') throw new Phase2CacheError('invalid_snapshot')
  const date = new Date(row.updated_at)
  if (!Number.isFinite(date.getTime())) throw new Phase2CacheError('invalid_snapshot')
  const bundle = validatePhase2Bundle(row.bundle, date.toISOString(), relatedGroupIds)
  const key = file.slice(0, -5) as keyof Phase2Bundle
  const body = JSON.stringify(bundle[key])
  return { body, etag: `"${createHash('sha256').update(body).digest('hex')}"`, lastModified: date.toUTCString() }
}
