import type { NextRequest } from "next/server";
import { measureQuery, measureTiming } from "@/lib/server/request-timing";
import type { PostgrestError, SupabaseClient } from "@supabase/supabase-js";
import { ApiError, apiOk, requireRole, withApiHandler } from "@/lib/server/api";
import { getStoredAutoSolveResult } from "@/lib/server/ticket-send-state";
import { getStoredCcRecipients } from "@/lib/cc-recipients";
import { loadCustomerMappings } from "@/lib/server/customer-mappings";
import {
  HistoryQueryError,
  historyFilterExpression,
  historyMailSerial,
  paginateHistory,
  parseHistoryQuery,
  type HistoryQuery,
  type HistoryType,
} from "@/lib/server/history-query";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type AuditLogRow = {
  id: string;
  actor_id: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  serial: string | null;
  company_name: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
};

type TicketSendRow = {
  id: string;
  sent_by: string;
  idempotency_key?: string | null;
  zendesk_ticket_id: string | null;
  zendesk_ticket_url: string | null;
  organization_id: string | null;
  requester_email: string | null;
  cc_emails: string[] | null;
  subject: string;
  attachment_count: number;
  auto_solved: boolean;
  auto_solve_status: string | null;
  auto_solve_error: string | null;
  auto_solve_recorded_at: string | null;
  status: string;
  error_summary: string | null;
  created_at: string;
};

type GeneratedDocumentRow = {
  id: string;
  created_by: string;
  company_name: string;
  serial: string;
  engineer_name: string | null;
  pdf_status: string;
  expires_at: string | null;
  pdf_error_summary: string | null;
  attached_to_mail: boolean;
  created_at: string;
};

const checkActions = ["solution.checkup", "solution.checkup_failed"];
const sendStatuses = ["success", "failed", "dry_run", "pending"];

export function GET(request: NextRequest) {
  return withApiHandler(request, async (requestId) => {
    const auth = await requireRole(request, requestId, "operator");
    const signingKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!signingKey) throw new Error("History cursor signing is not configured.");
    let criteria: HistoryQuery;
    try {
      criteria = parseHistoryQuery(request.nextUrl.searchParams, auth.user.id, signingKey);
    } catch (error) {
      if (error instanceof HistoryQueryError) throw new ApiError(400, error.code, error.message);
      throw error;
    }
    const { limit, type, status } = criteria.filters;
    const includeSummary = criteria.includeSummary;
    const serial = criteria.filters.customerSerial;
    const withContext = serial && includeSummary && type === "all" && status === "all" && !criteria.cursor;

    const checkLikeStatus = status === "all" || status === "success" || status === "failed";
    const includeChecks = (type === "all" || type === "check") && checkLikeStatus;
    const includeDocuments = (type === "all" || type === "document") && checkLikeStatus;
    const includeMails = type === "all" || type === "mail";
    const includeFailureSummary = status === "all" || status === "failed";

    const [
      auditResult,
      sendsResult,
      documentsResult,
      checkCount,
      documentCount,
      mailCount,
      checkFailureCount,
      documentFailureCount,
      mailFailureCount,
      related,
      latestReal,
    ] = await measureTiming("db", () => Promise.all([
      includeChecks ? measureQuery("q_audit", () => buildAuditQuery(auth.supabase, auth.user.id, criteria, status, false).limit(limit + 1)) : emptyResult<AuditLogRow>(),
      includeMails ? measureQuery("q_mail", () => buildSendsQuery(auth.supabase, auth.user.id, criteria, status, false).limit(limit + 1)) : emptyResult<TicketSendRow>(),
      includeDocuments ? measureQuery("q_documents", () => buildDocumentsQuery(auth.supabase, auth.user.id, criteria, status, false).limit(limit + 1)) : emptyResult<GeneratedDocumentRow>(),
      includeSummary && includeChecks ? measureQuery("q_check_count", () => runCount(buildAuditQuery(auth.supabase, auth.user.id, criteria, status, true))) : 0,
      includeSummary && includeDocuments ? measureQuery("q_document_count", () => runCount(buildDocumentsQuery(auth.supabase, auth.user.id, criteria, status, true))) : 0,
      includeSummary && includeMails ? measureQuery("q_mail_count", () => runCount(buildSendsQuery(auth.supabase, auth.user.id, criteria, status, true))) : 0,
      includeSummary && includeChecks && includeFailureSummary ? measureQuery("q_check_failed", () => runCount(buildAuditQuery(auth.supabase, auth.user.id, criteria, "failed", true))) : 0,
      includeSummary && includeDocuments && includeFailureSummary ? measureQuery("q_document_failed", () => runCount(buildDocumentsQuery(auth.supabase, auth.user.id, criteria, "failed", true))) : 0,
      includeSummary && includeMails && includeFailureSummary ? measureQuery("q_mail_failed", () => runCount(buildSendsQuery(auth.supabase, auth.user.id, criteria, "failed", true))) : 0,
        withContext ? relatedMail(auth.supabase,auth.user.id,serial,criteria.filters.asOf) : null,
        withContext ? buildSendsQuery(auth.supabase,auth.user.id,criteria,"success",false).limit(1) : null,
    ]));

    if (auditResult.error) {
      throw new Error(auditResult.error.message);
    }
    if (sendsResult.error) {
      throw new Error(sendsResult.error.message);
    }
    if (documentsResult.error) {
      throw new Error(documentsResult.error.message);
    }

    const auditItems = ((auditResult.data ?? []) as AuditLogRow[]).map((row) => ({
      id: row.id,
      type: "check" as const,
      action: row.action,
      status: row.action.endsWith("_failed") ? "failed" : "success",
      actorEmail: stringMeta(row.metadata, "actorEmail"),
      companyName: row.company_name || stringMeta(row.metadata, "companyName"),
      serial: row.serial || stringMeta(row.metadata, "serial") || row.target_id,
      title: "점검 데이터 조회",
      ...(serial ? customerMetrics(row.metadata) : {}),
      summary: stringMeta(row.metadata, "errorSummary") || row.company_name || stringMeta(row.metadata, "companyName") || "-",
      targetId: row.target_id,
      createdAt: row.created_at,
    }));

    const sendItems = ((sendsResult.data ?? []) as TicketSendRow[]).map((row) => ({
      id: row.id,
      type: "mail" as const,
      action: "zendesk.ticket.send",
      status: row.status,
      actorEmail: null,
      companyName: "",
      serial: historyMailSerial(row.idempotency_key),
      organizationId: row.organization_id,
      title: row.subject,
      summary: describeStoredSend(row),
      ...getStoredAutoSolveResult(row),
      ...getStoredCcRecipients(row),
      targetId: row.zendesk_ticket_id,
      ticketUrl: row.zendesk_ticket_url,
      createdAt: row.created_at,
    }));

    const documentItems = ((documentsResult.data ?? []) as GeneratedDocumentRow[]).map((row) => ({
      id: row.id,
      type: "document" as const,
      action: "document.check_report.generate",
      status: row.pdf_status === "failed" ? "failed" : "success",
      actorEmail: null,
      companyName: row.company_name,
      serial: row.serial,
      title: "점검서 생성",
      summary: `${row.engineer_name ?? "-"} · PDF ${formatPdfStatus(row.pdf_status)} · 첨부 처리 기록 ${row.attached_to_mail ? "있음" : "없음"} (과거 테스트 포함 가능 · 실발송 증거 아님)`,
      targetId: row.id,
      documentId: row.id,
      pdfStatus: row.pdf_status, expiresAt:row.expires_at, engineerName:row.engineer_name,
      createdAt: row.created_at,
    }));

    const page = paginateHistory([...auditItems, ...sendItems, ...documentItems], criteria, signingKey);

    return apiOk(requestId, {
      ...page,
      appliedFilters: criteria.filters,
      ...(withContext ? {customer:{
        serial,
        companyName:auditItems.find(i=>i.companyName)?.companyName || documentItems.find(i=>i.companyName)?.companyName || "",
        lastCheck:auditItems[0]?.createdAt || null,
        lastDocument:documentItems[0]?.createdAt || null,
        lastEngineer:documentItems[0]?.engineerName || null,
        lastTicket:(latestReal?.data as TicketSendRow[] | undefined)?.[0]?.created_at || null,
        ticketLookupFailed:!!latestReal?.error,
        related,
      }} : {}),
      summary: includeSummary ? {
        checks: checkCount,
        documents: documentCount,
        mails: mailCount,
        failures: checkFailureCount + documentFailureCount + mailFailureCount,
      } : null,
    });
  });
}

function buildSourceQuery(
  supabase: SupabaseClient,
  userId: string,
  source: HistoryType,
  criteria: HistoryQuery,
  countOnly: boolean,
) {
  const sources = {
    check: {
      table: "audit_logs", owner: "actor_id",
      columns: "id,actor_id,action,target_type,target_id,serial,company_name,metadata,created_at",
    },
    mail: {
      table: "ticket_sends", owner: "sent_by",
      columns: "id,sent_by,idempotency_key,zendesk_ticket_id,zendesk_ticket_url,organization_id,requester_email,cc_emails,subject,attachment_count,auto_solved,auto_solve_status,auto_solve_error,auto_solve_recorded_at,status,error_summary,created_at",
    },
    document: {
      table: "generated_documents", owner: "created_by",
      columns: "id,created_by,company_name,serial,engineer_name,pdf_status,pdf_error_summary,attached_to_mail,expires_at,created_at",
    },
  };
  const config = sources[source];
  let query = supabase
    .from(config.table)
    .select(config.columns, countOnly ? { count: "exact", head: true } : undefined)
    .eq(config.owner, userId)
    .lte("created_at", criteria.filters.asOf);
  if (criteria.fromInclusive) query = query.gte("created_at", criteria.fromInclusive);
  if (criteria.toExclusive) query = query.lt("created_at", criteria.toExclusive);
  const expression = historyFilterExpression(source, criteria, countOnly);
  if (expression) query = query.or(expression);
  if (!countOnly) {
    const ascending = criteria.filters.sort === "oldest";
    query = query.order("created_at", { ascending }).order("id", { ascending });
  }
  return query;
}

function buildAuditQuery(
  supabase: SupabaseClient,
  userId: string,
  criteria: HistoryQuery,
  status: string,
  countOnly: boolean,
) {
  let query = buildSourceQuery(supabase, userId, "check", criteria, countOnly);
  if (status === "success") {
    query = query.eq("action", "solution.checkup");
  } else if (status === "failed") {
    query = query.eq("action", "solution.checkup_failed");
  } else {
    query = query.in("action", checkActions);
  }
  return query;
}

function buildSendsQuery(
  supabase: SupabaseClient,
  userId: string,
  criteria: HistoryQuery,
  status: string,
  countOnly: boolean,
) {
  let query = buildSourceQuery(supabase, userId, "mail", criteria, countOnly);
  if (sendStatuses.includes(status)) query = query.eq("status", status);
  return query;
}

function buildDocumentsQuery(
  supabase: SupabaseClient,
  userId: string,
  criteria: HistoryQuery,
  status: string,
  countOnly: boolean,
) {
  let query = buildSourceQuery(supabase, userId, "document", criteria, countOnly);
  if (status === "success") {
    query = query.neq("pdf_status", "failed");
  } else if (status === "failed") {
    query = query.eq("pdf_status", "failed");
  }
  return query;
}

function customerMetrics(meta:Record<string,unknown>|null) {
  const record=meta?.inspectionV1;
  if(!record || typeof record!=="object")return {};
  const {scope,at,values}=record as {scope?:unknown;at?:unknown;values?:Record<string,unknown>};
  if(scope!==(process.env.VERCEL_ENV??"development") || typeof at!=="string" || !Number.isFinite(Date.parse(at)) || !values)return {};
  const percent=(v:unknown)=>typeof v==="number" && Number.isFinite(v) && v>=0 && v<=100 ? v+"%" : "미수집";
  const state=(v:unknown)=>v===true?"정상":v===false?"이상":"미수집";
  return {collectedAt:at, metrics:[
    "CPU "+percent(values.cpu),"메모리 "+percent(values.memory),
    "루트 "+percent(values.root),"홈 "+percent(values.home),"스토리지 "+percent(values.storage),
    "에이전트 "+state(values.agent),"백업 "+state(values.backup),
    "미인증 "+(typeof values.unverified==="number"?values.unverified+"건":"미수집"),
  ]};
}

// Legacy UUID-only sends are never folded into the exact timeline or its counts.
// A current one-to-one mapping can only offer a separate, clearly labelled hint.
async function relatedMail(db:SupabaseClient,ownerId:string,serial:string,asOf:string) {
  try {
    const {mappings}=await loadCustomerMappings(db,ownerId);
    const exact=mappings.filter(m=>m.serial.trim().toUpperCase().replace(/^LO/,"")===serial.slice(2));
    if(exact.length!==1)return {state:"unmapped",items:[]};
    const organization=exact[0].zendeskOrgId.trim();
    const contact={requester:exact[0].requesterEmail,cc:exact[0].ccEmails};
    if(!organization || mappings.some(m=>m!==exact[0] && m.zendeskOrgId.trim()===organization))return {state:"ambiguous",contact,items:[]};
    const {data,error}=await db.from("ticket_sends")
      .select("id,status,created_at,subject,zendesk_ticket_id")
      .eq("sent_by",ownerId).eq("organization_id",organization).lte("created_at",asOf)
      .not("idempotency_key","like","batch:%").not("idempotency_key","like","single:%")
      .order("created_at",{ascending:false}).order("id",{ascending:false}).limit(5);
    if(error) return {state:"unavailable",items:[]};
    return {state:"available",contact,items:(data??[]).map(row=>({id:row.id,createdAt:row.created_at,
      status:row.status,title:row.subject,ticketId:row.zendesk_ticket_id}))};
  }catch{return {state:"unavailable",items:[]};}
}

type CountQuery = PromiseLike<{ count: number | null; error: PostgrestError | null }>;

async function runCount(query: CountQuery) {
  const { count, error } = await query;
  if (error) {
    throw new Error(error.message);
  }
  return count ?? 0;
}

function emptyResult<T>() {
  return Promise.resolve({ data: [] as T[], error: null });
}

function stringMeta(metadata: Record<string, unknown> | null, key: string) {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function describeStoredSend(row: TicketSendRow) {
  const result = getStoredAutoSolveResult(row);
  const detail = row.error_summary || row.requester_email || row.zendesk_ticket_id || "-";
  if (result.autoSolveStatus === "failed") {
    return `티켓 생성됨 · 자동 해결 실패: ${result.autoSolveError}`;
  }
  if (result.autoSolveStatus === "solved") {
    return `${detail} · 자동 해결 완료 (저장된 결과)`;
  }
  if (result.autoSolveStatus === "unknown" && result.autoSolveEvidence === "recorded") {
    return `${detail} · 자동 해결 결과 미확인${result.autoSolveError ? `: ${result.autoSolveError}` : ""}`;
  }
  if (row.status === "dry_run" && result.autoSolveRequested) {
    return `${detail} · 테스트 처리: 자동 해결 요청은 실행되지 않음`;
  }
  if (result.autoSolveRequested) {
    return `${detail} · 자동 해결 요청 기록 있음 · 실제 완료 결과 미확인`;
  }
  return detail;
}

function formatPdfStatus(status: string) {
  if (status === "success") {
    return "완료";
  }
  if (status === "failed") {
    return "실패";
  }
  return "없음";
}
