import type { SupabaseClient } from '@supabase/supabase-js'

type Candidate = { id: string; product_id: string; updated_at: string | null }
const API = 'https://api.shop-pro.jp/v1'
const pageSize = 500

export async function inspectProduct(id: string, token: string, request: typeof fetch = fetch) {
  const response = await request(API + '/products/' + encodeURIComponent(id) + '.json', {
    headers: { Authorization: 'Bearer ' + token }, cache: 'no-store',
    redirect: 'error', signal: AbortSignal.timeout(8000),
  })
  if (response.status === 404 || response.status === 410) return { state: 'missing' } as const
  if (!response.ok) throw new Error('ColorMe detail request returned HTTP ' + response.status)
  const body = await response.json()
  if (!body.product || String(body.product.id) !== id || !body.product.account_id) {
    throw new Error('ColorMe product identity could not be verified')
  }
  return { state: 'present', accountId: String(body.product.account_id) } as const
}

// List gaps nominate IDs only. An authenticated detail lookup on the correct shop
// must confirm each deletion; missing sizes on a still-existing product stay untouched.
export async function reconcileDeletedProducts(db: SupabaseClient, token: string) {
  const key = 'colorme_pending_deletion_check'
  const { data: pending, error: pendingError } = await db.from('sync_state').select('value').eq('key', key).maybeSingle()
  if (pendingError) throw new Error(pendingError.message)
  if (!pending) return 0
  const match = /^([a-f0-9-]{36}):(\d+)$/.exec(pending.value)
  if (!match) throw new Error('Invalid catalog sync checkpoint')
  const [, runId, controlId] = match
  const { data: shop, error: shopError } = await db.from('colorme_wms_sync_state')
    .select('colorme_account_id').limit(2)
  if (shopError || shop?.length !== 1 || !shop[0].colorme_account_id) throw new Error('Unknown ColorMe account')
  const known = await inspectProduct(controlId, token)
  if (known.state !== 'present' || known.accountId !== shop[0].colorme_account_id) throw new Error('ColorMe shop identity mismatch')

  const candidates = new Map<string, Candidate[]>()
  let lastId: string | undefined
  for (;;) {
    let query = db.from('products').select('id,product_id,updated_at')
      .eq('is_active', true).not('product_id', 'is', null)
      .or('full_sync_run_id.is.null,full_sync_run_id.neq.' + runId).order('id').limit(pageSize)
    if (lastId) query = query.gt('id', lastId)
    const { data, error } = await query
    if (error) throw new Error(error.message)
    for (const row of (data ?? []) as Candidate[]) {
      if (!/^\d+$/.test(row.product_id) || controlId === row.product_id) continue
      const group = candidates.get(row.product_id) ?? []
      group.push(row)
      candidates.set(row.product_id, group)
    }
    if (!data || data.length < pageSize) break
    lastId = data[data.length - 1].id
  }

  let archived = 0
  for (const [id, rows] of candidates) {
    const observation = await inspectProduct(id, token)
    if (observation.state === 'present') {
      if (observation.accountId !== known.accountId) throw new Error('ColorMe shop identity mismatch')
      continue
    }
    const at = new Date().toISOString()
    for (const row of rows) {
      let update = db.from('products').update({ is_active: false, colorme_deleted_at: at, updated_at: at })
        .eq('id', row.id).eq('product_id', id).eq('is_active', true)
      update = row.updated_at === null ? update.is('updated_at', null) : update.eq('updated_at', row.updated_at)
      const { data, error } = await update.select('id')
      if (error) throw new Error(error.message)
      archived += data?.length ?? 0
    }
  }
  const { error: finishError } = await db.from('sync_state').delete().eq('key', key).eq('value', pending.value)
  if (finishError) throw new Error(finishError.message)
  return archived
}
