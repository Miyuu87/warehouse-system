import { createServerSupabase } from '@/app/lib/serverSupabase'
import { PHASE2_FILES, phase2PublicPayload } from '@/app/lib/phase2/cache'
import relatedGroupIds from '@/app/lib/phase2/groups.json'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const HEADERS = {
  'Access-Control-Allow-Origin': 'https://noiseandkisses.com',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'If-None-Match, If-Modified-Since',
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: { ...HEADERS, 'Access-Control-Max-Age': '600', 'Cache-Control': 'no-store' } })
}

export async function GET(request: Request, context: { params: Promise<{ file: string }> }): Promise<Response> {
  const { file } = await context.params
  if (!(PHASE2_FILES as readonly string[]).includes(file)) {
    return Response.json({ error: 'not_found' }, { status: 404, headers: { ...HEADERS, 'Cache-Control': 'no-store' } })
  }
  try {
    const db = createServerSupabase()
    const { data, error } = await db.from('phase2_cache').select('bundle,updated_at').eq('id', 'main').maybeSingle()
    if (error || !data) throw new Error('unavailable')
    const payload = phase2PublicPayload(file, data, relatedGroupIds)
    const headers = {
      ...HEADERS, 'Cache-Control': 'public, max-age=300, s-maxage=300, must-revalidate',
      ETag: payload.etag, 'Last-Modified': payload.lastModified, 'Content-Type': 'application/json; charset=utf-8',
    }
    const ifNoneMatch = request.headers.get('if-none-match')
    if (ifNoneMatch && ifNoneMatch.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === payload.etag)) {
      return new Response(null, { status: 304, headers })
    }
    if (!ifNoneMatch) {
      const since = Date.parse(request.headers.get('if-modified-since') ?? '')
      if (Number.isFinite(since) && Date.parse(payload.lastModified) <= since) return new Response(null, { status: 304, headers })
    }
    return new Response(payload.body, { status: 200, headers })
  } catch {
    // No raw DB errors, stack traces, authorization metadata, or source data are public.
    return Response.json({ error: 'temporarily_unavailable' }, { status: 503, headers: { ...HEADERS, 'Cache-Control': 'no-store', 'Retry-After': '60' } })
  }
}
