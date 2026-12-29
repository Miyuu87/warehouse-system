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

const desired=[1716588,3152821,3238718,3238948]
function delayedMock(observed){
  let writes=0,reads=0,afterReads=0;const calls=[]
  const fetchImpl=async(input,init)=>{
    const u=new URL(String(input));calls.push(init.method)
    if(u.pathname==='/v1/shop.json')return Response.json({shop:{id:'PA01330949'}})
    if(init.method==='PUT'){writes++;assert.deepEqual(JSON.parse(String(init.body)),{product:{group_ids:desired}});return Response.json({})}
    reads++
    return Response.json({product:writes?{...p,...observed[Math.min(afterReads++,observed.length-1)]}:p})
  }
  return {calls,client:createGroupWriter('test',{fetchImpl,now:()=>100,wait:async()=>{}}),writes:()=>writes,reads:()=>reads}
}
test('temporarily stale membership is re-read without a second PUT',async()=>{
  const m=delayedMock([{group_ids:p.group_ids},{group_ids:desired}])
  const r=await m.client.update(100,async()=>{})
  assert.equal(r.changed,true);assert.equal(r.verificationAttempts,2);assert.deepEqual(r.observed,desired);assert.equal(m.writes(),1)
})
test('persistent mismatch is never accepted and reports actual missing groups',async()=>{
  const m=delayedMock([{group_ids:[1716588,3238718,3238948]}])
  await assert.rejects(m.client.update(100,async()=>{}),e=>e.code==='membership_verification_failed'&&e.verification.verificationAttempts===3&&e.verification.missing.includes(3152821))
  assert.equal(m.writes(),1);assert.equal(m.reads(),4)
})
test('product field changes pause immediately, even when membership matches',async()=>{
  const m=delayedMock([{group_ids:desired,stocks:2}])
  await assert.rejects(m.client.update(100,async()=>{}),e=>e.code==='product_fields_changed'&&e.verification.verificationAttempts===1)
  assert.equal(m.writes(),1)
})
test('inspection is GET-only and does not change membership',async()=>{
  const m=delayedMock([{group_ids:desired}])
  const r=await m.client.inspect(100)
  assert.deepEqual(r.groups,[1716588,3152821,3238717]);assert.deepEqual(r.desired,desired);assert.equal(m.writes(),0)
  assert.deepEqual(m.calls,['GET','GET'])
})
