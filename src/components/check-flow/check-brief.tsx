"use client";

import { useState } from "react";
import { ClipboardCheck, Copy, GitCompareArrows } from "lucide-react";
import { compareMetrics, formatKst, summarizeCheck } from "@/lib/check-comparison";
import type { CheckResult } from "./check-flow-panel";

export function CheckBrief({ result, flagged }: { result: CheckResult; flagged: boolean }) {
  const [copied, setCopied] = useState<"success" | "manual" | null>(null);
  const [all,setAll] = useState(false);
  const { lines, actions } = summarizeCheck(result);
  const previous = result.previous;
  const past = previous?.status === "ready" ? previous.snapshot : null;
  const rows = past ? compareMetrics(result,past) : [];
  const changes = rows.filter(row=>row.tone !== "same");
  const visible = all || !changes.length ? rows : changes;
  const note = [...lines,...actions.map(action=>"• " + action)].join("\n");
  async function copy() {
    try { await navigator.clipboard.writeText(note); setCopied("success"); }
    catch { setCopied("manual"); }
  }
  return <section className="check-brief" data-review={flagged} aria-label="점검 자동 요약">
    <div className="brief-title">
      <h3><ClipboardCheck size={17} aria-hidden/>점검 요약</h3>
      <button type="button" onClick={()=>void copy()}><Copy size={14} aria-hidden/>요약 복사</button>
    </div>
    {copied && <div role="status">{copied === "success" ? "시리얼과 점검 요약을 복사했습니다." :
      <label>직접 복사하세요<textarea aria-label="복사용 점검 요약" onFocus={e=>e.currentTarget.select()} value={note} readOnly rows={5} /></label>}</div>}
    {actions.length ? <ul>{actions.map((a,i)=><li key={i}>{a}</li>)}</ul> : <p>확인이 필요한 필수 점검 항목이 없습니다.</p>}
    {past ? <details className="brief-compare">
      <summary><GitCompareArrows size={16} aria-hidden/>이전 점검과 비교 <span>{changes.length ? changes.length + "개 항목 확인" : "변화 없음"}</span></summary>
      <div className="brief-controls">
        <span>이전 수집 {formatKst(past.at)}</span>
        {changes.length > 0 && <button type="button" aria-pressed={all} onClick={()=>setAll(x=>!x)}>{all ? "차이만 보기" : "전체 " + rows.length + "개 보기"}</button>}
      </div>
      <table aria-label="이전 점검과 현재 점검 지표">
        <thead><tr><th scope="col">항목</th><th scope="col">이전</th><th scope="col">현재</th><th scope="col">변화</th></tr></thead>
        <tbody>{visible.map(r=><tr key={r.key}><th scope="row">{r.label}</th><td>{r.before}</td><td>{r.after}</td><td data-tone={r.tone}>{r.change}</td></tr>)}</tbody>
      </table>
      <p>같은 계정·고객·시리얼에서 수집 시각이 다른 직전 기록을 비교합니다. %p는 사용률의 차이입니다.</p>
    </details> : <p className="brief-empty">{previous?.status === "unavailable" ? "이전 기록을 불러오지 못했습니다. 현재 점검 결과만 표시합니다." :
      previous?.status === "no-time" ? "수집 시각을 확인할 수 없어 비교에서 제외했습니다." :
      "비교 가능한 이전 수치가 없습니다. 다음 수집값부터 변화를 확인할 수 있습니다."}</p>}
  </section>;
}
