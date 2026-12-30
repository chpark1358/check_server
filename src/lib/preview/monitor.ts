import { aggregateMonitor, type AuditSignal, type DocumentSignal, type SendSignal, type Period } from "@/lib/admin-monitor";

export function sampleMonitor(period:Period,now:number) {
  const id=(n:number)=>"00000000-1234-4000-8000-"+String(n).padStart(12,"0");
  const at=(hours:number)=>new Date(now-hours*3600000).toISOString();
  const audit:AuditSignal[]=[];
  const docs:DocumentSignal[]=[];
  const sends:SendSignal[]=[];
  for(let day=0;day<Number(period);day++){
    for(let i=0;i<12;i++){
      const failure=i===3 && day%3===0;
      audit.push({id:id(1000+day*20+i),created_at:at(24*day+i*1.85+.1),
        action:failure?"solution.checkup_failed":"solution.checkup",code:failure?"SOLUTION_RATE_LIMITED":null,
        elapsed:180+(i*71)%340,measured_in:"sample"});
    }
    for(let i=0;i<5;i++){
      const failed=i===1&&day%4===0,skipped=i===4;
      const created_at=at(24*day+i*4+1);
      const row={id:id(3000+day*10+i),created_at,pdf_status:skipped?"not_requested":failed?"failed":"success"};
      docs.push(row);
      audit.push({id:id(4000+day*10+i),created_at,action:"document.check_report.generate",converted:row.pdf_status,
        target_id:row.id,measured_in:"sample",elapsed:failed?60001:12400+i*318,code:failed?"PDF_CONVERTER_TIMEOUT":null});
    }
    sends.push({id:id(6000+day),created_at:at(24*day+4),status:"dry_run"});
    if(day===0)sends.push({id:id(7000),created_at:at(.5),status:"pending"});
  }
  const evidence=<T,>(rows:T[])=>({rows,total:rows.length,complete:true});
  const monitor=aggregateMonitor({audit:evidence(audit),documents:evidence(docs),sends:evidence(sends)},period,now,"sample",
    {google:"connected",crm:"session",sendAllowed:false,databaseMs:76,pdf:true});
  return { monitor, audit, docs, sends };
}
