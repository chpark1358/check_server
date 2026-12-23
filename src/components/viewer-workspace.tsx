"use client";

import { useState } from "react";
import { BookOpen, ChevronDown, ContactRound, ShieldCheck } from "lucide-react";
import { WorkspaceShell } from "@/components/workspace-shell";
import { Button } from "@/components/ui/button";
import type { CustomerMailMapping } from "@/lib/browser/customer-mapping-save";

type Preferences = {
  defaultEngineerName: string;
  defaultServerModel: string;
  defaultIptablesStatus: "auto" | "Y" | "N";
  defaultAgentStatus: "auto" | "Y" | "N";
  defaultSendMode: string;
  defaultAutoSolved: boolean;
  mailBodyTemplate: string;
};
const flagLabel = { auto: "수집값 사용", Y: "정상", N: "이상" };

export function ViewerWorkspace({ email, preferences: p, onSignOut, readMappings }: {
  email: string;
  preferences: Preferences;
  onSignOut: () => void;
  readMappings: () => Promise<CustomerMailMapping[]>;
}) {
  const [rows, setRows] = useState<CustomerMailMapping[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  async function refresh() {
    if (loading) return;
    setLoading(true);
    setFailed(false);
    try { setRows(await readMappings()); }
    catch { setRows(null); setFailed(true); }
    finally { setLoading(false); }
  }
  const summary = [
    ["점검자", p.defaultEngineerName || "자동 선택"],
    ["서버 모델", p.defaultServerModel === "auto" ? "자동 판정" : p.defaultServerModel],
    ["Iptables 상태", flagLabel[p.defaultIptablesStatus]],
    ["에이전트 연결", flagLabel[p.defaultAgentStatus]],
    ["저장된 발송 기본값", p.defaultSendMode === "real" ? "실제 전송" : "테스트 전송"],
    ["발송 후 자동 해결", p.defaultAutoSolved ? "사용" : "사용 안 함"],
  ];
  return <WorkspaceShell role="viewer" tab="settings" preview={false} realSend={false}
    email={email} onSignOut={onSignOut} onTabChange={() => document.getElementById("workspace-content")?.focus()} busy={null}>
    <div className="mx-auto grid max-w-5xl gap-5" data-viewer-workspace="">
      <div className="flex items-start gap-3 rounded-xl border border-primary/20 bg-primary/5 p-4 text-sm leading-6">
        <ShieldCheck className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden/>
        <p>본인 계정에 저장된 설정과 담당자 매핑을 조회할 수 있습니다. 점검, 문서 생성, 메일 발송이나 설정 변경이 필요하면 관리자에게 업무 담당자 권한을 요청하세요.</p>
      </div>
      <section aria-labelledby="viewer-preferences" className="rounded-xl border bg-card">
        <h2 id="viewer-preferences" className="flex items-center gap-2 border-b px-5 py-4 text-base font-semibold"><BookOpen className="size-5 text-primary" aria-hidden/>개인 기본값</h2>
        <dl className="grid grid-cols-1 gap-x-9 px-5 py-2 sm:grid-cols-2">
          {summary.map(([name,value])=><div key={name} className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-b py-3 text-sm"><dt className="text-muted-foreground">{name}</dt><dd className="break-all font-medium">{value}</dd></div>)}
        </dl>
        <details className="group px-5 pb-3">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between text-sm font-medium">메일 본문 템플릿<ChevronDown className="size-4 group-open:rotate-180" aria-hidden/></summary>
          <p className="mb-2 whitespace-pre-wrap break-words rounded-lg bg-muted/50 p-4 text-sm leading-6">{p.mailBodyTemplate || "별도 템플릿을 저장하지 않았습니다."}</p>
        </details>
      </section>
      <section className="min-w-0 rounded-xl border bg-card" aria-labelledby="viewer-mappings" aria-busy={loading}>
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
          <h2 id="viewer-mappings" className="flex items-center gap-2 text-base font-semibold"><ContactRound className="size-5 text-primary" aria-hidden/>내 담당자 매핑{rows && <span className="text-sm font-normal text-muted-foreground">{rows.length}건</span>}</h2>
          <Button type="button" className="min-h-11" variant="outline" onClick={refresh} disabled={loading}>{loading ? "조회 중" : failed ? "다시 시도" : rows ? "새로고침" : "내 매핑 조회"}</Button>
        </div>
        {failed && <p role="alert" className="px-5 pb-4 text-sm text-destructive">매핑을 불러오지 못했습니다. 다시 시도하세요.</p>}
        {rows?.length === 0 && <p role="status" className="border-t px-5 py-6 text-sm text-muted-foreground">저장된 담당자 매핑이 없습니다.</p>}
        {!!rows?.length && <ul className="max-h-[50vh] divide-y overflow-y-auto border-t">{rows.map(row=>
          <li key={row.id} className="grid gap-3 break-all px-5 py-4 text-sm sm:grid-cols-[1fr_1.4fr_1.4fr]">
            <div><strong>{row.companyName || "고객사명 없음"}</strong><p className="mt-1 text-xs text-muted-foreground">{row.serial || "고객사 공통"}</p></div>
            <div><span className="text-xs text-muted-foreground">수신자</span><p>{row.requesterEmail}</p></div>
            <div><span className="text-xs text-muted-foreground">참조</span><p>{row.ccEmails || "없음"}</p></div>
          </li>)}</ul>}
      </section>
    </div>
  </WorkspaceShell>;
}
