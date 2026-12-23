import { auditProduct, GroupAuditError } from './group-audit'

type Row=Record<string,unknown>
function obj(x:unknown):Row {
  if (!x||typeof x!=='object'||Array.isArray(x)) throw new GroupAuditError('invalid_detail')
  return x as Row
}
function signature(p:Row) {
  // Ignore server-managed update_date and unrelated presentation fields.
  const v=Array.isArray(p.variants)?p.variants.map(x=>{
    const r=obj(x);return [r.id,r.stocks,r.option_price,r.option_price_including_tax,r.option_members_price]
  }):p.variants
  return JSON.stringify([p.id,p.name,p.display_state,p.unlisted,p.sales_price,p.sales_price_including_tax,p.price,p.stocks,p.stock_managed,p.category,p.options,v])
}
export function createGroupWriter(token:string,options:{fetchImpl?:typeof fetch;wait?:(ms:number)=>Promise<void>;now?:()=>number}={}) {
  if(!token)throw new GroupAuditError('credential_missing')
  const fetcher=options.fetchImpl??fetch,wait=options.wait??(ms=>new Promise<void>(r=>setTimeout(r,ms))),now=options.now??Date.now
  let last=-Infinity,verifiedShop=false
  async function call(path:string,method:'GET'|'PUT',body?:unknown) {
    const gap=Math.max(0,last+1000-now());if(gap)await wait(gap);last=now()
    let res:Response
    try{res=await fetcher(new URL(path,'https://api.shop-pro.jp'),{method,headers:{Authorization:'Bearer '+token,Accept:'application/json',...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15000)})}
    catch{throw new GroupAuditError(method==='PUT'?'write_outcome_unknown':'upstream_network')}
    if(!res.ok){await res.body?.cancel();throw new GroupAuditError((method==='PUT'?'write_http_':'read_http_')+res.status)}
    if(method==='PUT'){await res.body?.cancel();return null}
    try{return obj(await res.json())}catch{throw new GroupAuditError('invalid_detail')}
  }
  async function detail(id:number){const r=await call('/v1/products/'+id+'.json','GET');const p=obj(obj(r).product);if(p.id!==id)throw new GroupAuditError('id_mismatch');return p}
  return {
    async update(id:number,beforeWrite:(result:unknown)=>Promise<void>){
      if(!Number.isSafeInteger(id)||id<=0)throw new GroupAuditError('invalid_id')
      if(!verifiedShop){const r=await call('/v1/shop.json','GET');if(obj(obj(r).shop).id!=='PA01330949')throw new GroupAuditError('wrong_shop');verifiedShop=true}
      const before=await detail(id),plan=auditProduct(before,now())
      if(plan.blocked)throw new GroupAuditError('price_classification_blocked')
      const result={before:plan.groups,after:plan.desired,brandAdd:plan.brandAdd,priceAdd:plan.priceAdd,priceRemove:plan.priceRemove}
      if(JSON.stringify(plan.groups)===JSON.stringify(plan.desired))return {...result,changed:false}
      // Record the full original membership durably before the one PUT.
      await beforeWrite(result)
      // Exactly one PUT. No retry, and send only the group_ids field.
      await call('/v1/products/'+id+'.json','PUT',{product:{group_ids:plan.desired}})
      const after=await detail(id), actual=auditProduct(after,now())
      if(JSON.stringify(actual.groups)!==JSON.stringify(plan.desired))throw new GroupAuditError('membership_verification_failed')
      if(signature(before)!==signature(after))throw new GroupAuditError('product_fields_changed')
      return {...result,changed:true}
    }
  }
}
