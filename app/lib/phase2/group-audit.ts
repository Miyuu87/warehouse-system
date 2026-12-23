// Read-only migration inventory. This module deliberately has no mutation client.
export const BRAND_PAIRS = [
  [1716588,3238948],[2635046,3238949],[2587871,3238950],[1291984,3238951],
  [2340495,3238952],[2704650,3238953],[2991178,3238954],[1232478,3238955],
  [1716589,3238956],[1456103,3238957],[3047122,3238958],[2549038,3238959],
  [1398824,3238960],[1391723,3238961],[2549578,3238962],[2456623,3238963],
  [3000785,3238964],[3013676,3238965],[3047123,3238966],
] as const
export const PRICE_IDS = [3238717,3238718,3238719,3238720,3238721] as const
const PRICE = new Set<number>(PRICE_IDS)
const BRAND = new Set<number>(BRAND_PAIRS.flat())
const FIELD_NAMES = ['id','name','display_state','unlisted','group_ids','stocks','stock_managed','options','variants','min_num','max_num','sale_start_date','sale_end_date','sales_price_including_tax','image_url','category','id_big','values','option_price_including_tax','product_id','make_date']
const CATEGORIES = new Set([2004927,2978488,2978490,2978497,2005065,2004928,2978498,2005066,2174523,2005069])
type Row = Record<string, unknown>
export class GroupAuditError extends Error {
  readonly code: string
  constructor(code: string) { super(code); this.code=code }
}
function reject(code: string): never { throw new GroupAuditError(code) }
function row(v: unknown): Row {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return reject('invalid_object')
  return v as Row
}
function int(v: unknown, minimum=0): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < minimum) return reject('invalid_integer')
  return v
}
function nullableInt(v: unknown): number|null { return v === null ? null : int(v) }
function ids(v: unknown): number[] {
  if (!Array.isArray(v)) return reject('missing_group_ids')
  const list = v.map(x=>int(x,1))
  if (new Set(list).size !== list.length) return reject('duplicate_group_ids')
  return list.sort((a,b)=>a-b)
}
export function priceGroup(price:number) {
  int(price,1)
  return PRICE_IDS[price<=1000?0:price<=3000?1:price<=5000?2:price<=10000?3:4]
}
function priceClassification(p: Row, groups: number[], at:number): {target:number|null; reason:string} {
  const state=p.display_state
  if (!['showing','hidden','showing_for_members','sale_for_members'].includes(String(state))) return reject('unknown_display_state')
  if (state!=='showing') return {target:null,reason:'not_public'}
  if (typeof p.unlisted!=='boolean') return reject('unknown_unlisted')
  if (p.unlisted) return {target:null,reason:'unlisted'}
  if (typeof p.name!=='string') return reject('missing_name')
  const price=int(p.sales_price_including_tax)
  if (p.name.includes('福袋') || groups.includes(3171335)) return {target:null,reason:'excluded_product'}
  if (!price) return {target:null,reason:'nonpositive_price'}
  if (!p.category || !CATEGORIES.has(int(row(p.category).id_big))) return {target:null,reason:'unclassified'}
  if (typeof p.image_url!=='string' || !p.image_url.startsWith('https://')) return {target:null,reason:'missing_image'}
  const start=nullableInt(p.sale_start_date),end=nullableInt(p.sale_end_date)
  if ((start!==null && start*1000>at)||(end!==null && end*1000<at)) return {target:null,reason:'outside_window'}
  if (typeof p.stock_managed!=='boolean' || !Array.isArray(p.variants) || !Array.isArray(p.options)) return reject('unknown_stock')
  const min=Math.max(1,nullableInt(p.min_num)??1), max=nullableInt(p.max_num)
  if (max===0) return reject('unknown_maximum')
  if (max!==null&&max<min) return {target:null,reason:'purchase_limit'}
  if (p.options.length && !p.variants.length) return reject('missing_variants')
  if (p.variants.length) {
    const available = p.variants.map(v=>row(v)).filter(v=>{
      const qty=nullableInt(v.stocks)
      if (p.stock_managed && qty===null) return reject('unknown_variant_stock')
      return int(v.option_price_including_tax)>0 && (!p.stock_managed || (qty!==null && qty>=min))
    })
    if (!available.length) return {target:null,reason:'unavailable'}
    if (available.some(v=>priceGroup(int(v.option_price_including_tax,1))!==priceGroup(price))) return reject('variant_price_band_conflict')
  } else if (p.stock_managed) {
    const qty=nullableInt(p.stocks)
    if (qty===null) return reject('unknown_stock')
    if (qty<min) return {target:null,reason:'unavailable'}
  }
  return {target:priceGroup(price),reason:'eligible'}
}
export function auditProduct(input:unknown, at:number) {
  const p=row(input), id=int(p.id,1), groups=ids(p.group_ids)
  const currentPrice=groups.filter(x=>PRICE.has(x)), currentBrands=groups.filter(x=>BRAND.has(x))
  const brandAdd=BRAND_PAIRS.filter(([old,next])=>groups.includes(old)&&!groups.includes(next)).map(([,next])=>next)
  // Ambiguous products are reported, never considered price mutations.
  let target:number|null=null, reason:string, blocked=false
  try { const c=priceClassification(p,groups,at); target=c.target;reason=c.reason }
  catch(e){ if (!(e instanceof GroupAuditError)) throw e; reason=e.code; blocked=true }
  const priceAdd=blocked||target===null||currentPrice.includes(target)?[]:[target]
  const priceRemove=blocked?[]:currentPrice.filter(x=>x!==target)
  const desired=[...new Set([...groups.filter(x=>!priceRemove.includes(x)),...brandAdd,...priceAdd])].sort((a,b)=>a-b)
  return {id,currentPrice,currentBrands,brandAdd,priceAdd,priceRemove,target,reason,blocked,desired,groups}
}
export type AuditInput = { at:string; offset:number; pages:number; total:number|null }
export function parseAuditInput(value:unknown, now=Date.now()):AuditInput {
  const p=row(value)
  if (Object.keys(p).some(x=>!['at','offset','pages','total'].includes(x))) return reject('invalid_request')
  const at=p.at===undefined?new Date(now).toISOString():p.at
  if(typeof at!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at)||!Number.isFinite(Date.parse(at))||Date.parse(at)>now+1000||now-Date.parse(at)>3*3600_000) return reject('invalid_snapshot_time')
  const offset=int(p.offset??0), pages=int(p.pages??30,1), total=p.total==null?null:int(p.total,1)
  if (offset%50!==0||pages>40||offset>25000||(offset>0&&(total===null||p.at===undefined||offset>=total))) return reject('invalid_cursor')
  return {at,offset,pages,total}
}
export async function auditChunk(input:AuditInput,token:string, opts:{fetchImpl?:typeof fetch;wait?:(ms:number)=>Promise<void>; now?:()=>number}={}) {
  if(!token) return reject('credential_missing')
  const request=opts.fetchImpl??fetch,wait=opts.wait??(ms=>new Promise<void>(r=>setTimeout(r,ms))), now=opts.now??Date.now
  const deadline=now()+180_000
  let last=-Infinity,requests=0
  async function get(path:string,query:Record<string,string|number>={}) {
    if (now()+16000>deadline) return reject('read_budget')
    const delay=Math.max(0,last+1000-now()); if(delay) await wait(delay)
    last=now();requests++
    const url=new URL(path,'https://api.shop-pro.jp')
    for(const [k,v] of Object.entries(query)) url.searchParams.set(k,String(v))
    let response:Response
    try { response=await request(url,{method:'GET',headers:{Authorization:'Bearer '+token,Accept:'application/json'},cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15000)}) }
    catch {return reject('upstream_network')}
    if(!response.ok){ await response.body?.cancel();return reject('upstream_http_'+response.status)}
    try{return row(await response.json())}catch{return reject('upstream_format')}
  }
  if(row((await get('/v1/shop.json')).shop).id!=='PA01330949') return reject('wrong_shop')
  const limit=50, cutoff=new Date(Date.parse(input.at)+9*3600_000).toISOString().slice(0,19).replace('T',' ')
  let total=input.total, offset=input.offset
  const seen=new Set<number>()
  const records: Array<ReturnType<typeof auditProduct>>=[]
  for(let page=0;page<input.pages;page++){
    const response=await get('/v1/products.json',{limit,offset,sort:'-make_date',make_date_max:cutoff,fields:FIELD_NAMES.join(',')})
    const meta=row(response.meta), count=int(meta.total,1)
    if(total===null) total=count
    if(total!==count||int(meta.offset)!==offset||int(meta.limit)!==limit) return reject('pagination_changed')
    if(!Array.isArray(response.products)||response.products.length!==Math.min(limit,total-offset)) return reject('page_incomplete')
    for(const raw of response.products){
      const item=auditProduct(raw,Date.parse(input.at))
      if(seen.has(item.id)) return reject('duplicate_product')
      seen.add(item.id);records.push(item)
    }
    offset+=response.products.length
    if(offset===total) break
  }
  // Never accept a filtered or partial group list silently. Compare representative
  // per-product detail results without fields or group filters.
  const samples=[...records].sort((a,b)=>b.groups.length-a.groups.length).slice(0,3)
  for(const s of samples){
    const direct=row((await get('/v1/products/'+s.id+'.json')).product)
    if(int(direct.id,1)!==s.id||JSON.stringify(ids(direct.group_ids))!==JSON.stringify(s.groups)) return reject('detail_membership_mismatch')
  }
  return {at:input.at,offset:input.offset,nextOffset:offset,total,complete:offset===total,requests,
    // Public/nonpublic product IDs and only the managed memberships. No descriptions or customer data.
    items:records.map(({id,currentPrice,currentBrands,brandAdd,priceAdd,priceRemove,target,reason,blocked})=>({id,currentPrice,currentBrands,brandAdd,priceAdd,priceRemove,target,reason,blocked}))}
}
