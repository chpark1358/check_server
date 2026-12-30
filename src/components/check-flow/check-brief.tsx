"use client";

import { useState } from "react";
import { ClipboardCheck, Copy, Files, GitCompareArrows } from "lucide-react";
import { compareMetrics, formatKst, summarizeCheck } from "@/lib/check-comparison";
import type { CheckResult } from "./check-flow-panel";

export function CheckBrief({ result, flagged, onCustomer, onCompare }: { result: CheckResult; flagged: boolean; onCustomer?:()=>void; onCompare?:()=>void }) {
  const [copied,setCopied] = useState<"success" | "manual" | null>(null);
  const [all,setAll] = useState(false);
  const {lines,actions}=summarizeCheck(result);
  const previous=result.previous;
  const past=previous?.status==="ready" ? previous.snapshot : null;
  const rows=past ? compareMetrics(result,past) : [];
  const changes=rows.filter(row=>row.tone!=="same");
  const visible=all ? rows : changes.slice(0,4);
  const note=[...lines,...actions.map(action=>"• "+action)].join("\n");
  const actionsOnly=actions.filter(a=>!a.startsWith("이전 대비 "));
  async function copy() {
    try { await navigator.clipboard.writeText(note); setCopied("success"); }
    catch { setCopied("manual"); }
  }
  return <section className="check-brief" data-review={flagged} aria-label="점검 자동 요약">
    <div className="brief-title">
      <h3><ClipboardCheck size={17} aria-hidden/>점검 요약</h3>
      <button type="button" onClick={()=>void copy()}><Copy size={14} aria-hidden/>요약 복사</button>
    </div>
    {copied && <div role="status">{copied==="success"?"시리얼과 점검 요약을 복사했습니다.":
      <label>직접 복사하세요<textarea aria-label="복사용 점검 요약" onFocus={e=>e.currentTarget.select()} value={note} readOnly rows={5}/></label>}</div>}
    {actionsOnly.length ? <ul>{actionsOnly.map((a,i)=><li key={i}>{a}</li>)}</ul> : <p>필수 점검 항목이 모두 정상입니다.</p>}
    <div className="brief-compare">
      <div className="brief-title">
        <div><h3><GitCompareArrows size={16} aria-hidden/>이전 점검과 비교</h3>
          {past && <p>{formatKst(past.at)} 수집 · {changes.length ? changes.length+"개 항목 확인" : "변화 없음"}</p>}</div>
        <div className="brief-actions">{onCustomer && <button type="button" onClick={onCustomer}>고객사 이력</button>}
        {onCompare && <button type="button" className="compare-pdf-button" onClick={onCompare}><Files size={16} aria-hidden/>확인서 이미지 비교</button>}
        </div>
      </div>
      {past ? <>
        {visible.length>0 && <table aria-label="이전 점검과 현재 점검 지표">
          <thead><tr><th scope="col">항목</th><th scope="col">이전</th><th scope="col">현재</th><th scope="col">변화</th></tr></thead>
          <tbody>{visible.map(r=><tr key={r.key}><th scope="row">{r.label}</th><td>{r.before}</td><td>{r.after}</td><td data-tone={r.tone}>{r.change}</td></tr>)}</tbody>
        </table>}
        <div className="brief-controls">
          <span>{!all && changes.length>4 ? "외 "+(changes.length-4)+"개 · " : ""}%p는 사용률 차이입니다.</span>
          <button type="button" aria-expanded={all} onClick={()=>setAll(x=>!x)}>{all?"요약만 보기":"전체 "+rows.length+"개 보기"}</button>
        </div>
      </> : <p className="brief-explain">{previous?.status==="unavailable" ? "이전 수치 조회에 실패했습니다. 현재 결과만 표시합니다." :
        previous?.status==="no-time" ? "수집 시각을 확인할 수 없어 수치 비교에서 제외했습니다." :
        "비교할 이전 수치가 없습니다. 새로운 수집값이 쌓이면 달라진 항목을 먼저 보여드립니다."}</p>}
    </div>
  </section>;
}
