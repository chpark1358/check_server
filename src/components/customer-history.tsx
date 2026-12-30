"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight, FileText, Search, RefreshCw, ExternalLink, Mail, ClipboardCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Status, safeTicketUrl, MailOutcomeDetails, type HistoryItem, type HistoryOverview } from "./history-panel";
import { formatCcRecipients } from "@/lib/ticket-send-presentation";
import { formatKst } from "@/lib/check-comparison";

type Kind = "all" | HistoryItem["type"];
type Candidate = { id:string; status:string; createdAt:string; title:string; ticketId:string|null };
type Context = {
  serial:string; companyName:string; lastCheck:string|null; lastDocument:string|null; lastTicket:string|null;
  ticketLookupFailed:boolean; lastEngineer?:string|null; related:{state:string;items:Candidate[];contact?:{requester:string;cc:string}};
};
export type CustomerPage=HistoryOverview & {customer?:Context};
type Props = {
  initial:string;
  suggestions:HistoryItem[];
  onClose:()=>void;
  load:(params:URLSearchParams,signal:AbortSignal)=>Promise<CustomerPage>;
  onCompare:(serial:string,name:string,id:string)=>void;
  onPdf:(id:string)=>void;
};
const types={all:"전체",check:"점검",document:"문서",mail:"발송"};
const date=(value?:string|null)=>value && Number.isFinite(Date.parse(value)) ? formatKst(value).slice(0,16):"기록 없음";
const serialOf=(v?:string|null)=>v && /^(?:LO)?\d{4,32}$/i.test(v.trim())?"LO"+v.trim().toUpperCase().replace(/^LO/,""):"";
function uniqueCustomers(list: HistoryItem[]) {
  const customers=new Map<string,string>();
  for (const item of list) {
    const serial=serialOf(item.serial);
    if(serial && (!customers.has(serial)|| !customers.get(serial)))customers.set(serial,item.companyName);
  }
  return [...customers];
}

export function CustomerHistory({initial,suggestions,onClose,load,onCompare,onPdf}:Props) {
  const [input,setInput]=useState(initial);
  const [request,setRequest]=useState<{term:string;kind:Kind;cursor?:string}>({term:initial,kind:"all"});
  const [waiting,setWaiting]=useState(Boolean(initial));
  const [problem,setProblem]=useState("");
  const [rows,setRows]=useState<HistoryItem[]>([]);
  const [next,setNext]=useState("");
  const [overview,setOverview]=useState<CustomerPage|null>(null);
  const currentLoad=useRef(load);
  const scroll=useRef<HTMLDivElement>(null);
  const serial=serialOf(request.term);
  useEffect(()=>{currentLoad.current=load;},[load]);

  useEffect(()=>{
    if(!request.term)return;
    const controller=new AbortController();
    const params=new URLSearchParams({range:"all",limit:serial?"20":"100",type:request.kind,sort:"newest",
      includeSummary:String(Boolean(serial && request.kind==="all" && !request.cursor))});
    if(serial)params.set("customerSerial",serial);
    else params.set("q",request.term);
    if(request.cursor)params.set("cursor",request.cursor);
    void currentLoad.current(params,controller.signal).then(page=>{
      if(controller.signal.aborted)return;
      if(serial && page.items.some(item=>serialOf(item.serial)!==serial))throw new Error("다른 시리얼의 기록이 있어 표시를 중단했습니다.");
      if(!request.cursor && serial && request.kind==="all")setOverview(page);
      setRows(old=>request.cursor?[...old,...page.items]:page.items);
      setNext(page.nextCursor || "");
    }).catch(err=>{if(!controller.signal.aborted)setProblem(err instanceof Error?err.message:"기록을 불러오지 못했습니다.");})
      .finally(()=>{if(!controller.signal.aborted)setWaiting(false);});
    return ()=>controller.abort();
  },[request,serial]);

  function search(value:string,kind:Kind="all",cursor?:string) {
    const term=value.trim();
    if(!term)return;
    if(!cursor) {
      setRows([]);setNext("");scroll.current?.scrollTo(0,0);
      if(kind==="all" || term!==request.term)setOverview(null);
    }
    setInput(term);setWaiting(true);setProblem("");setRequest({term,kind,cursor});
  }
  const ctx=overview?.customer;
  const totals=overview?.summary;
  const candidates=uniqueCustomers(request.term?rows:suggestions);
  const counts=totals ? {all:totals.checks+totals.documents+totals.mails,check:totals.checks,document:totals.documents,mail:totals.mails}:null;
  return <Dialog open onOpenChange={value=>{if(!value)onClose()}}>
    <DialogContent className="customer-history">
      <header><DialogTitle>고객사별 통합 이력</DialogTitle>
        <DialogDescription>본인 계정의 전체 기간 · 시리얼별 조회 · 한국 시간</DialogDescription>
        <form onSubmit={e=>{e.preventDefault();search(input)}}>
          <input aria-label="고객사 또는 정확한 시리얼" placeholder="고객사 이름 또는 시리얼" autoComplete="off" value={input} maxLength={125} onChange={e=>setInput(e.target.value)}/>
          <Button type="submit" disabled={!input.trim()}><Search/>조회</Button>
        </form>
      </header>
      <div className="customer-scroll" ref={scroll}>
        {!serial && <section className="customer-pick"><h3>{request.term?"검색된 시리얼":"현재 이력의 시리얼"}</h3>
          <p>같은 고객사에 서버가 여러 대라면 확인할 시리얼을 선택하세요.</p>
          {candidates.map(([key,name])=><button type="button" key={key} onClick={()=>search(key)}><strong>{name||"고객명 미기록"}</strong><span>{key}</span><ArrowRight size={15}/></button>)}
          {!waiting&&!problem&&!candidates.length && <p>{request.term?"시리얼이 확인된 고객사가 없습니다.":"고객사명이나 LO 뒤의 숫자 4자리 이상을 입력하세요."}</p>}
        </section>}
        {serial && <>
          <div className="customer-heading"><div><h3>{ctx?.companyName||"고객사 이력"}</h3><code>{serial}</code></div>
            <Button type="button" variant="outline" disabled={waiting} onClick={()=>search(serial)}><RefreshCw/>새로고침</Button></div>
          {ctx && <dl className="customer-kpis">{[
             ["최근 점검 조회",date(ctx.lastCheck)],["최근 문서 생성",date(ctx.lastDocument)],["최근 실제 티켓",ctx.ticketLookupFailed?"확인 실패":date(ctx.lastTicket)]
           ].map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
          {ctx && <div className="customer-hint">최근 문서 점검자　{ctx.lastEngineer || "기록 없음"}
            {ctx.related?.contact && <details><summary>현재 매핑 수신자 · 과거 요청과 다를 수 있음</summary>
              <p>수신　{ctx.related.contact.requester}</p><p>참조　{ctx.related.contact.cc || "없음"}</p>
            </details>}
          </div>}
          {counts && <div role="group" className="customer-tabs" aria-label="이력 유형">{(["all","check","document","mail"] as const).map(k=>
            <button type="button" key={k} aria-pressed={request.kind===k} onClick={()=>search(serial,k)}>{types[k]} <strong>{counts[k]}</strong></button>)}</div>}
          <p className="customer-hint">발송 건수에는 테스트와 실패가 포함됩니다. 실제 티켓 생성과 메일 수신은 별도로 확인하세요.</p>
          {ctx?.related && <details className="customer-legacy">
            <summary>시리얼 미확인 발송 기록{ctx.related.items.length?" · 조직 기준 참고 "+ctx.related.items.length+"건":""}</summary>
            <p>{ctx.related.state==="unavailable"?"연결 정보를 불러오지 못했습니다.":ctx.related.state==="ambiguous"?"여러 매핑이 같은 조직을 사용해 연결을 생략했습니다.":ctx.related.state==="unmapped"?"현재 시리얼의 고유한 조직 매핑이 없습니다.":"현재 매핑과 조직만 일치하는 최근 기록 최대 5건입니다."} 시리얼 근거가 없는 과거 기록은 위 집계와 목록에서 제외합니다.</p>
            {ctx.related.items.map(row=><p key={row.id}>{date(row.createdAt)} · {row.status==="success"?"티켓 생성":row.status==="dry_run"?"테스트":row.status==="failed"?"실패":"처리 대기"} · {row.title}</p>)}
          </details>}
          {!waiting&&!problem&&!rows.length && <p className="customer-message">이 시리얼에 연결된 {types[request.kind]} 기록이 없습니다.</p>}
          <ol className="customer-events">{rows.map(item=>{
            const Icon=item.type==="mail"?Mail:item.type==="check"?ClipboardCheck:FileText;
            const url=safeTicketUrl(item.ticketUrl);
            const pdf=item.type==="document"&&item.pdfStatus==="success"&&item.documentId;
            const expired=!(Date.parse(item.expiresAt||"")>Date.parse(overview?.appliedFilters?.asOf||""));
            return <li key={item.type+item.id} data-kind={item.type}>
              <span className="customer-icon"><Icon size={17} aria-hidden/></span>
              <div><div className="customer-event-head"><strong>{types[item.type]}</strong><Status item={item}/><time dateTime={item.createdAt}>{date(item.createdAt)}</time></div>
                <p>{item.type==="mail"?item.title:item.companyName||item.title}</p>
                {item.type==="check" && item.collectedAt && <small>실제 수집 {date(item.collectedAt)}</small>}
                {item.type==="document" && <small>{item.engineerName || "점검자 미기록"} · {pdf?expired?"PDF 만료":"PDF 보관 중":"PDF 미준비"}</small>}
                {item.type==="mail" && <small>참조 {formatCcRecipients(item)}</small>}
                <details><summary>기록 상세</summary><p>{item.summary}</p><MailOutcomeDetails item={item}/>
                  {item.type==="check" && item.status==="success" && <p>{item.metrics?.length?item.metrics.join(" · "):"이 기록에는 비교용 수치가 없습니다."}</p>}
                  {url && <a href={url} target="_blank" rel="noopener noreferrer">Zendesk 티켓 열기 <ExternalLink size={13}/></a>}
                </details>
                {pdf && !expired && <div className="customer-actions">
                  <Button variant="outline" type="button" onClick={()=>onPdf(pdf)}>PDF 미리보기</Button>
                  <Button variant="outline" type="button" onClick={()=>onCompare(serial,item.companyName,pdf)}>확인서 비교</Button>
                </div>}
              </div>
            </li>;
          })}</ol>
        </>}
        {waiting&&<p className="customer-message" role="status">이력을 불러오고 있습니다.</p>}
        {problem && <div role="alert" className="customer-message">{problem}<Button type="button" variant="outline" onClick={()=>search(request.term,request.kind,request.cursor)}>다시 시도</Button></div>}
        {!waiting&&!problem&&next&&<Button className="w-full" type="button" variant="outline" onClick={()=>search(request.term,request.kind,next)}>더 보기 · {rows.length}건 표시</Button>}
      </div>
    </DialogContent>
  </Dialog>;
}
