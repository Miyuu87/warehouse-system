import { authorizePhase2Update } from '@/app/lib/phase2/cache'
import { auditChunk, parseAuditInput, GroupAuditError } from '@/app/lib/phase2/group-audit'

export const runtime='nodejs'
export const dynamic='force-dynamic'
export const maxDuration=240
const headers={'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow'}
const json=(value:unknown,status=200)=>Response.json(value,{status,headers})

export function GET(){return json({ok:false,error:'method_not_allowed'},405)}
export async function POST(request:Request) {
  const authorized=authorizePhase2Update(request.headers.get('authorization'),process.env.PHASE2_UPDATE_SECRET)
  if(authorized!=='authorized') return json({ok:false,error:'unauthorized'},401)
  try{
    const raw=await request.text()
    if(raw.length>512) return json({ok:false,error:'invalid_request'},400)
    const input=parseAuditInput(JSON.parse(raw||'{}'))
    const result=await auditChunk(input,process.env.COLORME_ACCESS_TOKEN??'')
    return json({ok:true,...result})
  }catch(error){
    const code=error instanceof GroupAuditError?error.code:error instanceof SyntaxError?'invalid_request':'audit_failed'
    console.error('Group audit failed',{code})
    return json({ok:false,error:code},code.startsWith('upstream_')?502:422)
  }
}
