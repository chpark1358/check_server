import type { NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ApiError, apiOk, requireRole, withApiHandler } from "@/lib/server/api";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { getGoogleConnectionStatus } from "@/lib/server/google-oauth";
import { isRealZendeskSendAllowed } from "@/lib/env";
import { isPdfConverterEnabled } from "@/lib/server/document-converter";
import { readSolutionSessionFromRequest } from "@/lib/server/solution-auth";
import { aggregateMonitor, durationWindow, monitoredActions, type AuditSignal, type DocumentSignal,
  type Evidence, type SendSignal, type ConnectionFacts, type Source } from "@/lib/admin-monitor";

export const dynamic="force-dynamic";
export const runtime="nodejs";

const specs={
  audit:["audit_logs","id,created_at,action,target_id,code:metadata->>errorCode,retry_code:metadata->>code,phase:metadata->>phase,elapsed:metadata->>durationMs,measured_in:metadata->>measurementScope,converted:metadata->>pdfStatus,mode:metadata->>dryRun"],
  documents:["generated_documents","id,created_at,pdf_status"],
  sends:["ticket_sends","id,created_at,status,auto_solve_status"],
} as const;
const pageSize=500, maxRows=2500;
async function readWindow<T extends {id:string}>(db:SupabaseClient,source:Source,bounds:ReturnType<typeof durationWindow>):Promise<Evidence<T>> {
  const [table,columns]=specs[source];
  const rows:T[]=[];
  let total:number|null=null;
  const timeout=AbortSignal.timeout(10000);
  try{
    // Snapshot cutoff and ordered, bounded reads. Never present an incomplete page as the whole window.
    while(rows.length<maxRows){
      let query=db.from(table).select(columns,rows.length?{}:{count:"exact"})
        .gte("created_at",bounds.since).lte("created_at",bounds.asOf);
      if(source==="audit")query=query.in("action",monitoredActions);
      const page=await query.order("created_at",{ascending:false}).order("id",{ascending:false})
        .range(rows.length,rows.length+pageSize-1).abortSignal(timeout);
      if(page.error || !page.data)break;
      if(!rows.length)total=page.count;
      rows.push(...(page.data as unknown as T[]));
      if(total===null || rows.length>=total || page.data.length<pageSize)break;
    }
  }catch{ /* Other sources can still be inspected. */ }
  const unique=[...new Map(rows.map(r=>[r.id,r])).values()];
  return {rows:unique,total,complete:total!==null && rows.length===total && unique.length===total};
}

export function GET(request: NextRequest){
  return withApiHandler(request,async requestId=>{
    const auth=await requireRole(request,requestId,"admin");
    const period=request.nextUrl.searchParams.get("days")??"1";
    if(period!=="1"&&period!=="7"&&period!=="30")throw new ApiError(400,"INVALID_MONITOR_WINDOW","기간을 다시 선택하세요.");
    await enforceRateLimit("admin-monitor:"+auth.user.id,30,60000);
    const now=Date.now(), bounds=durationWindow(period,now);
    const googleStatus=getGoogleConnectionStatus("admin").then(r=>r.status).catch(()=>"unavailable" as const);
    let crm:ConnectionFacts["crm"]="unset";
    if(process.env.SOLUTION_API_BASE_URL?.trim()){
      try{readSolutionSessionFromRequest(request,auth.user.id);crm="session";}
      catch{crm="sign-in";}
    }
    const start=performance.now();
    const [audit,documents,sends]=await Promise.all([
      readWindow<AuditSignal>(auth.supabase,"audit",bounds),
      readWindow<DocumentSignal>(auth.supabase,"documents",bounds),
      readWindow<SendSignal>(auth.supabase,"sends",bounds),
    ]);
    const databaseMs=Math.round(performance.now()-start);
    const snapshot=aggregateMonitor({audit,documents,sends},period,now,process.env.VERCEL_ENV??"development",{
      sendAllowed:isRealZendeskSendAllowed(),pdf:isPdfConverterEnabled(),google:await googleStatus,crm,databaseMs,
    });
    const response=apiOk(requestId,{monitor:snapshot});
    response.headers.set("Cache-Control","private, no-store");
    response.headers.set("Vary","Authorization");
    return response;
  });
}
