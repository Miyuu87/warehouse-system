import test from 'node:test'
import assert from 'node:assert/strict'
type Audit = typeof import('../app/lib/phase2/group-audit')
const {auditProduct,auditChunk,parseAuditInput,priceGroup}=await import(new URL('../app/lib/phase2/group-audit.ts',import.meta.url).href) as Audit
const t=Date.parse('2026-12-23T01:00:00.000Z')
const base={id:100,name:'item',display_state:'showing',unlisted:false,group_ids:[1716588,3152821,3238717],stocks:3,stock_managed:true,options:[],variants:[],min_num:null,max_num:null,sale_start_date:null,sale_end_date:null,sales_price_including_tax:2200,image_url:'https://example.test/x.jpg',category:{id_big:2004927}}
test('price boundaries',()=>{assert.deepEqual([1,1000,1001,3000,3001,5000,5001,10000,10001].map(priceGroup),[3238717,3238717,3238718,3238718,3238719,3238719,3238720,3238720,3238721])})
test('migration preserves old brand, unrelated groups and replaces only incorrect price bands',()=>{const r=auditProduct(base,t);assert.deepEqual(r.brandAdd,[3238948]);assert.deepEqual(r.priceRemove,[3238717]);assert.deepEqual(r.priceAdd,[3238718]);assert.deepEqual(r.desired,[1716588,3152821,3238718,3238948])})
test('nonpublic brand still migrates; no price assignment',()=>{const r=auditProduct({...base,display_state:'hidden'},t);assert.deepEqual(r.brandAdd,[3238948]);assert.equal(r.target,null)})
test('unknown data does not alter price groups',()=>{const r=auditProduct({...base,stocks:null},t);assert.equal(r.blocked,true);assert.deepEqual(r.priceRemove,[]);assert.deepEqual(r.priceAdd,[])})
test('variant price disagreement blocks price change',()=>{const r=auditProduct({...base,variants:[{stocks:1,option_price_including_tax:6000}]},t);assert.equal(r.reason,'variant_price_band_conflict');assert.equal(r.blocked,true)})
test('unknown or duplicate groups stop entire item',()=>{assert.throws(()=>auditProduct({...base,group_ids:null},t));assert.throws(()=>auditProduct({...base,group_ids:[1,1]},t))})
test('every source request uses GET; direct product membership matches',async()=>{
  const calls:string[]=[]
  const fetchImpl:typeof fetch=async(input,init)=>{
    assert.equal(init?.method,'GET');const u=new URL(String(input));calls.push(u.pathname)
    if(u.pathname==='/v1/shop.json') return Response.json({shop:{id:'PA01330949'}})
    if(u.pathname==='/v1/products.json') return Response.json({meta:{total:1,offset:0,limit:50},products:[base]})
    return Response.json({product:base})
  }
  const result=await auditChunk(parseAuditInput({at:new Date(t).toISOString()},t),'test',{fetchImpl,now:()=>t,wait:async()=>{}})
  assert.equal(result.complete,true);assert.equal(result.items.length,1);assert.deepEqual(calls,['/v1/shop.json','/v1/products.json','/v1/products/100.json'])
})
test('rejects detail membership mismatch instead of producing an audit',async()=>{
  const fetchImpl:typeof fetch=async(input)=>{const u=new URL(String(input))
    if(u.pathname==='/v1/shop.json')return Response.json({shop:{id:'PA01330949'}})
    if(u.pathname==='/v1/products.json')return Response.json({meta:{total:1,offset:0,limit:50},products:[base]})
    return Response.json({product:{...base,group_ids:[1716588]}})
  }
  await assert.rejects(auditChunk(parseAuditInput({at:new Date(t).toISOString()},t),'test',{fetchImpl,now:()=>t,wait:async()=>{}}),{message:'detail_membership_mismatch'})
})
