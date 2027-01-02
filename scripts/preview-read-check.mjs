// Temporary, non-interactive, read-only verification for a single authorized Preview build.
// No handler, no user session, no stored responses. Never log raw provider errors or records.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
const require=createRequire(import.meta.url)
const env=process.env
const targets=[["2026-12-30T08:48:15.679527+00:00","95441f3f357e7ed2131d5c3709b562091840d1e39219689f27336712b7730a06"],["2026-12-22T08:07:54.377068+00:00","877ac69eed08a60c1eaf97f3bdefd7b33d1c95ea4cc777c5b2977b8ee7bbfa55"]]
const ok=bool=>{if(!bool)throw Error('precondition')}
const ms=()=>performance.now()
const round=x=>Math.round(x*10)/10
const print=data=>console.log('MATCH_REVIEW '+JSON.stringify(data))
const service=env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/$/,'')
const host='https://'+env.ZENDESK_SUBDOMAIN?.trim().toLowerCase()+'.zendesk.com'
let requests=0
async function get(path){
 const key=env.SUPABASE_SERVICE_ROLE_KEY
 const r=await fetch(service+path,{headers:{apikey:key,authorization:'Bearer '+key},method:'GET',redirect:'error',signal:AbortSignal.timeout(6500)})
 ok(r.ok);return r.json()
}
async function readCase([at,stamp]){
 const params=new URLSearchParams({select:'serial,company_name,actor_id',created_at:'eq.'+at,action:'eq.solution.checkup',limit:'2'})
 const rows=await get('/rest/v1/audit_logs?'+params)
 const row=rows[0]
 ok(rows.length===1 && /^LO\d{8}$/.test(row.serial) && createHash('sha256').update(at+'-'+row.serial).digest('hex')===stamp)
 return row
}
async function upstream(raw,init={}){
 const u=new URL(raw)
 ok(u.origin===host && !u.username && !u.password && ++requests<=90)
 const method=init.method??'GET'
 if(method==='GET')ok(/^\/api\/v2\/(search|organizations\/(?:\d+|autocomplete)|users\/search)\.json$/.test(u.pathname))
 else ok(method==='POST' && u.pathname==='/oauth/tokens' && JSON.parse(init.body).scope==='read')
 return fetch(u,{...init,redirect:'error',signal:AbortSignal.timeout(8500)})
}
function createReader(){
 const ts=require('typescript'),cache=new Map()
 const load=name=>{
   if(name==='server-only')return {}
   if(name==='@/lib/server/api')return {ApiError:Error,isRecord:v=>v && typeof v==='object'&&!Array.isArray(v)}
   if(name==='@/lib/env')return {isRealZendeskSendAllowed:()=>false}
   if(name.startsWith('node:'))return require(name)
   if(cache.has(name))return cache.get(name)
   ok(/^@\/lib\/[a-z/-]+$/.test(name))
   const text=readFileSync('src/'+name.slice(2)+'.ts','utf8')
   const js=ts.transpileModule(text,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText
   const mod={exports:{}}
   new Function('module','exports','require','fetch','console',js)(mod,mod.exports,load,upstream,{error(){},warn(){}})
   cache.set(name,mod.exports)
   return mod.exports
 }
 return {oauth:load('@/lib/server/zendesk-oauth'),zd:load('@/lib/server/zendesk'),timing:load('@/lib/server/request-timing')}
}
async function inspectUnresolved(row, index) {
  const digits = row.serial.slice(2)
  const variants = [ 'type:organization "LO-'+digits+'"', 'type:organization "LO '+digits+'"', 'type:organization external_id:'+digits ]
  const params=new URLSearchParams({select:'serial',user_id:'eq.'+row.actor_id,serial:'in.('+row.serial+','+digits+')',limit:'3'})
  const mappings=await get('/rest/v1/customer_mail_mappings?'+params)
  const {zd,oauth}=createReader()
  const access=await oauth.getZendeskOAuthAccessToken()
  const counts=[]
  for(const query of variants){
    const response=await upstream(host+'/api/v2/search.json?'+new URLSearchParams({query}),{method:'GET',headers:{authorization:'Bearer '+access}})
    ok(response.ok)
    const raw=await response.json()
    ok(Array.isArray(raw.results))
    counts.push(raw.results.length)
  }
  const base=String(row.company_name||'').normalize('NFKC').replace(/주식회사|\(주\)|㈜/g,'').trim()
  const lookup=base.length>=3&&base!==row.company_name ? (await zd.searchZendeskOrganizations(base)).length:null
  print({diagnosis:true,case:index+1,mappings:mappings.length,hyphen:counts[0],space:counts[1],external:counts[2],nameCheck:lookup})
}
async function review(rows){
 const signatures=new Map(), orgs=new Map(),first=new Map()
 for(const [group,order] of [[0,[0,1,1,0]],[1,[1,0,0,1]]]){
   const {zd,timing}=createReader()
   let n=0
   for(const i of order){
     const row=rows[i]
     const value={group,n:++n,case:i+1}
     const response=await timing.withSearchTiming(true,async()=>{
       const {match,issue,organizations}=await timing.measureTiming('org_lookup',()=>zd.matchZendeskOrganizations(row.company_name,row.serial))
       value.candidates=organizations.length
       value.exact=!!match&&!issue&&match.matched_serial===row.serial&&!match.serial_conflict
       value.blocked=!!issue
       if(value.exact){
         const users=await timing.measureTiming('user_lookup',()=>zd.getZendeskUsersByOrganization(String(match.id)))
         const chosen=users.find(x=>x.email)
         const sig=JSON.stringify([match.id,match.matched_serial,users.map(x=>[x.id,x.email,x.match_score,x.match_reason])])
         if(!signatures.has(i)){signatures.set(i,sig);orgs.set(i,String(match.id));first.set(i,chosen?.id)}
         value.stable=signatures.get(i)===sig
         value.recipients=users.filter(x=>x.email).length
         value.hasRecipient=!!chosen
         value.nameSame=match.name===row.company_name
         value.ranking=!!chosen&&!String(chosen.match_reason).includes('이력 조회 불가')
       }
       return new Response(null,{status:200})
     },'match')
     for(const m of response.headers.get('server-timing')?.matchAll(/([a-z_]+);dur=([\d.]+)/g)??[]){
       if(['server','org_lookup','user_lookup','oauth_max','by_name','by_serial','details','ranking','tickets','user_list'].includes(m[1]))value[m[1]+'_ms']=round(Number(m[2]))
     }
     print(value)
     await new Promise(resolve=>setTimeout(resolve,350))
   }
 }
 for (const i of [0,1]) if(!orgs.has(i)) await inspectUnresolved(rows[i],i)
 print({summary:true,requests,orgs:orgs.size,distinctOrgs:new Set(orgs.values()).size,distinctRecipients:new Set(first.values()).size})
}
async function compareService(actor){
 // Compare the two trusted admin read paths only. This is NOT a user login benchmark.
 ok(/^[a-f0-9-]{36}$/.test(actor))
 async function timed(path){
    const t=ms(), data=await get(path)
    return {data,ms:round(ms()-t)}
 }
 for(let n=0;n<8;n++)for(const parallel of (n%2?[true,false]:[false,true])){
    const t=ms()
    const a=()=>timed('/auth/v1/admin/users/'+actor)
    const b=()=>timed('/rest/v1/profiles?select=id,role&id=eq.'+actor+'&limit=1')
    const [auth,profile]=parallel?await Promise.all([a(),b()]):[await a(),await b()]
    ok(auth.data.id===actor && profile.data[0]?.id===actor && profile.data[0].role==='operator')
    print({profilePair:true,n:n+1,parallel,auth:auth.ms,profile:profile.ms,wall:round(ms()-t)})
 }
}
async function validate(){
 let step='start'
 try{
  ok(/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(service) && /^https:\/\/[a-z0-9-]+\.zendesk\.com$/.test(host))
  step='targets'
  const rows=await Promise.all(targets.map(readCase));ok(rows[0].serial!==rows[1].serial)
  step='zendesk'
  try { await review(rows) }catch{print({unavailable:step,requests})}
  step='privileged-read-comparison'
  await compareService(rows[0].actor_id)
  print({done:true})
 }catch{print({unavailable:step,requests})}
}
if(env.VERCEL_ENV==='preview' && env.VERCEL_GIT_COMMIT_REF==='codex/preview-sandbox' &&
  env.VERCEL_GIT_COMMIT_MESSAGE?.startsWith('Preview only - verify aligned directory match controls') &&
  env.ALLOW_REAL_ZENDESK_SEND!=='true' && Date.now()<Date.parse("2027-01-02T17:00:00Z"))await validate()
