"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { Session } from "@supabase/supabase-js";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { observePersistedSession } from "@/lib/supabase/session-observer";
import { Button } from "@/components/ui/button";
import { runSearchLoad, type SearchLoadReport, type SearchLoadProgress, type SearchTransportInput, type SearchTransportResult } from "@/lib/validation/search-load";
import { readSearchResponse } from "@/lib/validation/search-response";
import { inspectOwnedPdf } from "@/lib/validation/document-access";
import { compareDirectory, pairedSerials, summarizeDirectory, type DirectorySample } from "@/lib/validation/match-compare";

type Role = "admin" | "operator" | "viewer";
type Probe = { name: string; expected: string; actual: string; pass: boolean; ms: number; note?: string };
// Cross-account denial must still use a known foreign ID, never a row from the caller’s own list.
const foreignDocumentId = "efa0c196-6d8e-42f2-afcc-316f66d4c83b";
const knownPreviewHost = "check-server-site-git-codex-pre-778fb5-chpark425-3494s-projects.vercel.app";

export function PreviewValidationConsole() {
  const [session, setSession] = useState<Session | null>(null);
  const [restoring, setRestoring] = useState(true);
  const [role, setRole] = useState<Role | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [probes, setProbes] = useState<Probe[]>([]);
  const [report, setReport] = useState<SearchLoadReport | null>(null);
  const [progress, setProgress] = useState<SearchLoadProgress | null>(null);
  const [comparisonLabel, setComparisonLabel] = useState<"baseline" | "optimized">("baseline");
  const [pairText,setPairText] = useState("");
  const [candidateFirst,setCandidateFirst] = useState(true);
  const [pairRows,setPairRows] = useState<DirectorySample[]>([]);
  const [pairDone,setPairDone] = useState(0);
  const [pairActive,setPairActive] = useState(false);
  const sessionRef = useRef<Session | null>(null);
  const runController = useRef<AbortController | null>(null);
  const runLock = useRef(false);

  useEffect(() => {
    let active = true;
    let stop: (() => void) | undefined;
    try {
      const client = createBrowserSupabaseClient();
      stop = observePersistedSession(client.auth, next => {
        if (sessionRef.current?.user.id !== next?.user.id) {
          runController.current?.abort(); runController.current = null; runLock.current = false;
          setBusy(false); setProbes([]); setReport(null); setProgress(null); setRole(null);
          setPairText("");setPairRows([]);setPairDone(0);setPairActive(false);
        }
        sessionRef.current = next; setSession(next); setRestoring(false);
      }, () => { setError("로그인 상태를 복원하지 못했습니다."); setRestoring(false); });
    } catch { queueMicrotask(() => { if (active) { setError("로그인 설정을 확인할 수 없습니다."); setRestoring(false); } }); }
    return () => { active = false; stop?.(); runController.current?.abort(); runController.current = null; };
  }, []);

  useEffect(() => {
    if (!session?.access_token) return;
    const controller = new AbortController();
    void fetch("/api/health", { headers: { authorization: `Bearer ${session.access_token}` }, cache: "no-store", signal: controller.signal })
      .then(async response => {
        const data = await response.json();
        if (!response.ok || !["viewer", "operator", "admin"].includes(data.role)) throw new Error("로그인을 확인해 주세요.");
        if (!controller.signal.aborted) setRole(data.role);
      }).catch(() => { if (!controller.signal.aborted) setError("로그인을 확인해 주세요."); });
    return () => controller.abort();
  }, [session?.access_token]);

  function start() {
    if (runLock.current) return null;
    if (location.hostname !== knownPreviewHost && !["localhost", "127.0.0.1"].includes(location.hostname)) {
      setError("고정 Preview 주소에서만 검증할 수 있습니다."); return null;
    }
    if (!sessionRef.current || !role) { setError("현재 계정의 역할을 먼저 확인해 주세요."); return null; }
    runLock.current = true; setBusy(true); setError(null);
    const controller = new AbortController(); runController.current = controller;
    return { controller, userId: sessionRef.current.user.id };
  }
  function isCurrent(run: { controller: AbortController; userId: string }) { return runController.current === run.controller && sessionRef.current?.user.id === run.userId; }
  function finish(run: { controller: AbortController; userId: string }) { if (!isCurrent(run)) return; runLock.current = false; setBusy(false); runController.current = null; }

  async function verifyRoles() {
    const run = start(); if (!run) return;
    setProbes([]);
    const collected: Probe[] = [];
    const add = (row: Probe) => { if (isCurrent(run)) { collected.push(row); setProbes([...collected]); } };
    const cases = [
      { name: "비로그인 · 상태 조회", path: "/api/health", authenticated: false, expected: 401 },
      { name: "비로그인 · 문서 조회", path: "/api/documents?limit=1", authenticated: false, expected: 401 },
      { name: "비로그인 · 관리자 조회", path: "/api/admin/overview?section=audit&limit=1", authenticated: false, expected: 401 },
      { name: "현재 계정 · 상태 조회", path: "/api/health", authenticated: true, expected: 200 },
      { name: "현재 계정 · 개인 설정", path: "/api/user/preferences", authenticated: true, expected: 200 },
      { name: "현재 계정 · 문서 목록", path: "/api/documents?limit=1&q=24123103", authenticated: true, expected: role === "viewer" ? 403 : 200 },
      { name: "현재 계정 · 통합 이력", path: "/api/history/overview?limit=1&range=7d&q=24123103", authenticated: true, expected: role === "viewer" ? 403 : 200 },
      { name: "현재 계정 · 최근 발송 이력", path: "/api/history/ticket-sends?limit=1", authenticated: true, expected: role === "viewer" ? 403 : 200 },
      { name: "현재 계정 · 관리자 조회", path: "/api/admin/overview?section=audit&limit=1&range=7", authenticated: true, expected: role === "admin" ? 200 : 403 },
      ...(role === "admin" ? [] : [{ name: "타인 문서 · 접근 차단", path: `/api/documents/${foreignDocumentId}/download?type=pdf`, authenticated: true, expected: 403 }]),
    ];
    try {
      for (const item of cases) {
        if (run.controller.signal.aborted || sessionRef.current?.user.id !== run.userId) throw new Error("검증이 중단되었습니다.");
        const begin = performance.now();
        const fileAccess = item.path.includes("/download?type=pdf");
        // Keep the user's Vercel deployment-protection cookie. App authentication
        // uses only Authorization, which is absent for the unauthenticated cases.
        // The download API authorizes the caller then redirects to a signed
        // Storage URL. Observe that redirect without following or exporting it.
        const response = await fetch(item.path, { method: "GET", credentials: "same-origin", cache: "no-store", redirect: fileAccess ? "manual" : "error", signal: AbortSignal.any([run.controller.signal, AbortSignal.timeout(10000)]), headers: item.authenticated ? { authorization: `Bearer ${sessionRef.current.access_token}` } : {} });
        const text = response.headers.get("content-type")?.includes("application/json") ? await response.text() : null;
        if (text === null) await response.arrayBuffer();
        let ownerMismatch = false;
        if (response.status === 200 && item.path.startsWith("/api/documents?")) {
          const data = JSON.parse(text || "{}");
          ownerMismatch = !Array.isArray(data.documents) || data.documents.some((row: { createdBy?: string }) => row.createdBy !== run.userId);
        }
        if (response.status === 200 && role !== "admin" && item.path.startsWith("/api/history/ticket-sends")) {
          const data = JSON.parse(text || "{}");
          ownerMismatch = !Array.isArray(data.sends) || data.sends.some((row: { sent_by?: string }) => row.sent_by !== run.userId);
        }
        const signedUrlIssued = fileAccess && response.type === "opaqueredirect";
        add({ name: item.name, expected: item.expected === 302 ? "서명 URL 발급" : String(item.expected), actual: signedUrlIssued ? "서명 URL 발급" : String(response.status), pass: (item.expected === 302 ? signedUrlIssued : response.status === item.expected) && !ownerMismatch, ms: Math.round(performance.now() - begin), ...(ownerMismatch ? { note: "소유자 범위 확인 실패" } : {}) });
        if (response.status >= 500 || response.status === 429) return;
      }
      let verificationDocumentId = foreignDocumentId;
      if (role === "admin") {
        for (const state of ["available", "expired"] as const) {
          const inspected = await inspectOwnedPdf(state, run.userId, async (path, manual) => {
            if (!isCurrent(run) || !sessionRef.current) throw new Error("계정이 변경되었습니다.");
            return fetch(path, {
              credentials: "same-origin", cache: "no-store", redirect: manual ? "manual" : "error",
              signal: AbortSignal.any([run.controller.signal, AbortSignal.timeout(10000)]),
              headers: { authorization: `Bearer ${sessionRef.current.access_token}` },
            });
          });
          add(inspected.row);
          if (state === "available" && inspected.id) verificationDocumentId = inspected.id;
          if (inspected.row.actual === "429" || /^5\d\d$/.test(inspected.row.actual)) return;
        }
      }
      if (!run.controller.signal.aborted && isCurrent(run)) {
        const begin = performance.now();
        const { data, error: dbError } = await createBrowserSupabaseClient().from("generated_documents").select("id").eq("id", verificationDocumentId).abortSignal(AbortSignal.any([run.controller.signal, AbortSignal.timeout(10000)]));
        if (sessionRef.current?.user.id !== run.userId) throw new Error("계정이 변경되었습니다.");
        const expected = role === "admin" ? 1 : 0;
        add({ name: role === "admin" ? "DB RLS · 관리자 소유 검증 문서" : "DB RLS · 타인 문서 차단", expected: `${expected}행`, actual: dbError ? "오류" : `${data?.length ?? 0}행`, pass: !dbError && data?.length === expected, ms: Math.round(performance.now() - begin) });
      }
    } catch { if (isCurrent(run)) setError("검증 요청이 중단되었거나 응답을 확인할 수 없습니다. 완료된 결과만 표시합니다."); }
    finally { finish(run); }
  }

  async function measureSearch() {
    if (role !== "admin") { setError("검색 부하 측정은 관리자 계정에서 실행합니다."); return; }
    const run = start(); if (!run) return;
    setReport(null); setProgress(null);
    try {
      const transport = async (input: SearchTransportInput): Promise<SearchTransportResult> => {
        if (sessionRef.current?.user.id !== run.userId) throw new Error("Account changed");
        const fetchStartedAt = performance.now();
        const response = await fetch(input.path, { method: "GET", headers: { authorization: `Bearer ${sessionRef.current.access_token}` }, signal: input.signal, credentials: "same-origin", redirect: "error", cache: "no-store" });
        const responseReceivedAt = performance.now();
        return readSearchResponse(response, input.scenario.id, { fetchStartedAt, responseReceivedAt });
      };
      const result = await runSearchLoad({ transport, comparisonLabel, onProgress: next => { if (isCurrent(run)) setProgress(next); }, signal: run.controller.signal });
      if (isCurrent(run)) setReport(result);
    } catch { if (isCurrent(run)) setError("측정이 중단되었습니다. 계정 또는 연결 상태를 확인해 주세요."); }
    finally { finish(run); }
  }

  async function measureDirectory() {
    const serials=pairedSerials(pairText);
    if(role!=="admin"||serials.length!==2)return;
    const run=start();
    if(!run)return;
    setPairActive(true);setPairRows([]);setPairDone(0);
    try {
      const rows=await compareDirectory({
        serials,candidateFirst,signal:run.controller.signal,
        progress:count=>{if(isCurrent(run))setPairDone(count);},
        transport:async (url, sequential)=>{
          if(!isCurrent(run)||!sessionRef.current)throw Error("account");
          return fetch(url,{method:"GET",cache:"no-store",redirect:"error",credentials:"same-origin",
            signal:AbortSignal.any([run.controller.signal,AbortSignal.timeout(18000)]),
            headers:{authorization:"Bearer "+sessionRef.current.access_token,
              "x-match-comparison":sequential?"sequential":"candidate"}});
        },
      });
      if(isCurrent(run))setPairRows(rows);
    } catch(cause) {
      if(isCurrent(run)){
        const reason=cause instanceof Error?cause.message:"";
        setError(run.controller.signal.aborted?"교차 검증을 중단했습니다.":reason==="quota"?
          "조회 한도에 도달했습니다. 잠시 후 다시 시도하세요.":reason==="inconsistent"?
          "조직·수신자 또는 배포 버전이 달라 검증을 멈췄습니다. 개별 점검에서 조직과 담당자를 확인하세요.":
          "검증을 완료하지 못했습니다. 로그인 상태와 Preview 연결을 확인하세요.");
      }
    } finally {
      if(isCurrent(run))setPairActive(false);
      finish(run);
    }
  }

  function downloadMatchResults(){
    const data=JSON.stringify({schemaVersion:1,rows:pairRows},null,2);
    const url=URL.createObjectURL(new Blob([data],{type:"application/json"}));
    const link=document.createElement("a");link.href=url;link.download="directory-comparison.json";link.click();
    setTimeout(()=>URL.revokeObjectURL(url),4000);
  }

  function downloadEvidence() {
    const blob = new Blob([JSON.stringify({ schemaVersion: 2, recordedAt: new Date().toISOString(), origin: location.origin, role, accountLabel: role ? `signed-in-${role}` : "unknown", probes, search: report }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob), a = document.createElement("a"); a.href = url; a.download = `preview-search-${report?.comparisonLabel ?? "roles"}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  return <main className="mx-auto max-w-6xl space-y-6 p-5 sm:p-10">
    <header className="space-y-3"><p className="text-sm text-muted-foreground">Check Server · Preview 검증</p><h1 className="text-3xl font-semibold">권한과 검색 응답 검증</h1><p className="text-sm leading-6 text-muted-foreground">현재 로그인 계정으로 기존 API를 호출합니다. 결과에는 상태 코드·건수·시간만 저장하며 계정 토큰과 업무 응답 원문은 포함하지 않습니다.</p><Link className="text-sm underline" href="/">점검 사이트로 돌아가기</Link></header>
    <section className="rounded-xl border bg-card p-5"><h2 className="font-semibold">현재 검증 계정</h2><p className="mt-2 text-sm">{restoring ? "로그인 확인 중" : session ? `${session.user.email} · ${role ?? "역할 확인 중"}` : "로그인 필요 — 점검 사이트에서 로그인한 뒤 이 페이지로 돌아오세요."}</p></section>
    {error && <p role="alert" className="rounded-lg border border-destructive/30 p-4 text-sm text-destructive">{error}</p>}
    {role === "admin" && <section className="space-y-4 rounded-xl border bg-card p-5" aria-labelledby="match-benchmark">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold" id="match-benchmark">조직·수신자 교차 검증</h2>
        <span className="rounded-md bg-muted px-2 py-1 text-xs">조회 전용 · 16회</span>
      </div>
      <p className="break-keep text-sm leading-6 text-muted-foreground">두 시리얼을 번갈아 조회해 기존 방식과 개선 후보를 각각 4회씩 비교합니다. CRM 연결이나 발송은 필요 없습니다. 조직·수신자가 달라지거나 조회가 제한되면 중단합니다.</p>
      <div className="grid grid-cols-2 items-end gap-2 lg:grid-cols-[minmax(240px,1fr)_148px_auto_auto] lg:gap-3">
        <label className="col-span-2 grid min-w-0 gap-1.5 lg:col-span-1 text-sm font-medium">시리얼 2개
          <input className="h-11 min-w-0 rounded-lg border bg-background px-3" autoComplete="off"
            placeholder="숫자 8자리씩 쉼표로 구분" disabled={busy} value={pairText}
            onChange={e=>{setPairText(e.target.value);setPairRows([]);setPairDone(0);}}/>
        </label>
        <label className="col-span-2 grid gap-1.5 text-sm font-medium lg:col-span-1">첫 요청
          <select className="h-11 rounded-lg border bg-background px-3" disabled={busy} value={candidateFirst?"candidate":"baseline"}
            onChange={e=>{setCandidateFirst(e.target.value==="candidate");setPairRows([]);setPairDone(0);}}>
            <option value="candidate">개선 후보</option><option value="baseline">기존 방식</option>
          </select>
        </label>
        <Button className="min-h-11 min-w-0 px-1 text-xs sm:px-4 sm:text-sm" disabled={busy || pairedSerials(pairText).length !== 2} onClick={()=>void measureDirectory()}>교차 검증 시작</Button>
        <Button variant="outline" className="min-h-11" disabled={!busy || pairDone>=16 || !pairActive} onClick={()=>runController.current?.abort()}>비교 중단</Button>
      </div>
      {(pairActive||pairDone>0)&&<div role="status" className="grid gap-2 text-sm">
        <progress className="w-full accent-teal-600" max={16} value={pairDone}/>
        {pairDone}/16회 · {pairActive?"조회 중":pairRows.length===16?"비교 완료":"중단됨"}
      </div>}
      {pairRows.length===16 && <>
        <div className="grid gap-3 md:grid-cols-2">
          {summarizeDirectory(pairRows).map(({customer,state,recipients,baseline,candidate})=>
            <div key={customer} className="rounded-lg border bg-muted/25 p-4 text-sm tabular-nums">
              <div className="flex flex-wrap justify-between gap-2">
                <strong>고객 {customer}</strong>
                <span className={state==="matched"?"text-teal-700 dark:text-teal-300":"text-amber-700 dark:text-amber-300"}>
                  {state==="matched"?`수신자 ${recipients}명`:state==="missing"?"일치 없음 · 선택 보류":state==="no-email"?"주소 없음":"매칭 확인 필요"}
                </span>
              </div>
              <div className="mt-3 grid grid-cols-[1.3fr_1fr_1fr] gap-1 text-right leading-6">
                <span className="text-left text-muted-foreground">중앙값</span><span>기존</span><span>개선 후보</span>
                <span className="text-left">인증·권한</span><b>{baseline.access??"—"}</b><b>{candidate.access??"—"}</b>
                <span className="text-left">전체 응답</span><b>{baseline.client??"—"}</b><b>{candidate.client??"—"}</b>
              </div>
              <p className="mt-2 border-t pt-2 text-xs leading-5 text-muted-foreground">
                단위 ms · 기존 {baseline.n}회, 후보 {candidate.n}회 중 병행 {candidate.early}회
              </p>
            </div>)}
        </div>
        <p className="text-xs leading-5 text-muted-foreground">중앙값은 서버 인스턴스의 첫 관측을 제외합니다. 교차 검증은 시리얼만 사용합니다. 실제 고객명과 수신자 주소는 결과에 남기지 않습니다.</p>
        <Button className="min-h-11" variant="outline" onClick={downloadMatchResults}>익명 측정값 다운로드</Button>
        <details className="rounded-lg border p-3">
          <summary className="cursor-pointer text-sm font-medium">16회 상세 결과 · 첫 관측 포함</summary>
        <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="교차 검증 결과">
          <table className="min-w-[680px] w-full text-right text-sm tabular-nums">
            <thead><tr>{["회차","대상","방식","매칭","인증·권한","토큰 대기","전체 응답"].map(k=><th className="border-b bg-muted/50 p-2" key={k}>{k}</th>)}</tr></thead>
            <tbody>{pairRows.map(r=><tr key={r.order}><td className="p-2">{r.order}{r.firstObserved?" · 첫 관측":""}</td>
              <td>{r.customer}</td><td>{r.mode==="baseline"?"기존":r.earlyRead?"병행":"기존 경로 사용"}</td>
              <td>{r.state==="matched"?r.recipientCount+"명":r.state==="missing"?"일치 없음":r.state==="no-email"?"주소 없음":"선택 보류"}</td>
              <td>{Math.round(r.accessMs)}ms</td><td>{Math.round(r.oauthMs)}ms</td><td>{Math.round(r.clientMs)}ms</td></tr>)}</tbody>
          </table>
        </div>
        </details>
      </>}
    </section>}
    <section className="space-y-4 rounded-xl border bg-card p-5"><h2 className="text-lg font-semibold">1. 역할·소유권 확인</h2><p className="text-sm text-muted-foreground">비로그인 요청과 현재 역할의 읽기 권한, 개인 문서 범위와 DB 접근을 확인합니다. 관리자는 본인의 최신 유효 PDF와 만료 PDF를 따로 검사합니다. 대상이 없으면 미검증으로 표시됩니다.</p><Button disabled={busy || !role} onClick={() => void verifyRoles()}>현재 계정 권한 검증</Button>
      {probes.length > 0 && <div className="overflow-auto"><table className="w-full min-w-[560px] text-left text-sm"><thead><tr>{["검증 항목", "기대", "실제", "결과", "시간"].map(h => <th key={h} className="border-b p-2">{h}</th>)}</tr></thead><tbody>{probes.map(p => <tr key={p.name}><td className="border-b p-2">{p.name}{p.note && <small className="block text-destructive">{p.note}</small>}</td><td className="border-b p-2">{p.expected}</td><td className="border-b p-2">{p.actual}</td><td className="border-b p-2">{p.pass ? "통과" : p.actual === "대상 없음" ? "미검증" : "확인 필요"}</td><td className="border-b p-2 tabular-nums">{p.ms}ms</td></tr>)}</tbody></table></div>}
    </section>
    <section className="space-y-4 rounded-xl border bg-card p-5"><h2 className="text-lg font-semibold">2. 검색 응답 측정</h2><p className="text-sm text-muted-foreground">문서·이력·관리자 감사 검색 4종. 총 76회, 초당 최대 2회 시작, 최대 동시 요청 1→2→4로 진행합니다. 오류·10초 초과 응답은 측정을 중단합니다. 첫 관측 요청은 서버의 cold start를 뜻하지 않습니다.</p><div className="flex flex-wrap gap-2"><Button disabled={busy || role !== "admin" || probes.length !== 12 || probes.some(p => !p.pass)} onClick={() => void measureSearch()}>검색 부하 측정 시작</Button><Button variant="outline" disabled={!busy} onClick={() => runController.current?.abort()}>중단</Button><Button variant="outline" disabled={busy || (!report && !probes.length)} onClick={downloadEvidence}>검증 결과 JSON 다운로드</Button></div>
      <label className="flex flex-wrap items-center gap-3 text-sm">비교 단계<select aria-label="비교 단계" className="rounded-lg border bg-background px-3 py-2" disabled={busy} value={comparisonLabel} onChange={event => setComparisonLabel(event.target.value === "optimized" ? "optimized" : "baseline")}><option value="baseline">최적화 전 · baseline</option><option value="optimized">최적화 후 · optimized</option></select></label>
      <p className="text-xs leading-6 text-muted-foreground">응답 헤더까지의 시간, 본문 읽기, JSON 해석과 서버의 인증·권한·DB 왕복·직렬화 시간을 구분합니다. DB 시간에는 Supabase 왕복이 포함됩니다. 클라이언트와 서버 시간의 차이는 네트워크·플랫폼 대기 등을 포함한 잔여 시간이며 순수 네트워크 지연으로 단정하지 않습니다. 중첩된 서버 시간은 합산하지 않습니다.</p>
      {progress && <pre role="status" className="overflow-auto rounded-lg bg-muted p-3 text-xs">{JSON.stringify(progress, null, 2)}</pre>}
      {report && <div><h3 className="font-semibold">측정 결과</h3><p className="my-2 text-sm text-muted-foreground">같은 계정·현재 데이터 규모의 제한된 표본입니다. 대량 데이터 또는 여러 사용자의 수용량을 보장하지 않습니다.</p><pre className="max-h-[640px] overflow-auto rounded-lg bg-muted p-4 text-xs" aria-label="검색 측정 결과">{JSON.stringify(report, null, 2)}</pre></div>}
    </section>
  </main>;
}
