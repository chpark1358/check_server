"use client";

import { useEffect, useRef, useState } from "react";
import { Activity, ChevronRight, CircleAlert, CircleCheck, Copy, Loader2, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { PreviewApi } from "@/lib/preview/api";
import { diagnosticRules, type MonitorReport, type Period, type Source, type ZendeskProbe } from "@/lib/admin-monitor";
import { observeCrmSession } from "@/lib/browser/crm-session-observer";

type Props={userId:string;active:boolean;accessToken:string;apiClient?:PreviewApi;probe:ZendeskProbe;onRecord:(source:Source,id:string)=>void};
const names:Record<Source,string>={audit:"감사 로그",documents:"문서 이력",sends:"발송 이력"};
const windows:Record<Period,string>={"1":"24시간","7":"7일","30":"30일"};
const sources:Source[]=["audit","documents","sends"];
const kst=(s:string)=>new Date(Date.parse(s)+32400000).toISOString().slice(5,16).replace("T"," ");
const duration=(ms:number|null)=>ms===null?"—":ms<1000?ms+" ms":(ms/1000).toFixed(2)+"초";
const number=(n:number)=>n.toLocaleString("ko-KR");
const topics={check:"CRM 조회",pdf:"PDF 변환",send:"실제 티켓 처리"};
const modes=["check","pdf","send"] as const;

type CrmProbe = "checking" | "session" | "sign-in" | "unset" | "unknown";
const crmLabels: Record<CrmProbe,string> = {
  checking: "확인 중", session: "세션 유효", "sign-in": "로그인 필요", unset: "설정 필요", unknown: "상태 확인 실패",
};

function useCrmProbe(active:boolean, userId:string, accessToken:string, reload:number, days:Period) {
  const [status,setStatus]=useState<CrmProbe>("checking");
  useEffect(()=>{
    if (!active) return;
    let controller: AbortController | undefined;
    let disposed = false;
    // Browser storage only signals when to recheck. Never infer validity from it.
    const observer = observeCrmSession(userId, () => {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      const timeout = window.setTimeout(()=>current.abort(), 10000);
      setStatus("checking");
      void fetch("/api/solution/session", {
        signal:current.signal, cache:"no-store", credentials:"same-origin",
        headers:{authorization:"Bearer "+accessToken},
      }).then(async response => {
        if (!response.ok) throw new Error("CRM session check unavailable");
        const result = await response.json();
        if (!result.ok || !["session","sign-in","unset"].includes(result.status)) throw new Error("Invalid session response");
        if (!disposed && controller===current) setStatus(result.status);
      }).catch(()=>{
        if (!disposed && controller===current) setStatus("unknown");
      }).finally(()=>window.clearTimeout(timeout));
    });
    return ()=>{disposed=true;observer.stop();controller?.abort();};
  },[active,userId,accessToken,reload,days]);
  return status;
}

export function AdminMonitor({userId,active,accessToken,apiClient,probe,onRecord}:Props){
  const [days,setDays]=useState<Period>("1");
  const [auto,setAuto]=useState(false);
  const [reload,setReload]=useState(0);
  const [data,setData]=useState<MonitorReport|null>(null);
  const [busy,setBusy]=useState(true);
  const [problem,setProblem]=useState("");
  const [latency,setLatency]=useState<number|null>(null);
  const [copied,setCopied]=useState("");
  const [filter,setFilter]=useState<Source|"all">("all");
  const live=useRef(0);
  const refresh=()=>setReload(n=>n+1);
  const crmStatus=useCrmProbe(active && !apiClient,userId,accessToken,reload,days);
  useEffect(()=>{
    if(!active)return;
    const controller=new AbortController(), version=++live.current;
    let disposed=false;
    const timer=window.setTimeout(()=>controller.abort(),18000);
    const run=async()=>{
      setBusy(true);setProblem("");setCopied("");
      const start=performance.now();
      const path="/api/admin/monitor?days="+days;
      try {
        const result=apiClient?await apiClient(path,{signal:controller.signal}):
          await fetch(path,{signal:controller.signal,headers:{authorization:"Bearer "+accessToken},cache:"no-store"}).then(async r=>{
            if(r.status===401||r.status===403)throw new Error("permission");
            if(!r.ok)throw new Error("http");
            return r.json();
          });
        if(disposed||live.current!==version)return;
        const response=result as {ok?:boolean;monitor?:MonitorReport};
        if(!response.ok||!response.monitor||response.monitor.period!==days)throw new Error("snapshot");
        setData(response.monitor);setLatency(Math.round(performance.now()-start));
      }catch(e){
        if(disposed||live.current!==version)return;
        setData(null);
        setProblem(e instanceof Error && e.message==="permission"?"로그인과 관리자 권한을 확인하세요.":"모니터링 정보를 읽지 못했습니다. 네트워크와 서비스 상태를 확인한 뒤 다시 조회하세요.");
      }finally{
        clearTimeout(timer);
        if(!disposed && live.current===version)setBusy(false);
      }
    };
    void run();
    return ()=>{disposed=true;clearTimeout(timer);controller.abort();};
  },[active,days,reload,accessToken,apiClient]);
  useEffect(()=>{
    if(!active || !auto || busy)return;
    const timer=window.setInterval(()=>{if(document.visibilityState==="visible")refresh();},60000);
    return ()=>clearInterval(timer);
  },[active,auto,busy]);
  if(!active)return null;
  const report=data?.period===days?data:null;
  const groups=report?.groups.filter(g=>filter==="all"||g.latest.source===filter)??[];
  const summary=report && [
    "관리자 모니터링 · "+windows[days]+" · "+kst(report.asOf)+" KST"+(apiClient?" · 가상 예시":""),
    "공유 DB · "+(report.partial?"일부 자료 조회 제한":"집계 완료"),
    "발송 모드 · "+(report.services.sendAllowed?"실제 발송 허용":"실제 발송 차단"),
    "진단 신호 "+report.issues+"건 · 우선 확인 "+report.urgent+"건",
    ...report.groups.map(({latest,count})=>[diagnosticRules[latest.cause][0],count+"건",kst(latest.at),latest.id].join(" · ")),
  ].join("\n");
  async function copy(){
    if(!summary)return;
    const sequence=live.current;
    try{await navigator.clipboard.writeText(summary);if(sequence===live.current)setCopied("진단 요약을 복사했습니다.");}
    catch{if(sequence===live.current)setCopied("직접 복사");}
  }
  return <section className="monitor" aria-label="서비스 모니터링" aria-busy={busy}>
    <div className="mon-toolbar">
      <div><h2>운영 모니터링</h2><p>{apiClient?"가상 자료 · 실제 연동 없음":"공유 DB · 전체 계정"}{report?" · "+kst(report.since)+" ~ "+kst(report.asOf)+" KST":""}</p></div>
      <div className="mon-tools">
        <div role="group" aria-label="모니터링 기간">{(["1","7","30"] as const).map(value=><button type="button" key={value} aria-pressed={value===days}
          onClick={()=>{setDays(value);setFilter("all")}}>{windows[value]}</button>)}</div>
        <label><input type="checkbox" checked={auto} onChange={e=>setAuto(e.target.checked)}/>1분 자동 갱신</label>
        <Button type="button" variant="outline" disabled={busy} onClick={refresh}><RefreshCw className={busy?"animate-spin motion-reduce:animate-none":""}/>새로고침</Button>
      </div>
    </div>
    {busy && <p className="mon-note" role="status"><Loader2 size={16} className="animate-spin motion-reduce:animate-none"/>선택 기간의 기록을 확인하는 중입니다.</p>}
    {problem && <p className="mon-alert" role="alert">{problem}</p>}
    {report && <>
      <div className="mon-summary" data-state={report.partial?"incomplete":report.urgent?"danger":report.issues?"warning":"ok"}>
        <div>{report.partial||report.issues?<CircleAlert size={21}/>:<CircleCheck size={21}/>}
          <strong>{report.partial?"일부 자료 확인 필요":report.issues?"진단 신호 "+report.issues+"건":"기록된 오류·지연 신호 없음"}</strong>
          {report.urgent>0 && <span>우선 확인 {report.urgent}건</span>}</div>
        <div><ShieldCheck size={16}/><b>{report.services.sendAllowed?"실제 발송 허용":"실제 발송 차단"}</b></div>
      </div>
      {report.partial && <p className="mon-alert" role="alert">{sources.filter(k=>!report.coverage[k].complete).map(k=>{
        const c=report.coverage[k];return names[k]+(c.total===null?" 조회 실패":" "+c.count+" / "+c.total+"건 확인");
      }).join(" · ")}. 자료별 최신 2,500건까지만 집계합니다. 누락된 자료의 지표는 확정하지 않습니다. 기간을 줄이거나 다시 조회하세요.</p>}
      <Summary report={report}/>
      <Connections crmStatus={apiClient ? report.services.crm : crmStatus} report={report} probe={probe} latency={latency} demo={!!apiClient}/>
      <div className="mon-columns">
        <section className="mon-card mon-issues">
          <header><h3>장애 진단</h3>
            <Button type="button" variant="outline" size="sm" onClick={()=>void copy()}><Copy/>진단 요약 복사</Button>
          </header>
          <div className="mon-source" role="group" aria-label="진단 분류">
            {(["all","audit","documents","sends"] as const).map(v=><button type="button" key={v} aria-pressed={filter===v} onClick={()=>setFilter(v)}>{v==="all"?"전체":names[v]}</button>)}
          </div>
          {copied && <div role="status">{copied==="직접 복사"?<textarea aria-label="복사용 진단 요약" value={summary??""} readOnly onFocus={e=>e.currentTarget.select()}/>:copied}</div>}
          {groups.length===0 && <p className="mon-empty">{report.partial?"조회된 범위에 해당 신호가 없습니다.":"해당 기간과 분류의 진단 신호가 없습니다."}</p>}
          {groups.map(({latest,count})=>{
            const [name,reason,action]=diagnosticRules[latest.cause];
            return <details key={report.asOf+latest.cause} className="mon-case" data-priority={latest.priority}>
              <summary><TriangleAlert size={16} aria-hidden/><span><b>{name}</b><small>{latest.priority===1?"우선 확인 · ":""}{names[latest.source]} · 최근 {kst(latest.at)}</small></span>
              <strong>{count}건</strong><ChevronRight className="mon-chevron" size={15}/></summary>
              <div><p>{reason}</p><p><b>확인 순서</b>　{action}</p>
               {latest.id && <code>기록 ID　{latest.id}</code>}
               {latest.id && <Button type="button" size="sm" variant="outline" onClick={()=>onRecord(latest.source,latest.id)}>최근 기록 열기<ChevronRight/></Button>}</div>
            </details>;
          })}
          <p>한 작업에서 여러 신호가 나올 수 있습니다. 진단은 최근 기록을 기준으로 하며 이후 해결 여부는 상세 이력에서 확인하세요.</p>
        </section>
        <div className="mon-right">
          <Trend report={report}/>
          <section className="mon-card mon-latency">
            <h3>처리 시간 <small>현재 배포 환경</small></h3>
            <table aria-label="업무별 처리 시간"><thead><tr>{["구간","표본","평균","P95"].map(h=><th scope="col" key={h}>{h}</th>)}</tr></thead>
            <tbody>{modes.map(key=>{
              const m=report.timings[key];return <tr key={key}><th scope="row">{topics[key]}</th><td>{m.samples}</td>
              {m.samples?<><td>{duration(m.average)}</td><td>{duration(m.p95)}</td></>:<td colSpan={2}>측정 전</td>}</tr>;
            })}</tbody></table>
            <p>처리 시간이 저장된 요청만 집계합니다. P95는 표본의 95%가 이 시간 안에 끝났다는 뜻입니다.</p>
          </section>
        </div>
      </div>
      <details className="mon-method"><summary>집계 기준과 한계</summary>
        <p>건수와 진단은 운영·Preview가 공유하는 DB 기준입니다. 처리 시간은 이 환경에서 새로 측정한 기록만 사용합니다. 자동 갱신은 화면을 보고 있을 때 집계만 다시 읽습니다.</p>
        <p>PDF 실패율은 기간 내 생성 문서의 현재 실패 건수를 성공과 실패 합계로 나눈 값입니다. 변환기 사용 불가와 미요청은 분모에서 제외합니다. 재시도는 같은 문서에 반영되므로 과거 시점의 실패율과 다를 수 있습니다.</p>
        <p>권한 확인은 조회 범위에 한정합니다. CRM 로그인 상태와 PDF 설정 여부만으로 외부 서비스의 가동 여부나 실제 발송 가능 여부를 확정하지 않습니다.</p>
        <p>{sources.map(k=>names[k]+" "+report.coverage[k].count+"건").join(" · ")}. 감사 로그는 진단에 필요한 이벤트만 사용합니다.</p>
      </details>
    </>}
  </section>;
}

function Summary({report:r}:{report:MonitorReport}) {
  const {coverage:c,docs:d,checks:a,sends:s}=r;
  const cards=[
    ["점검 조회",number(a.ok+a.failed)+"건","성공 "+a.ok+" · 실패 "+a.failed+" · 로그인 실패 "+a.loginFailed,c.audit.complete],
    ["PDF 실패율",d.failureRate===null?"자료 없음":d.failureRate+"%","실패 "+d.failed+" / "+d.attempts+"건 · 사용 불가 "+d.unavailable+" · 미요청 "+d.skipped,c.documents.complete],
    ["실제 티켓 생성",number(s.created)+"건","테스트 "+s.test+" · 처리 실패 "+s.failed+" · 대기 "+s.pending,c.sends.complete],
    ["자동 해결 확인",number(s.solveFailed+s.solveUnknown)+"건","실패 "+s.solveFailed+" · 미확정 "+s.solveUnknown,c.sends.complete],
  ] as const;
  return <dl className="mon-kpis">{cards.map(([title,value,hint,complete])=><div key={title}>
    <dt>{title}</dt><dd>{complete?value:"집계 보류"}</dd><small>{complete?hint:"자료가 일부 누락됐습니다."}</small></div>)}</dl>;
}

function Connections({crmStatus,report:r,probe,latency,demo}:{crmStatus:CrmProbe;report:MonitorReport;probe:ZendeskProbe;latency:number|null;demo:boolean}){
  const s=r.services;
  const conn={connected:"계정 연결됨",unconfigured:"설정 필요",disconnected:"연결 전",reauth_required:"재인증 필요",unavailable:"상태 확인 실패"};
  const zd={ready:"조회 가능",partial:"일부 제한",loading:"확인 중",error:"조회 실패",unset:"설정 필요",unavailable:"조회 실패"};
  const services=[
    ["Supabase",r.partial?"집계 확인 필요":"조회 성공","DB 왕복 "+duration(s.databaseMs),!r.partial],
    ["CRM",crmLabels[crmStatus],r.checks.lastSuccess?"최근 성공 "+kst(r.checks.lastSuccess):"기간 내 성공 미확인",crmStatus==="session"],
    ["Zendesk",zd[probe.state],probe.total?"조회 권한 "+probe.available+" / "+probe.total+(probe.verifiedAt&&Number.isFinite(Date.parse(probe.verifiedAt))?" · "+kst(probe.verifiedAt).slice(-5):""):"아래 연결 상태 참조",probe.state==="ready"],
    ["Google 시트",conn[s.google],"저장된 연결 기준",s.google==="connected"],
    ["PDF 변환",s.pdf?"설정 확인":"설정 필요","재시도 완료 "+r.checks.retries+" · 실패 "+r.checks.retryFailed,s.pdf],
  ] as const;
  return <section className="mon-card mon-services">
    <header><h3>연동 상태</h3><small>{demo?"가상 응답": "이번 모니터링 조회 "+duration(latency)}</small></header>
    <ul>{services.map(([name,value,detail,ok])=><li key={name} data-ok={ok}><strong>{name}</strong><span>{ok?<CircleCheck size={14}/>:<CircleAlert size={14}/>}{value}</span><small>{detail}</small></li>)}</ul>
  </section>;
}

function Trend({report:r}:{report:MonitorReport}){
  const [index,setIndex]=useState(-1);
  const max=Math.max(1,...r.trend.map(b=>Math.max(b.checks+b.documents+b.mail,b.issues)));
  const selected=r.trend[index]??r.trend.at(-1)!;
  return <section className="mon-card mon-trend">
    <header><h3><Activity size={17}/>처리 추이</h3><small>{r.period==="1"?"3시간":r.period==="7"?"하루":"3일"} 단위</small></header>
    <div className="mon-legend"><span>점검·문서·발송 처리</span><span>진단 신호</span></div>
    <div className="mon-plot" role="group" aria-label="시간대별 처리와 진단 신호">{r.trend.map((b,i)=>{
      const volume=b.checks+b.documents+b.mail;
      return <button type="button" key={b.from} aria-pressed={b===selected} onClick={()=>setIndex(i)}
        aria-label={kst(b.from)+"부터 처리 "+volume+"건, 진단 "+b.issues+"건"}><span>
        <i style={{height:(volume?Math.max(3,100*volume/max):0)+"%"}}/><i style={{height:(b.issues?Math.max(3,100*b.issues/max):0)+"%"}}/></span>
        <small>{r.period==="1"?kst(b.from).slice(6,8)+"시":kst(b.from).slice(3,5)+"일"}</small></button>;
    })}</div>
    <p aria-live="polite">{kst(selected.from)} ~ {kst(selected.to)}<br/>점검 {selected.checks} · 문서 {selected.documents} · 발송 처리 {selected.mail} · 진단 {selected.issues}</p>
  </section>;
}
