// Aggregate only whitelisted audit fields. Raw messages, request bodies, filenames,
// credentials, serials and contact details must never enter the diagnostic report.
export type Period = "1" | "7" | "30";
export type Source = "audit" | "documents" | "sends";
export type Measure = "check" | "pdf" | "send";
export type AuditSignal = { id:string; created_at:string; action:string; target_id?:string|null; code?:string|null;
  retry_code?:string|null; phase?:string|null; elapsed?:string|number|null; measured_in?:string|null;
  converted?:string|null; mode?:string|null };
export type DocumentSignal = {id:string; created_at:string; pdf_status:string};
export type SendSignal = {id:string; created_at:string; status:string; auto_solve_status?:string|null};
export type Evidence<T> = {rows:T[]; total:number|null; complete:boolean};
export type SourceData = {audit:Evidence<AuditSignal>;documents:Evidence<DocumentSignal>;sends:Evidence<SendSignal>};
export type ConnectionFacts = {
  sendAllowed:boolean; crm:"unset"|"session"|"sign-in"|"unknown"; pdf:boolean;
  google:"connected"|"disconnected"|"reauth_required"|"unavailable"|"unconfigured"; databaseMs:number;
};
export type ZendeskProbe = {state:"loading"|"ready"|"partial"|"unavailable"|"error"|"unset";available:number;total:number;verifiedAt?:string};
export const monitoredActions = [
  "solution.login","solution.login_failed","solution.checkup","solution.checkup_failed",
  "document.check_report.generate","document.check_report.pdf_retry.success",
  "document.check_report.pdf_retry.failed","document.check_report.pdf_retry.recovery_needed",
  "zendesk.ticket.send","zendesk.ticket.send_failed","zendesk.ticket.send_result_unknown",
  "admin.user.invite_failed","admin.user.invite_profile_failed",
];
export const diagnosticRules = {
  unknownSend:["전송 결과 미확정","전송 요청의 완료 여부가 기록되지 않았습니다.","기존 티켓과 발송 이력을 먼저 대조하세요. 확인 전에는 다시 보내지 마세요."],
  pending:["발송 대기 10분 경과","요청이 처리 중이거나 완료 응답이 기록되지 않았습니다.","담당자에게 처리 상태를 확인하고 Zendesk에 같은 티켓이 있는지 확인하세요."],
  failedSend:["발송 처리 실패","발송 처리 내역에 실패가 기록됐습니다.","실패한 요청의 조직·수신자와 Zendesk 권한을 확인하고, 기존 티켓을 먼저 찾으세요."],
  solve:["티켓 생성 후 해결 실패","티켓은 생성됐지만 자동 해결을 완료하지 못했습니다.","기존 티켓의 필수 필드와 해결 권한을 확인하세요. 티켓을 다시 만들지 마세요."],
  solveUnknown:["자동 해결 결과 미확정","티켓은 생성됐지만 자동 해결 응답을 확정하지 못했습니다.","기존 티켓의 현재 상태를 확인하세요. 재발송하지 마세요."],
  storage:["PDF 저장 상태 확인","PDF 재시도 중 저장소와 문서 기록의 일치 여부를 확인하지 못했습니다.","문서함의 파일과 보관 상태를 확인하세요. 동일한 문서를 중복 생성하지 마세요."],
  converter:["PDF 변환기 사용 불가","변환 서비스를 사용할 수 없는 상태로 기록됐습니다.","변환기 설정과 사용 가능 여부를 확인한 뒤 문서함에서 PDF만 다시 시도하세요."],
  pdfAuth:["PDF 서비스 인증 실패","변환 요청의 인증 오류가 기록됐습니다.","변환 서비스 계정의 사용 권한과 인증 설정을 점검하세요."],
  pdfTimeout:["PDF 응답 지연","제한 시간 안에 변환 결과가 도착하지 않았습니다.","서비스 상태와 사용 한도를 확인한 뒤 기존 DOCX에서 PDF만 다시 시도하세요."],
  pdfTransfer:["PDF 파일 전송 오류","변환기 연결 또는 변환 파일 전송에 실패했습니다.","변환 서비스의 접근 상태와 저장소를 확인하세요. 원본 DOCX는 유지하세요."],
  conversion:["PDF 변환 실패","사용 가능한 PDF가 생성되지 않았습니다.","기존 DOCX를 확인한 뒤 문서함에서 PDF만 다시 시도하세요."],
  retry:["PDF 재시도 실패","재시도 실패가 기록됐습니다. 이후 성공했을 수 있습니다.","현재 문서 상태를 먼저 확인하세요. 완성된 PDF를 다시 만들 필요는 없습니다."],
  credentials:["CRM 로그인 정보 불일치","기록 당시 아이디 또는 비밀번호를 확인하지 못했습니다.","아이디와 입력 언어를 확인하세요. 최근 로그인이 성공했다면 현재 장애와 구분하세요."],
  restricted:["CRM 계정·권한 제한","로그인 계정이 제한되었거나 업무 조회 권한이 부족합니다.","계정 상태와 점검 조회 권한을 확인하세요. 같은 요청을 반복하지 마세요."],
  upstream:["CRM 연결·서버 오류","연결 실패 또는 상위 서비스 오류가 기록됐습니다.","CRM 서비스와 네트워크 상태를 확인한 뒤 미완료 항목만 다시 조회하세요."],
  loginLimit:["CRM 로그인 시도 제한","로그인 시도 횟수가 제한됐습니다.","로그인을 잠시 중지하고 제한이 풀린 뒤 다시 연결하세요."],
  auth:["CRM 인증 확인","CRM 인증 또는 세션 오류가 기록됐습니다.","계정 상태를 점검하고 점검 데이터 탭에서 CRM에 다시 연결하세요."],
  limit:["CRM 요청 제한","짧은 시간에 여러 조회가 발생했습니다.","잠시 기다린 뒤 미완료 항목만 조회하세요."],
  data:["점검 응답 확인","응답 데이터가 잘못됐거나 시리얼을 확인하지 못했습니다.","시리얼을 확인하고 CRM에서 해당 서버의 수집 결과를 대조하세요."],
  check:["점검 조회 실패","CRM에서 정상 점검 결과를 가져오지 못했습니다.","CRM 연결과 대상 시리얼을 확인한 뒤 해당 항목만 조회하세요."],
  account:["초대 또는 권한 등록 실패","신규 사용자 처리 중 오류가 발생했습니다.","사용자 목록과 프로필 권한을 확인한 뒤 초대 중복 여부를 점검하세요."],
} as const;

export type Cause=keyof typeof diagnosticRules;
export type Diagnostic={cause:Cause;source:Source;id:string;at:string;priority:1|2};
const refPattern=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const DAY=86400000;
export const durationWindow=(range:Period,now:number)=>({since:new Date(now-Number(range)*DAY).toISOString(),asOf:new Date(now).toISOString()});

function timing(values:number[]){
  if(!values.length)return {samples:0,average:null,p95:null,max:null};
  values.sort((a,b)=>a-b);
  return {samples:values.length,average:Math.round(values.reduce((a,b)=>a+b,0)/values.length),
    p95:values[Math.ceil(values.length*.95)-1],max:values[values.length-1]};
}
function loginCause(code:string):Cause {
  switch(code) {
    case "SOLUTION_LOGIN_USER_NOT_FOUND":
    case "SOLUTION_LOGIN_PASSWORD_INVALID":
    case "SOLUTION_LOGIN_INVALID":return "credentials";
    case "SOLUTION_LOGIN_ACCOUNT_RESTRICTED":
    case "SOLUTION_LOGIN_FORBIDDEN":return "restricted";
    case "SOLUTION_LOGIN_RATE_LIMITED":return "loginLimit";
    case "SOLUTION_API_UNREACHABLE":
    case "SOLUTION_LOGIN_UPSTREAM_FAILED":return "upstream";
    default:return "auth";
  }
}
function crmCause(code:string):Cause{
  if(/AUTH|LOGIN|SESSION|CREDENTIAL|FORBIDDEN/.test(code)) return "auth";
  if(/RATE_LIMIT/.test(code))return "limit";
  if(/SERIAL|INVALID_RESPONSE|NOT_FOUND/.test(code)) return "data";
  return "check";
}
function pdfCause(code:string):Cause {
  if(code==="PDF_CONVERTER_AUTH_FAILED")return "pdfAuth";
  if(code==="PDF_CONVERTER_TIMEOUT")return "pdfTimeout";
  if(/^PDF_CONVERTER_(UPLOAD_FAILED|DOWNLOAD_FAILED|UNREACHABLE)$/.test(code))return "pdfTransfer";
  return "conversion";
}
export function aggregateMonitor(input:SourceData,period:Period,now:number,environment:string,services:ConnectionFacts) {
  const {since,asOf}=durationWindow(period,now);
  const start=Date.parse(since);
  const bins=period==="1"?8:period==="7"?7:10;
  const size=(now-start)/bins;
  const trend=Array.from({length:bins},(_,i)=>({from:new Date(start+i*size).toISOString(),to:new Date(start+(i+1)*size).toISOString(),checks:0,documents:0,mail:0,issues:0}));
  const bucket=(at:string)=>trend[Math.min(bins-1,Math.floor((Date.parse(at)-start)/size))];
  const diagnostics:Diagnostic[]=[];
  function record(cause:Cause,source:Source,row:{id:string;created_at:string},priority:1|2=2){
    const b=bucket(row.created_at);
    if(!b)return;
    b.issues++;
    diagnostics.push({cause,source,id:refPattern.test(row.id)?row.id:"",at:row.created_at,priority});
  }
  const ms:Record<Measure,number[]>={check:[],pdf:[],send:[]};
  const checks={ok:0,failed:0,loginFailed:0,retries:0,retryFailed:0,lastSuccess:null as string|null};
  const docs={ready:0,failed:0,unavailable:0,skipped:0,other:0};
  const sends={created:0,test:0,failed:0,pending:0,delayed:0,solveFailed:0,solveUnknown:0,other:0};
  const pdfErrors=new Map<string,string>();
  for(const row of input.audit.rows){
    const b=bucket(row.created_at);if(!b)continue;
    const code=row.code || row.retry_code || "";
    let metric:Measure|undefined;
    switch(row.action){
      case "solution.checkup":
        metric="check";checks.ok++;b.checks++;
        if(!checks.lastSuccess||Date.parse(row.created_at)>Date.parse(checks.lastSuccess))checks.lastSuccess=row.created_at;
        break;
      case "solution.checkup_failed":
        metric="check";checks.failed++;b.checks++;record(crmCause(code),"audit",row);break;
      case "solution.login_failed":checks.loginFailed++;record(loginCause(code),"audit",row);break;
      case "document.check_report.generate":
        if(row.converted==="success"||row.converted==="failed")metric="pdf";
        if(row.converted==="failed" && row.target_id&&!pdfErrors.has(row.target_id))pdfErrors.set(row.target_id,code);
        break;
      case "document.check_report.pdf_retry.success":checks.retries++;metric="pdf";break;
      case "document.check_report.pdf_retry.failed":
        checks.retries++;checks.retryFailed++;
        if(row.phase==="conversion"&&code!=="PDF_CONVERTER_NOT_CONFIGURED")metric="pdf";
        if(row.target_id&&!pdfErrors.has(row.target_id))pdfErrors.set(row.target_id,code);
        record("retry","audit",row);break;
      case "document.check_report.pdf_retry.recovery_needed":record("storage","audit",row,1);break;
      case "zendesk.ticket.send_result_unknown":record("unknownSend","audit",row,1);break;
      case "zendesk.ticket.send":
      case "zendesk.ticket.send_failed":
        if(row.mode==="false")metric="send";
        break;
      case "admin.user.invite_failed":
      case "admin.user.invite_profile_failed":record("account","audit",row);break;
    }
    if(metric && row.measured_in===environment && row.elapsed!=null && String(row.elapsed).trim()!==""){
      const value=Number(row.elapsed);
      if(Number.isFinite(value)&&value>=0&&value<=3600000)ms[metric].push(Math.round(value));
    }
  }
  for(const row of input.documents.rows){
    const b=bucket(row.created_at);if(!b)continue;b.documents++;
    switch(row.pdf_status){
      case "success":docs.ready++;break;
      case "failed":docs.failed++;record(pdfCause(pdfErrors.get(row.id)??""),"documents",row);break;
      case "not_requested":docs.skipped++;break;
      case "unavailable":docs.unavailable++;record("converter","documents",row);break;
      default:docs.other++;
    }
  }
  for(const row of input.sends.rows){
    const b=bucket(row.created_at);if(!b)continue;b.mail++;
    switch(row.status){
      case "dry_run":sends.test++;break;
      case "success":
        sends.created++;
        if(row.auto_solve_status==="failed"){sends.solveFailed++;record("solve","sends",row)}
        if(row.auto_solve_status==="unknown"){sends.solveUnknown++;record("solveUnknown","sends",row)}
        break;
      case "failed":sends.failed++;record("failedSend","sends",row);break;
      case "pending":
        sends.pending++;
        if(now-Date.parse(row.created_at)>=600000){sends.delayed++;record("pending","sends",row,1);}
        break;
      default:sends.other++;
    }
  }
  const coverage=Object.fromEntries((["audit","documents","sends"] as const).map(k=>[k,{
    count:input[k].rows.length, total:input[k].total, complete:input[k].complete,
  }])) as Record<Source,{count:number;total:number|null;complete:boolean}>;
  const partial=Object.values(coverage).some(x=>!x.complete);
  const attempts=docs.ready+docs.failed;
  const failureRate=attempts&&coverage.documents.complete?Math.round(docs.failed*1000/attempts)/10:null;
  const grouped=new Map<Cause,{latest:Diagnostic;count:number}>();
  for(const item of diagnostics){
    const prev=grouped.get(item.cause);
    grouped.set(item.cause,{latest:prev&&Date.parse(prev.latest.at)>Date.parse(item.at)?prev.latest:item,count:(prev?.count??0)+1});
  }
  return {period,asOf,since,services,checks,docs:{...docs,attempts,failureRate},sends,coverage,partial,trend,
    timings:{check:timing(ms.check),pdf:timing(ms.pdf),send:timing(ms.send)},
    issues:diagnostics.length,urgent:diagnostics.filter(x=>x.priority===1).length,
    groups:[...grouped.values()].sort((a,b)=>a.latest.priority-b.latest.priority||b.count-a.count||Date.parse(b.latest.at)-Date.parse(a.latest.at))};
}
export type MonitorReport=ReturnType<typeof aggregateMonitor>;
