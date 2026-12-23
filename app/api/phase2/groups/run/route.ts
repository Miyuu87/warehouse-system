import { randomUUID } from 'node:crypto'
import { createServerSupabase } from '@/app/lib/serverSupabase'
import { authorizePhase2Update } from '@/app/lib/phase2/cache'
import { createGroupWriter } from '@/app/lib/phase2/group-writer'
import { GroupAuditError } from '@/app/lib/phase2/group-audit'

export const runtime='nodejs'
export const dynamic='force-dynamic'
export const maxDuration=300
const headers={'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow'}
const json=(data:unknown,status=200)=>Response.json(data,{status,headers})
export function GET(){return json({ok:false,error:'method_not_allowed'},405)}
export async function POST(request:Request){
  if(authorizePhase2Update(request.headers.get('authorization'),process.env.PHASE2_UPDATE_SECRET)!=='authorized')return json({ok:false,error:'unauthorized'},401)
  const raw=await request.text()
  if(raw.length>128)return json({ok:false,error:'invalid_request'},400)
  let mode:unknown
  try{const p=JSON.parse(raw);if(Object.keys(p).length!==1)throw Error();mode=p.mode}catch{return json({ok:false,error:'invalid_request'},400)}
  if(mode!=='trial'&&mode!=='apply')return json({ok:false,error:'invalid_mode'},400)
  const start=Date.now(),lock=randomUUID()
  let db:ReturnType<typeof createServerSupabase>|undefined,claimed=false,activeId:number|null=null,processed=0,changed=0
  try{
    db=createServerSupabase()
    const {data:state,error}=await db.from('phase2_group_worker_state').update({lock_token:lock,lock_at:new Date().toISOString(),updated_at:new Date().toISOString()}).eq('id','main').eq('mode',mode).is('lock_token',null).select('id').maybeSingle()
    if(error)throw new GroupAuditError('lock_unconfirmed')
    if(!state)return json({ok:false,error:'paused_or_busy'},409)
    claimed=true
    if(mode==='apply'){
      const trials=await db.from('phase2_group_worker_queue').select('status').eq('trial',true)
      if(trials.error||trials.data?.length!==6||trials.data.some(x=>x.status!=='verified'))throw new GroupAuditError('trial_required')
    }
    const client=createGroupWriter(process.env.COLORME_GROUP_WRITE_TOKEN??process.env.COLORME_ACCESS_TOKEN??'')
    let query=db.from('phase2_group_worker_queue').select('product_id,expected').eq('status','pending')
    if(mode==='trial')query=query.eq('trial',true)
    const {data:rows,error:loadError}=await query.order('product_id').limit(mode==='trial'?6:40)
    if(loadError||!rows)throw new GroupAuditError('queue_unavailable')
    for(const item of rows){
      // A complete GET/PUT/GET sequence has a reserved time budget.
      if(Date.now()-start>220000)break
      const check=await db.from('phase2_group_worker_state').select('mode,lock_token').eq('id','main').single()
      if(check.error||check.data?.lock_token!==lock||check.data?.mode!==mode)throw new GroupAuditError('worker_stopped')
      activeId=Number(item.product_id)
      const result=await client.update(activeId,async baseline=>{
        if(mode==='trial'){
          const b=baseline as {brandAdd:number[];priceAdd:number[];priceRemove:number[]}
          const expected=item.expected as typeof b
          if(JSON.stringify(b.brandAdd)!==JSON.stringify(expected.brandAdd)||JSON.stringify(b.priceAdd)!==JSON.stringify(expected.priceAdd)||JSON.stringify(b.priceRemove)!==JSON.stringify(expected.priceRemove))throw new GroupAuditError('trial_plan_changed')
        }
        const recorded=await db!.from('phase2_group_worker_queue').update({result:baseline,updated_at:new Date().toISOString()}).eq('product_id',activeId!).eq('status','pending').select('product_id').single()
        if(recorded.error||!recorded.data)throw new GroupAuditError('baseline_not_recorded')
      })
      const saved=await db.from('phase2_group_worker_queue').update({status:'verified',result,updated_at:new Date().toISOString()}).eq('product_id',activeId).eq('status','pending').select('product_id').single()
      if(saved.error||!saved.data)throw new GroupAuditError('verification_log_failed')
      processed++;if(result.changed)changed++
      activeId=null
    }
    const count=await db.from('phase2_group_worker_queue').select('product_id',{count:'exact',head:true}).eq('status','pending')
    if(count.error||count.count===null)throw new GroupAuditError('remaining_count_failed')
    // Trials always pause. An empty queue also pauses for independent final audit.
    const released=await db.from('phase2_group_worker_state').update({lock_token:null,lock_at:null,mode:mode==='trial'||count.count===0?'paused':mode,updated_at:new Date().toISOString(),last_error:null}).eq('id','main').eq('lock_token',lock).select('id').single()
    if(released.error||!released.data)throw new GroupAuditError('release_unconfirmed')
    return json({ok:true,mode,processed,changed,remaining:count.count})
  }catch(e){
    const code=e instanceof GroupAuditError?e.code:'worker_failed'
    // No retries or automatic recovery from an uncertain mutation.
    // On a failed durable record, keep the lock and require manual investigation.
    if(claimed&&db){
      try{
        if(activeId!==null){
          const saved=await db.from('phase2_group_worker_queue').update({status:'failed',updated_at:new Date().toISOString()}).eq('product_id',activeId).eq('status','pending')
          if(saved.error)throw Error()
        }
        await db.from('phase2_group_worker_state').update({mode:'paused',last_error:code,updated_at:new Date().toISOString()}).eq('id','main').eq('lock_token',lock)
      }catch{/* Retained lock prevents automatic restart. */}
    }
    console.error('Group worker stopped',{code,activeId,processed,changed})
    return json({ok:false,error:code,processed,changed},503)
  }
}
