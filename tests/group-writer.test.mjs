import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
registerHooks({resolve(specifier,context,next){return next(specifier==='./group-audit' && context.parentURL?.endsWith('/group-writer.ts')?'./group-audit.ts':specifier,context)}})
const {createGroupWriter}=await import('../app/lib/phase2/group-writer.ts')
const p={id:100,name:'item',display_state:'showing',unlisted:false,group_ids:[1716588,3152821,3238717],stocks:3,stock_managed:true,options:[],variants:[],min_num:null,max_num:null,sale_start_date:null,sale_end_date:null,sales_price_including_tax:2200,image_url:'https://example.test/x.jpg',category:{id_big:2004927}}
function mock(fail=false){
 let product={...p}, calls=[]
 const fetchImpl=async(input,init)=>{
  const u=new URL(String(input));calls.push(init.method)
  if(u.pathname==='/v1/shop.json')return Response.json({shop:{id:'PA01330949'}})
  if(init?.method==='PUT'){
    assert.deepEqual(JSON.parse(String(init.body)),{product:{group_ids:[1716588,3152821,3238718,3238948]}})
    if(fail)return new Response('',{status:403})
    product={...product,group_ids:[1716588,3152821,3238718,3238948]};return Response.json({product})
  }
  return Response.json({product})
 }
 return {calls,client:createGroupWriter('test',{fetchImpl,now:()=>100,wait:async()=>{}})}
}
test('records baseline before a single PUT, verifies detail after',async()=>{
 const {client,calls}=mock()
 const r=await client.update(100,async baseline=>{assert.deepEqual(calls,['GET','GET']);assert.deepEqual(baseline.before,[1716588,3152821,3238717])})
 assert.equal(r.changed,true);assert.deepEqual(calls,['GET','GET','PUT','GET'])
})
test('403 never retries PUT',async()=>{
 const {client,calls}=mock(true);await assert.rejects(client.update(100,async()=>{}),{message:'write_http_403'});assert.deepEqual(calls,['GET','GET','PUT'])
})
test('failed baseline persistence prevents PUT',async()=>{
 const {client,calls}=mock();await assert.rejects(client.update(100,async()=>{throw Error('db failed')}));assert.deepEqual(calls,['GET','GET'])
})
