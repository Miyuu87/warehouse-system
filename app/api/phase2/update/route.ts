import { randomUUID } from 'node:crypto'
import { createServerSupabase } from '@/app/lib/serverSupabase'
import { createColorMeReader, ColorMeReadError } from '@/app/lib/phase2/client'
import { generatePhase2, Phase2InputError } from '@/app/lib/phase2/engine'
import relatedGroupIds from '@/app/lib/phase2/groups.json'
import {
  authorizePhase2Update, parsePhase2UpdateMode, Phase2CacheError,
  summarizePhase2Run, validatePhase2Result,
} from '@/app/lib/phase2/cache'
import type { Phase2Bundle, Phase2Mode, Phase2RunSummary } from '@/app/lib/phase2/cache'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const ACCOUNT_ID = 'PA01330949'
const RESPONSE_HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' }
const STATE_CODES = new Set(['busy', 'publish_disabled', 'state_missing', 'lease_lost', 'lease_expired', 'stale_snapshot', 'invalid_snapshot', 'invalid_summary', 'invalid_run'])

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: RESPONSE_HEADERS })
}
function stateResult(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Phase2CacheError('state_unavailable')
  const result = data as Record<string, unknown>
  if (result.ok !== true) {
    throw new Phase2CacheError(typeof result.code === 'string' && STATE_CODES.has(result.code) ? result.code : 'state_unavailable')
  }
  return result
}
async function bodyText(request: Request): Promise<string> {
  const contentType = request.headers.get('content-type')
  if (contentType && !/^application\/json(?:;|$)/i.test(contentType)) throw new Phase2CacheError('invalid_request')
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > 1024) { await reader.cancel(); throw new Phase2CacheError('invalid_request') }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new Phase2CacheError('invalid_request') }
}

export function GET(): Response {
  return Response.json({ ok: false, error: 'method_not_allowed' }, { status: 405, headers: { ...RESPONSE_HEADERS, Allow: 'POST' } })
}

export async function POST(request: Request): Promise<Response> {
  const authorization = authorizePhase2Update(request.headers.get('authorization'), process.env.PHASE2_UPDATE_SECRET)
  if (authorization === 'disabled') return json({ ok: false, error: 'update_disabled' }, 503)
  if (authorization !== 'authorized') return json({ ok: false, error: 'unauthorized' }, 401)

  let db: ReturnType<typeof createServerSupabase> | undefined
  let claimed = false
  let submitted: { mode: Phase2Mode; updatedAt: string; bundle: Phase2Bundle; summary: Phase2RunSummary } | undefined
  const runId = randomUUID()
  try {
    const mode = parsePhase2UpdateMode(await bodyText(request))
    const productToken = process.env.COLORME_ACCESS_TOKEN
    if (!productToken) throw new Phase2CacheError('product_credential_missing')
    db = createServerSupabase()
    const { data: claimData, error: claimError } = await db.rpc('phase2_claim', { p_owner: runId, p_mode: mode })
    if (claimError) throw new Phase2CacheError('state_unavailable')
    const claim = stateResult(claimData)
    claimed = true
    if (claim.owner !== runId || typeof claim.at !== 'string') throw new Phase2CacheError('invalid_run')
    const at = new Date(claim.at)
    if (!Number.isFinite(at.getTime())) throw new Phase2CacheError('invalid_run')

    // Read only: use the existing account's narrow read_sales authorization.
    const { data: oauthState, error: oauthStateError } = await db.from('colorme_wms_sync_state')
      .select('colorme_account_id,colorme_scope').eq('id', 'main').single()
    if (oauthStateError || !oauthState) throw new Phase2CacheError('sales_authorization_unavailable')
    if (oauthState.colorme_account_id !== ACCOUNT_ID) throw new Phase2CacheError('account_mismatch')
    if (oauthState.colorme_scope !== 'read_sales') throw new Phase2CacheError('sales_scope_invalid')
    const { data: salesToken, error: tokenError } = await db.rpc('colorme_oauth_get_token')
    if (tokenError || typeof salesToken !== 'string' || !salesToken) throw new Phase2CacheError('sales_credential_missing')

    const acquired = await createColorMeReader({ budgetMs: 240_000 }).collect({ productToken, salesToken, at })
    if (acquired.sales.length === 0) throw new Phase2CacheError('empty_sales')
    const result = generatePhase2({ products: acquired.products, sales: acquired.sales, shop: acquired.shop, now: at, relatedGroupIds })
    const bundle = validatePhase2Result(result, at.toISOString(), relatedGroupIds)
    const summary = summarizePhase2Run(result, acquired.acquisition)
    submitted = { mode, updatedAt: at.toISOString(), bundle, summary }
    const { data: successData, error: successError } = await db.rpc('phase2_success', {
      p_owner: runId, p_mode: mode, p_updated_at: at.toISOString(), p_bundle: bundle, p_summary: summary,
    })
    if (successError) throw new Phase2CacheError('commit_unconfirmed')
    const success = stateResult(successData)
    if (success.published !== (mode === 'publish')) throw new Phase2CacheError('commit_unconfirmed')
    claimed = false
    return json({ ok: true, mode, runId, updatedAt: at.toISOString(), published: success.published === true, summary, ...(mode === 'validate' ? { bundle } : {}) })
  } catch (error) {
    const code = error instanceof Phase2InputError ? 'input_validation_failed'
      : error instanceof Phase2CacheError || error instanceof ColorMeReadError ? error.code : 'update_failed'
    let failureRecorded = false
    if (claimed && db) {
      try {
        const { data, error: recordError } = await db.rpc('phase2_failure', { p_owner: runId, p_error_code: code })
        // The commit may have succeeded even when its HTTP response was lost.
        // A terminal run status is authoritative; never replay publication here.
        if (!recordError && data?.ok === true && submitted && data.status === (submitted.mode === 'publish' ? 'published' : 'validated')) {
          return json({
            ok: true, mode: submitted.mode, runId, updatedAt: submitted.updatedAt,
            published: submitted.mode === 'publish', confirmedAfterResponseLoss: true, summary: submitted.summary,
            ...(submitted.mode === 'validate' ? { bundle: submitted.bundle } : {}),
          })
        }
        failureRecorded = !recordError && data?.ok === true && data?.recorded === true
      } catch { /* Preserve the prior snapshot even if failure recording is unavailable. */ }
    }
    // Never log the Error object: it could originate from an upstream service.
    console.error('Phase2 update failed', { runId, code, failureRecorded })
    const status = code === 'invalid_request' ? 400
      : ['busy', 'publish_disabled', 'lease_lost', 'lease_expired', 'stale_snapshot'].includes(code) ? 409
      : ['input_validation_failed', 'eligible_product_count_below_minimum', 'empty_sales', 'invalid_snapshot', 'invalid_counts'].includes(code) ? 422
      : code.startsWith('upstream_') || code === 'acquisition_timeout' ? 502 : 503
    const details = error instanceof Phase2InputError ? {
      issueCount: error.issues.length,
      issues: error.issues.slice(0, 20).map(({ kind, index, field, code: issueCode }) => ({ kind, index, field, code: issueCode })),
    } : {}
    return json({ ok: false, error: code, runId, failureRecorded, ...details }, status)
  }
}
