// Public read-only projection for the approved GREMLINS LP catalog.
// ColorMe credentials and all unrelated product data remain server-side.
export const dynamic = 'force-dynamic'
export const maxDuration = 30

const PRODUCT_IDS = ["195390503", "195390502", "195390501", "193370666", "193119580", "193370660", "195390510", "195125570", "195125567", "195125565", "195125566", "195125564", "194986921", "194930223", "194930208", "194927606", "194927605", "194911827", "194901386", "194901385", "194572477", "194572476", "194450572", "194448625", "194448624", "194434557", "194434556", "194434555", "194195770", "194195769", "194195768", "194186229", "194186228", "194186227", "194186226", "194186225", "194186223", "194186222", "194186221", "194186220", "194186219", "194049597", "194049109", "194049108", "193652117", "193370656", "193253281", "193253264", "193119571", "193119556", "193119511", "193119499", "193119446", "193119442", "192395370", "192395354", "192304080", "192261982", "192261568", "192261095", "192260961", "192260841", "192260617", "191811843", "191474439", "191474431", "191474423", "191474154", "190663090", "190663080", "190662814", "190662809", "190662807", "190662761", "189820323", "188975807", "188493332", "188150322", "188039242", "188039203", "186278659", "186234562", "186234556", "186234533", "186234524", "185698478"]
const STATES = new Set(['showing', 'hidden', 'showing_for_members', 'sale_for_members'])
const TTL_MS = 60_000
const headers = {
  'Access-Control-Allow-Origin': 'https://noiseandkisses.com',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'public, max-age=15, s-maxage=30',
  'X-Content-Type-Options': 'nosniff',
}
type Publication = { id: string; display_state: string }
type Payload = { ok: true; checkedAt: string; products: Publication[] }
let cached: { until: number; payload: Payload } | null = null
let inFlight: Promise<Payload> | null = null

async function readPublication(): Promise<Payload> {
  const token = process.env.COLORME_ACCESS_TOKEN
  if (!token) throw new Error('configuration')
  const chunks = Array.from({ length: Math.ceil(PRODUCT_IDS.length / 50) }, (_, i) => PRODUCT_IDS.slice(i * 50, (i + 1) * 50))
  const groups = await Promise.all(chunks.map(async ids => {
    const url = new URL('https://api.shop-pro.jp/v1/products.json')
    url.searchParams.set('ids', ids.join(','))
    url.searchParams.set('limit', '50')
    url.searchParams.set('fields', 'id,display_state')
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      cache: 'no-store', signal: AbortSignal.timeout(12_000),
    })
    if (!response.ok) throw new Error('upstream')
    const data: unknown = await response.json()
    if (!data || typeof data !== 'object' || !('products' in data) || !Array.isArray(data.products)) throw new Error('format')
    const allowed = new Set(ids)
    const found = new Map<string, Publication>()
    for (const item of data.products) {
      if (!item || typeof item !== 'object') continue
      const id = String(item.id)
      if (allowed.has(id) && typeof item.display_state === 'string' && STATES.has(item.display_state)) {
        found.set(id, { id, display_state: item.display_state })
      }
    }
    // Missing rows, zero stock, soldout_display and expiry never imply hidden.
    return [...found.values()]
  }))
  return { ok: true, checkedAt: new Date().toISOString(), products: groups.flat() }
}

export async function GET() {
  try {
    if (cached && Date.now() < cached.until) return Response.json(cached.payload, { headers })
    if (!inFlight) inFlight = readPublication().then(payload => {
      cached = { until: Date.now() + TTL_MS, payload }
      return payload
    }).finally(() => { inFlight = null })
    return Response.json(await inFlight, { headers })
  } catch {
    // Do not expose upstream response bodies or turn errors into SOLD OUT.
    return Response.json({ ok: false, products: [] }, {
      status: 503, headers: { ...headers, 'Cache-Control': 'no-store' },
    })
  }
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers })
}


