"use client";

import { Button } from "@/components/ui/button";
import { ArchiveRestore, Check, Loader2, Save } from "lucide-react";
import { isWork, mayRetryLookup, type BatchWork } from "@/lib/browser/batch-work";
import { formatKst } from "@/lib/check-comparison";
import type { useBatchWork } from "@/lib/browser/use-batch-work";

type Draft = ReturnType<typeof useBatchWork>;
export function BatchResume({ draft,work,onLoad,onRetry,onReset,busy }: {
  draft:Draft;work:BatchWork;onLoad:()=>void;onRetry:()=>void;onReset:()=>void;busy:boolean;
}) {
  const {savedAt,writing,message,stage,found}=draft;
  const source=found || work;
  const count=source.items.length;
  const pdf=source.items.filter(row=>row.document?.pdf).length;
  const held=source.items.filter(row=>row.hold).length;
  const sent=source.items.filter(row=>row.status==="sent").length;
  const unfinished=source.items.filter(mayRetryLookup);
  const selected=unfinished.filter(row=>row.selected);
  const modified=isWork(source);
  const time=savedAt?formatKst(new Date(savedAt).toISOString()):"";
  return <section className="resume-bar" data-alert={!!message || stage==="found" || held>0} aria-label="일괄 작업 저장 및 복구">
    <div className="min-w-0">
      <p role="status">{writing || stage==="waiting"? <Loader2 size={16} className="animate-spin motion-reduce:animate-none"/>:found?<ArchiveRestore size={17}/>:<Check size={16}/>}
        <strong>{stage==="waiting"?"저장 작업 확인 중":stage==="found"?"이전 작업을 이어서 할 수 있습니다":stage==="conflict"?"다른 창의 변경 확인":stage==="failed"?"저장소 연결 필요":writing?"저장 중":message?"저장 실패":savedAt?"자동 저장 완료":"이 브라우저에 자동 저장"}</strong>
        {time && <span>{time}</span>}
      </p>
      <small>{modified && (count ? "목록 "+count+"건 · PDF "+pdf+"건 · 처리 완료 "+sent+"건 · " : "입력 중인 작업 · ")}같은 계정·브라우저에서 마지막 저장 후 7일간 복구</small>
      {found && <small>복구 시 매핑과 판정을 다시 확인합니다. 조회·문서 생성·발송은 실행하지 않습니다.</small>}
      {held>0 && <small>결과 확인 전 보류 {held}건 · 문서함과 고객사 이력을 확인한 후 처리하세요.</small>}
      {message && <small role="alert">{message}</small>}
    </div>
    <div className="resume-buttons">
      {stage==="found" && <Button type="button" disabled={busy||writing} onClick={onLoad}>작업 복구</Button>}
      {draft.enabled && modified && <Button type="button" variant="outline" disabled={busy||writing} onClick={()=>void draft.save().catch(()=>{})}><Save/>지금 저장</Button>}
      {draft.enabled && unfinished.length>0 && <Button type="button" variant="outline" disabled={busy || !selected.length} onClick={onRetry}>선택 조회 재시도 {selected.length}/{unfinished.length}</Button>}
      {stage==="failed"||stage==="conflict" ? <Button type="button" variant="outline" disabled={busy} onClick={()=>{if(stage!=="conflict"||window.confirm("이 창의 변경을 버리고 최근 저장본을 불러올까요?"))draft.retry()}}>다시 불러오기</Button>
        : modified && <Button variant="ghost" type="button" disabled={busy||writing||stage==="waiting"} onClick={onReset}>새 작업</Button>}
    </div>
  </section>;
}
