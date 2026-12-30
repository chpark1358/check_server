import "server-only";

import { ApiError, isRecord } from "@/lib/server/api";
import { CcValidationError, isPlainEmailAddress, parseCcEmails } from "@/lib/cc-recipients";
import { isRealZendeskSendAllowed } from "@/lib/env";
import { getMailSignaturePublicUrl } from "@/lib/server/mail-signature";
import type { ZendeskSettings } from "@/lib/server/settings";
import { getZendeskBaseUrl, getZendeskOAuthAccessToken, invalidateZendeskOAuthAccessToken } from "@/lib/server/zendesk-oauth";
import type { ZendeskReadCapability } from "@/lib/zendesk-connection";
import { measureSync, measureTiming } from "@/lib/server/request-timing";

type TicketDraft = {
  idempotencyKey: string;
  subject: string;
  body: string;
  requesterName: string | null;
  requesterEmail: string | null;
  ccEmails: string[];
  organizationId: string | null;
  groupId: string | null;
  assigneeEmail: string | null;
  assigneeId: string | null;
  engineerName: string | null;
  recipient: string | null;
  autoSolve: boolean;
  dryRun: boolean;
  customFields: Array<{ id: string | number; value: string | number | boolean | string[] | null }>;
  uploadTokens: string[];
};

type ZendeskSendOptions = {
  dryRun?: boolean;
};

type ZendeskTicketResponse = {
  ticket?: {
    id?: number | string;
    url?: string;
  };
};

type AutoSolveStatus = "not_requested" | "solved" | "failed" | "unknown";

export async function getZendeskGroups() {
  const response = await zendeskFetch("/api/v2/groups.json");
  return isRecord(response) && Array.isArray(response.groups) ? response.groups : [];
}

export async function getZendeskCurrentUser() {
  const response = await zendeskFetch("/api/v2/users/me.json");
  if (!isRecord(response) || !isRecord(response.user) || !response.user.id) {
    throw new ApiError(502, "ZENDESK_IDENTITY_INVALID", "Zendesk 연결 계정을 확인할 수 없습니다.");
  }
  const user = response.user;
  return {
    id: String(user.id),
    name: typeof user.name === "string" ? user.name : null,
    email: typeof user.email === "string" ? user.email : null,
    role: typeof user.role === "string" ? user.role : null,
  };
}

/** Exercise the same GET endpoints used by the workspace, without returning customer data. */
export async function checkZendeskReadCapabilities(): Promise<ZendeskReadCapability[]> {
  const checks: Array<{ id: ZendeskReadCapability["id"]; label: string; path: string; key: string }> = [
    { id: "groups", label: "담당 그룹", path: "/api/v2/groups.json?per_page=1", key: "groups" },
    { id: "organizations", label: "고객 조직 검색", path: "/api/v2/organizations/autocomplete.json?name=check", key: "organizations" },
    { id: "organizationSearch", label: "시리얼 기반 조직 검색", path: "/api/v2/search.json?query=type%3Aorganization&per_page=1", key: "results" },
    { id: "users", label: "수신자 조회", path: "/api/v2/users/search.json?query=role%3Aend-user&per_page=1", key: "users" },
    { id: "ticketHistory", label: "최근 티켓 이력·수신자 추천", path: "/api/v2/search.json?query=type%3Aticket&per_page=1", key: "results" },
    { id: "ticketFields", label: "티켓 필드", path: "/api/v2/ticket_fields.json?per_page=1", key: "ticket_fields" },
  ];
  return Promise.all(checks.map(async ({ id, label, path, key }) => {
    const endpoint = path.split("?")[0];
    try {
      const response = await zendeskFetch(path);
      if (!isRecord(response) || !Array.isArray(response[key])) {
        return { id, label, endpoint, status: "unavailable" as const, message: "Zendesk 응답 형식을 확인할 수 없습니다." };
      }
      return { id, label, endpoint, status: "available" as const, message: null };
    } catch (error) {
      const forbidden = error instanceof ApiError && error.code === "ZENDESK_PERMISSION_DENIED";
      return {
        id, label, endpoint, status: forbidden ? "forbidden" as const : "unavailable" as const,
        message: forbidden
          ? "이 기능의 OAuth 허용 범위 또는 연결 계정 권한이 부족합니다."
          : error instanceof ApiError && error.code === "ZENDESK_AUTH_FAILED"
            ? "인증이 만료되었거나 거부되었습니다. 다시 확인해 주세요."
            : "현재 이 기능을 확인할 수 없습니다. 잠시 후 다시 확인해 주세요.",
      };
    }
  }));
}

export async function getZendeskTicketFields() {
  const response = await zendeskFetch("/api/v2/ticket_fields.json");
  return isRecord(response) && Array.isArray(response.ticket_fields)
    ? response.ticket_fields
    : [];
}

async function organizationNames(query: string) {
  if (!query.trim()) return {records:[],incomplete:false};
  const response = await zendeskFetch(
    `/api/v2/organizations/autocomplete.json?${new URLSearchParams({ name: query })}`,
  );
  if (!isRecord(response) || !Array.isArray(response.organizations)) return {records:[],incomplete:true};
  const records = response.organizations.filter(isRecord);
  return { records, incomplete: records.length !== response.organizations.length ||
    Boolean(response.next_page) || Number(response.count) > records.length };
}

export async function searchZendeskOrganizations(query: string) {
  return (await organizationNames(query)).records;
}

// Preserve provider order and bound the number of parallel calls per lookup.
// Finish the current group before launching another, including on a failed lookup.
async function readGroup<T, U>(values: readonly T[], width: number, get: (value:T,index:number)=>Promise<U>) {
  const resolved:U[] = [];
  for (let start = 0; start < values.length; start += width) {
    const batch = await Promise.allSettled(values.slice(start,start+width).map((v,i)=>get(v,start+i)));
    for (const entry of batch) {
      if (entry.status === "rejected") throw entry.reason;
      resolved.push(entry.value);
    }
  }
  return resolved;
}

export async function matchZendeskOrganizations(companyName: string | null, serial: string | null) {
  const target = parseSerial(serial);
  const query = companyName?.trim();
  const [search, companies] = await measureTiming("candidates", () => Promise.all([
    target ? measureTiming("by_serial", () => searchZendeskOrganizationsBySerial(target)) : { records: [], incomplete: false },
    query && (!target || parseSerial(query) !== target) ? measureTiming("by_name", () => organizationNames(query)) : { records: [], incomplete: false },
  ]));
  // One organization can occur in several search responses. Resolve it once, then
  // decide uniqueness across both sources, never by the order of the hits.
  const candidates = dedupeById([...search.records, ...companies.records]);
  const organizations: Array<Record<string, unknown>> = [];
  let incomplete = search.incomplete || companies.incomplete;
  let conflicting = false;
  const details = await measureTiming("details", () => readGroup(candidates, 3, async candidate => {
    const id = getRecordId(candidate);
    return id ? measureTiming("detail_sum", () => getZendeskOrganization(id)) : null;
  }));
  for (const [i,candidate] of candidates.entries()) {
    const id = getRecordId(candidate);
    const detail = details[i];
    if (!detail || !id || getRecordId(detail) !== id) incomplete = true;
    const org = detail && id && getRecordId(detail) === id ? detail : candidate;
    const resolved = resolveOrgSerial(org);
    if (target && resolved.conflict && resolved.values.has(target)) conflicting = true;
    organizations.push({ ...org, matched_serial: resolved.serial, serial_conflict: resolved.conflict });
  }
  const matches = target ? organizations.filter(org => org.matched_serial === target) : [];
  const issue = incomplete ? "incomplete" : conflicting ? "conflict" : matches.length > 1 ? "duplicate" : null;
  const match = !issue && matches.length === 1 ? matches[0] : null;
  return { organizations, match, mode: target ? "serial" : "company", serial, issue };
}

export async function getZendeskOrganization(organizationId: string) {
  if (!/^\d+$/.test(organizationId)) {
    throw new ApiError(400, "INVALID_ORGANIZATION_ID", "Zendesk 조직 ID 형식이 올바르지 않습니다.");
  }

  const encodedOrganizationId = encodeURIComponent(organizationId);
  const response = await zendeskFetch(`/api/v2/organizations/${encodedOrganizationId}.json`);
  return isRecord(response) && isRecord(response.organization) ? response.organization : null;
}

async function searchZendeskOrganizationsBySerial(serial: string) {
  const records: Array<Record<string, unknown>> = [];
  let incomplete = false;
  const queries = [
    `type:organization Serial:${serial}`,
    `type:organization ${serial}`,
    `type:organization ${serial.slice(2)}`,
    `type:organization external_id:${serial}`,
  ];
  const labels = ["serial_field", "serial_text", "serial_digits", "serial_external"] as const;
  const responses = await readGroup(queries, 4, async (query,index) =>
    measureTiming(labels[index], () => zendeskFetch(`/api/v2/search.json?${new URLSearchParams({ query })}`)));
  for (const response of responses) {
    if (!isRecord(response) || !Array.isArray(response.results)) {
      incomplete = true;
      continue;
    }
    if (response.next_page || Number(response.count) > response.results.length) incomplete = true;
    for (const item of response.results) {
      if (!isRecord(item)) { incomplete = true; continue; }
      if (!item.result_type || item.result_type === "organization") records.push(item);
    }
  }
  return { records, incomplete };
}

export async function getZendeskUsersByOrganization(organizationId: string) {
  if (!/^\d+$/.test(organizationId)) {
    throw new ApiError(400, "INVALID_ORGANIZATION_ID", "Zendesk 조직 ID 형식이 올바르지 않습니다.");
  }

  const [endUsers, ticketResult] = await Promise.all([
    measureTiming("user_list", () => searchZendeskUsersByOrganization(organizationId, "end-user")),
    // Ticket history only improves ranking; its failure must not hide valid recipients.
    measureTiming("tickets", () => searchZendeskTicketsByOrganization(organizationId)).then(
      tickets => ({ tickets, available: true }),
      () => ({ tickets: [] as Array<Record<string, unknown>>, available: false }),
    ),
  ]);
  const users = endUsers.length > 0 ? endUsers : await measureTiming("fallback", () => searchZendeskUsersByOrganization(organizationId));
  const ranked = measureSync("ranking", () => rankZendeskUsers(users, ticketResult.tickets));
  return ticketResult.available ? ranked : ranked.map(user => ({
    ...user, match_reason: "추천 이력 조회 불가 · 수신자 선택 가능",
  }));
}

export function buildTicketDraft(
  body: Record<string, unknown>,
  settings: ZendeskSettings,
): TicketDraft {
  const idempotencyKey =
    typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
  const subject = typeof body.subject === "string" ? body.subject.trim() : "";
  const ticketBody = typeof body.body === "string" ? body.body.trim() : "";

  if (!idempotencyKey || idempotencyKey.length > 120) {
    throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "중복 발송 방지 키가 필요합니다.");
  }

  if (!subject) {
    throw new ApiError(400, "SUBJECT_REQUIRED", "제목이 필요합니다.");
  }

  if (!ticketBody) {
    throw new ApiError(400, "BODY_REQUIRED", "본문이 필요합니다.");
  }

  const customFields = buildConfiguredCustomFields(body, settings);

  const uploadTokens = Array.isArray(body.uploadTokens)
    ? body.uploadTokens.filter((value): value is string => typeof value === "string")
    : [];
  const groupId =
    typeof body.groupId === "string" && body.groupId.trim()
      ? body.groupId.trim()
      : settings.defaultGroupId;
  const assigneeEmail =
    typeof body.assigneeEmail === "string" && body.assigneeEmail.trim()
      ? body.assigneeEmail.trim()
      : settings.fixedAssigneeEmail;

  if (!groupId) {
    throw new ApiError(
      500,
      "ZENDESK_GROUP_NOT_CONFIGURED",
      `Zendesk 그룹 설정이 필요합니다.${settings.defaultGroupName ? ` 현재 그룹명: ${settings.defaultGroupName}` : ""}`,
    );
  }

  if (!assigneeEmail) {
    throw new ApiError(500, "ZENDESK_ASSIGNEE_NOT_CONFIGURED", "Zendesk 담당자 설정이 필요합니다.");
  }

  const requesterEmail = typeof body.requesterEmail === "string" && body.requesterEmail.trim()
    ? body.requesterEmail.trim() : null;
  const dryRun = typeof body.dryRun === "boolean" ? body.dryRun : true;
  if (body.ccEmails === undefined && isRealZendeskSendEnabled({ dryRun })) {
    throw new ApiError(400, "CC_CONFIRMATION_REQUIRED", "화면을 새로고침하고 참조 주소를 확인한 뒤 다시 시도하세요.");
  }
  let ccEmails: string[];
  try {
    ccEmails = parseCcEmails(body.ccEmails, requesterEmail);
  } catch (error) {
    if (error instanceof CcValidationError) throw new ApiError(400, error.code, error.message);
    throw error;
  }
  if (ccEmails.length > 0 && (!requesterEmail || !isPlainEmailAddress(requesterEmail))) {
    throw new ApiError(400, "REQUESTER_EMAIL_REQUIRED_FOR_CC", "CC를 지정하려면 올바른 요청자 이메일이 필요합니다.");
  }

  return {
    idempotencyKey,
    subject,
    body: ticketBody,
    requesterName:
      typeof body.requesterName === "string" && body.requesterName.trim()
        ? body.requesterName.trim()
        : null,
    requesterEmail,
    ccEmails,
    organizationId:
      typeof body.organizationId === "string" && body.organizationId.trim()
        ? body.organizationId.trim()
        : null,
    groupId,
    assigneeEmail,
    assigneeId: null,
    engineerName:
      typeof body.engineerName === "string" && body.engineerName.trim()
        ? body.engineerName.trim()
        : null,
    recipient: settings.supportAddress,
    autoSolve:
      typeof body.autoSolve === "boolean" ? body.autoSolve : settings.autoSolveDefault,
    dryRun,
    customFields,
    uploadTokens,
  };
}

export function isRealZendeskSendEnabled(options: ZendeskSendOptions = {}) {
  return !options.dryRun && isRealZendeskSendAllowed();
}

export async function uploadZendeskFile(file: File, options: ZendeskSendOptions = {}) {
  if (!isRealZendeskSendEnabled(options)) {
    return {
      dryRun: true,
      token: `dry-run-${crypto.randomUUID()}`,
      fileName: file.name,
      size: file.size,
    };
  }

  const query = new URLSearchParams({ filename: file.name });
  const response = await zendeskFetch(`/api/v2/uploads.json?${query}`, {
    method: "POST",
    body: Buffer.from(await file.arrayBuffer()),
    headers: {
      "content-type": file.type || "application/octet-stream",
    },
  });

  const upload = isRecord(response) && isRecord(response.upload) ? response.upload : null;
  const token = upload && typeof upload.token === "string" ? upload.token : null;

  if (!token) {
    throw new ApiError(502, "ZENDESK_UPLOAD_FAILED", "Zendesk 첨부 업로드 응답을 확인할 수 없습니다.");
  }

  return {
    dryRun: false,
    token,
    fileName: file.name,
    size: file.size,
  };
}

export async function createZendeskTicket(draft: TicketDraft) {
  const canSendReal = isRealZendeskSendEnabled({ dryRun: draft.dryRun });
  if (canSendReal && draft.ccEmails?.length) await assertZendeskCcEnabled();
  const resolvedDraft = canSendReal ? await resolveZendeskTicketDraft(draft) : draft;
  const ticketPayload = buildZendeskTicketPayload(resolvedDraft);

  if (!canSendReal) {
    return {
      dryRun: true,
      ticketId: null,
      ticketUrl: null,
      payload: ticketPayload,
      autoSolveStatus: resolvedDraft.autoSolve ? ("not_requested" as const) : ("not_requested" as const),
      autoSolveError: null,
    };
  }

  const created = (await zendeskFetch("/api/v2/tickets.json", {
    method: "POST",
    body: JSON.stringify({
      ticket: ticketPayload,
    }),
  })) as ZendeskTicketResponse;

  const ticketId = created.ticket?.id ? String(created.ticket.id) : null;

  let autoSolveStatus: AutoSolveStatus = resolvedDraft.autoSolve ? "unknown" : "not_requested";
  let autoSolveError: string | null = null;

  if (ticketId && resolvedDraft.autoSolve) {
    try {
      const updated = await zendeskFetch(`/api/v2/tickets/${ticketId}.json`, {
        method: "PUT",
        body: JSON.stringify({
          ticket: {
            status: "solved",
            custom_fields: ticketPayload.custom_fields,
          },
        }),
      });
      const ticket = isRecord(updated) && isRecord(updated.ticket) ? updated.ticket : null;
      const matchingTicket = ticket !== null &&
        (typeof ticket.id === "number" || typeof ticket.id === "string") && String(ticket.id) === ticketId;
      if (matchingTicket && ticket.status === "solved") {
        autoSolveStatus = "solved";
      } else if (matchingTicket && ["new", "open", "pending", "hold"].includes(String(ticket.status))) {
        autoSolveStatus = "failed";
        autoSolveError = "티켓은 생성되었지만 Zendesk 응답에서 해결 상태로 변경되지 않았습니다. 기존 티켓을 확인하세요.";
      } else {
        // HTTP success alone does not prove that this ticket reached solved.
        // Missing/mismatched identity, unknown states and closed are inconclusive.
        autoSolveStatus = "unknown";
        autoSolveError = "티켓은 생성되었지만 Zendesk 응답으로 자동 해결 결과를 확인할 수 없습니다. 기존 티켓의 상태를 확인하세요.";
      }
    } catch (error) {
      // Generic ZENDESK_REQUEST_FAILED hides the original 4xx/5xx status.
      // Transport errors and ambiguous upstream failures may have committed.
      const rejected = error instanceof ApiError && (
        error.code === "ZENDESK_AUTH_FAILED" || error.code === "ZENDESK_PERMISSION_DENIED" || error.status === 429
      );
      autoSolveStatus = rejected ? "failed" : "unknown";
      autoSolveError = rejected
        ? "티켓은 생성되었지만 Zendesk가 자동 해결 요청을 거부했습니다. 권한 또는 요청 제한을 확인하세요."
        : "티켓은 생성되었지만 자동 해결 응답을 확인하지 못했습니다. 새 티켓을 만들지 말고 기존 티켓의 상태를 확인하세요.";
      console.error(
        JSON.stringify({
          level: "warn",
          message: autoSolveStatus === "failed" ? "zendesk_auto_solve_failed" : "zendesk_auto_solve_result_unknown",
          ticketId,
          error: autoSolveError,
        }),
      );
    }
  }

  return {
    dryRun: false,
    ticketId,
    ticketUrl: ticketId ? getZendeskTicketUrl(ticketId) : created.ticket?.url ?? null,
    payload: null,
    autoSolveStatus,
    autoSolveError,
  };
}

async function assertZendeskCcEnabled(): Promise<void> {
  const unavailable = () => new ApiError(503, "ZENDESK_CC_SETTINGS_UNAVAILABLE", "Zendesk CC 사용 설정을 확인할 수 없습니다. 연결 권한과 설정을 확인한 뒤 다시 시도해 주세요. 티켓은 생성하지 않았습니다.");
  let response: unknown;
  try {
    response = await zendeskFetch("/api/v2/account/settings.json");
  } catch {
    throw unavailable();
  }
  const settings = isRecord(response) && isRecord(response.settings) ? response.settings : null;
  const allowCcs = settings && isRecord(settings.active_features) ? settings.active_features.allow_ccs : undefined;
  const modernCcs = settings && isRecord(settings.tickets) ? settings.tickets.follower_and_email_cc_collaborations : undefined;
  if (allowCcs === false || modernCcs === false) {
    throw new ApiError(409, "ZENDESK_CC_NOT_ENABLED", "Zendesk의 CC 또는 CC 및 팔로워 기능이 꺼져 있습니다. 설정을 확인한 뒤 다시 시도해 주세요. 티켓은 생성하지 않았습니다.");
  }
  if (allowCcs !== true || modernCcs !== true) throw unavailable();
}

export function buildZendeskTicketPayload(draft: TicketDraft) {
  const customFields = mergeCustomFields([
    ...buildDefaultCustomFields(draft),
    ...draft.customFields,
    // Mark the inspection source independently of the ticket's solve state.
    { id: 58864476958489, value: true },
  ]);
  const comment: Record<string, unknown> = {
    uploads: draft.uploadTokens,
    public: true,
    author_id: draft.assigneeId ?? undefined,
  };
  const signatureUrl = getMailSignaturePublicUrl();
  if (signatureUrl) {
    comment.html_body = buildZendeskHtmlBody(draft.body, signatureUrl);
  } else {
    comment.body = draft.body;
  }

  return {
    subject: draft.subject,
    comment,
    requester: draft.requesterEmail
      ? { name: draft.requesterName ?? draft.requesterEmail, email: draft.requesterEmail }
      : undefined,
    email_ccs: draft.ccEmails?.length
      ? draft.ccEmails.map(user_email => ({ user_email, action: "put" as const }))
      : undefined,
    organization_id: draft.organizationId ?? undefined,
    group_id: draft.groupId ?? undefined,
    recipient: draft.recipient ?? undefined,
    assignee_id: draft.assigneeId ?? undefined,
    assignee_email: draft.assigneeId ? undefined : draft.assigneeEmail ?? undefined,
    tags: ["정기점검"],
    custom_fields: customFields,
  };
}

async function resolveZendeskTicketDraft(draft: TicketDraft): Promise<TicketDraft> {
  const fixedAssignee = draft.assigneeEmail ? await findZendeskUserByEmail(draft.assigneeEmail) : null;
  const assigneeId = fixedAssignee ? getRecordId(fixedAssignee) : null;

  if (draft.assigneeEmail && !assigneeId) {
    throw new ApiError(
      502,
      "ZENDESK_ASSIGNEE_NOT_FOUND",
      `Zendesk 담당자(${draft.assigneeEmail})를 찾지 못했습니다.`,
    );
  }

  const resolvedDefaultFields = await buildResolvedDefaultCustomFields(draft, assigneeId);
  return {
    ...draft,
    assigneeId,
    customFields: mergeCustomFields([...resolvedDefaultFields, ...draft.customFields]),
  };
}

async function findZendeskUserByEmail(email: string) {
  const query = email.trim();
  if (!query) {
    return null;
  }

  const response = await zendeskFetch(`/api/v2/users/search.json?${new URLSearchParams({ query })}`);
  const users = isRecord(response) && Array.isArray(response.users) ? response.users : [];
  const exact = users.find((user) => {
    return isRecord(user) && String(user.email ?? "").trim().toLowerCase() === query.toLowerCase();
  });

  if (isRecord(exact)) {
    return exact;
  }

  return users.length === 1 && isRecord(users[0]) ? users[0] : null;
}

async function buildResolvedDefaultCustomFields(draft: TicketDraft, assigneeId: string | null) {
  const fields = await Promise.all([
    resolveTicketFieldValue(32000684227225, "오피스키퍼_구축형"),
    resolveTicketFieldValue(31991461954201, "정기점검"),
    draft.engineerName ? resolveTicketFieldValue(26051953354905, draft.engineerName, { requireOption: true }) : null,
    draft.engineerName ? resolveTicketFieldValue(28476275807129, draft.engineerName, { requireOption: true }) : null,
  ]);
  const customFields: TicketDraft["customFields"] = [
    { id: 32000684227225, value: fields[0] },
    { id: 31991461954201, value: fields[1] },
    { id: 16839628845465, value: draft.body },
  ];

  if (assigneeId) {
    customFields.push({ id: 16839581522713, value: assigneeId });
  }
  if (fields[2]) {
    customFields.push({ id: 26051953354905, value: fields[2] });
  }
  if (fields[3]) {
    customFields.push({ id: 28476275807129, value: fields[3] });
  }
  return customFields;
}

function buildDefaultCustomFields(draft: TicketDraft) {
  const customFields: TicketDraft["customFields"] = [
    { id: 32000684227225, value: "오피스키퍼_구축형" },
    { id: 31991461954201, value: "정기점검" },
    { id: 16839628845465, value: draft.body },
  ];

  if (draft.assigneeId) {
    customFields.push({ id: 16839581522713, value: draft.assigneeId });
  }
  return customFields;
}

async function resolveTicketFieldValue(
  fieldId: number,
  desiredLabel: string,
  options: { requireOption?: boolean } = {},
) {
  const response = await zendeskFetch(`/api/v2/ticket_fields/${fieldId}.json`);
  const field = isRecord(response) && isRecord(response.ticket_field) ? response.ticket_field : {};
  const type = typeof field.type === "string" ? field.type : "";
  const fieldOptions = Array.isArray(field.custom_field_options) ? field.custom_field_options : [];
  let value = desiredLabel;
  let matched = false;

  for (const option of fieldOptions) {
    if (!isRecord(option)) {
      continue;
    }
    if (isMatchingFieldOption(option, desiredLabel)) {
      value = String(option.value ?? desiredLabel);
      matched = true;
      break;
    }
  }

  if (options.requireOption && fieldOptions.length > 0 && !matched) {
    throw new ApiError(
      502,
      "ZENDESK_FIELD_OPTION_NOT_FOUND",
      `Zendesk 필드(${fieldId})에서 점검자 '${desiredLabel}' 옵션을 찾지 못했습니다.`,
    );
  }

  return type === "multiselect" ? [value] : value;
}

function normalizeComparableText(value: unknown) {
  return String(value ?? "").replace(/\s+/g, "").toLowerCase();
}

function isMatchingFieldOption(option: Record<string, unknown>, desiredLabel: string) {
  const desired = normalizeComparableText(desiredLabel);
  const desiredHandler = normalizeComparableText(`${desiredLabel}_처리자`);
  const candidates = [option.name, option.raw_name, option.value].map(normalizeComparableText);
  return candidates.some((candidate) => {
    return candidate === desired || candidate === desiredHandler || candidate.includes(desired);
  });
}

function mergeCustomFields(fields: TicketDraft["customFields"]) {
  const byId = new Map<string, TicketDraft["customFields"][number]>();
  for (const field of fields) {
    if (field.value === undefined || field.value === null || field.value === "") {
      continue;
    }
    byId.set(String(field.id), field);
  }
  return [...byId.values()];
}

function buildZendeskHtmlBody(body: string, signatureUrl: string) {
  const htmlBody = escapeHtml(body)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => (line ? line : "&nbsp;"))
    .join("<br>");

  return [
    `<div>${htmlBody}</div>`,
    `<div style="margin-top:12px;border-top:5px solid #ff7900;max-width:720px;">`,
    `<img src="${escapeHtmlAttribute(signatureUrl)}" alt="지란지교소프트" style="display:block;width:100%;max-width:720px;height:auto;border:0;" />`,
    `</div>`,
  ].join("");
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeHtmlAttribute(value: string) {
  return escapeHtml(value).replace(/`/g, "&#96;");
}

async function searchZendeskUsersByOrganization(organizationId: string, role?: string) {
  const query = role ? `organization_id:${organizationId} role:${role}` : `organization_id:${organizationId}`;
  const response = await zendeskFetch(`/api/v2/users/search.json?${new URLSearchParams({ query })}`);
  return isRecord(response) && Array.isArray(response.users)
    ? response.users.filter((user): user is Record<string, unknown> => isRecord(user))
    : [];
}

async function searchZendeskTicketsByOrganization(organizationId: string) {
  const query = `type:ticket organization_id:${organizationId}`;
  const response = await zendeskFetch(
    `/api/v2/search.json?${new URLSearchParams({ query, per_page: "100" })}`,
  );
  return isRecord(response) && Array.isArray(response.results)
    ? response.results.filter((ticket): ticket is Record<string, unknown> => isRecord(ticket))
    : [];
}

function rankZendeskUsers(users: Array<Record<string, unknown>>, tickets: Array<Record<string, unknown>>) {
  const ranked: Array<Record<string, unknown> & { match_score: number; match_reason: string }> = users
    .map<Record<string, unknown> & { match_score: number; match_reason: string }>((user) => {
      const [score, reason] = scoreZendeskUser(user, tickets);
      return { ...user, match_score: score, match_reason: reason };
    })
    .sort((left, right) => {
      const scoreDiff = Number(right.match_score ?? 0) - Number(left.match_score ?? 0);
      if (scoreDiff !== 0) {
        return scoreDiff;
      }
      return String(left.name ?? "").localeCompare(String(right.name ?? ""));
    });
  return ranked;
}

function scoreZendeskUser(user: Record<string, unknown>, tickets: Array<Record<string, unknown>>): [number, string] {
  const userId = user.id;
  const email = String(user.email ?? "").trim();
  let score = 0;
  let recentHits = 0;
  let keywordHits = 0;

  for (const ticket of tickets) {
    const weight = ticketRecencyWeight(ticket.created_at);
    const subject = String(ticket.subject ?? "");
    const tags = Array.isArray(ticket.tags) ? ticket.tags : [];
    let keywordBonus = 0;
    if (["정기점검", "오피스키퍼", "확인서"].some((keyword) => subject.includes(keyword))) {
      keywordBonus += 4;
    }
    if (tags.some((tag) => ["정기점검", "오피스키퍼"].some((keyword) => String(tag).includes(keyword)))) {
      keywordBonus += 4;
    }
    if (ticket.requester_id === userId) {
      score += 15 + weight + keywordBonus;
      recentHits += 1;
      if (keywordBonus) {
        keywordHits += 1;
      }
    }
    if (ticket.submitter_id === userId && ticket.requester_id !== userId) {
      score += 10 + weight + keywordBonus;
      recentHits += 1;
      if (keywordBonus) {
        keywordHits += 1;
      }
    }
  }

  const penalty = genericContactPenalty(user);
  score += penalty;
  if (email && penalty === 0) {
    score += 2;
  }

  const reasons: string[] = [];
  if (recentHits) {
    reasons.push(`최근이력 ${recentHits}건`);
  }
  if (keywordHits) {
    reasons.push(`관련티켓 ${keywordHits}건`);
  }
  if (penalty < 0) {
    reasons.push("공용계정 감점");
  }
  return [score, reasons.length > 0 ? reasons.join(", ") : "이력 없음"];
}

function genericContactPenalty(user: Record<string, unknown>) {
  const text = `${String(user.name ?? "")} ${String(user.email ?? "")}`.toLowerCase();
  const weakPatterns = [
    "admin",
    "info",
    "support",
    "help",
    "cs",
    "sales",
    "office",
    "manager",
    "master",
    "group",
    "team",
    "service",
    "관리자",
    "대표",
    "공용",
    "부관리자",
  ];
  let penalty = weakPatterns.some((pattern) => text.includes(pattern)) ? -20 : 0;
  const localPart = String(user.email ?? "").split("@", 1)[0].toLowerCase();
  if (["admin", "info", "cs", "support", "sales", "master"].includes(localPart)) {
    penalty -= 15;
  }
  return penalty;
}

function ticketRecencyWeight(value: unknown) {
  const text = String(value ?? "").trim();
  if (!text) {
    return 1;
  }
  const timestamp = Date.parse(text);
  if (!Number.isFinite(timestamp)) {
    return 1;
  }
  const days = Math.max(Math.floor((Date.now() - timestamp) / 86_400_000), 0);
  if (days <= 30) {
    return 12;
  }
  if (days <= 90) {
    return 8;
  }
  if (days <= 180) {
    return 4;
  }
  return 1;
}

// Keep leading zeroes. Only designated serial fields may contain bare digits.
function parseSerial(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const match = String(value).trim().match(/^(?:LO[-_\s]*)?(\d{4,})$/i);
  return match ? `LO${match[1]}` : null;
}

function resolveOrgSerial(org: Record<string, unknown>) {
  const fields = isRecord(org.organization_fields) ? org.organization_fields : {};
  const explicit = [
    org.serial, org.Serial, org.serial_number, org.serialNumber,
    ...Object.entries(fields).filter(([key]) => /serial|시리얼/i.test(key)).map(([, value]) => value),
  ].filter(value => value != null && String(value).trim() !== "");
  const values = new Set<string>();
  let invalid = false;
  for (const value of explicit) {
    const parsed = parseSerial(value);
    if (parsed) values.add(parsed);
    else invalid = true;
  }
  // A human-readable name, a ticket number in notes, and an arbitrary numeric
  // external ID must not stand in for an inspection serial.
  const external = String(org.external_id ?? "").trim();
  if (/^LO/i.test(external)) {
    const parsed = parseSerial(external);
    if (parsed) values.add(parsed);
  }
  if (!explicit.length && !values.size) {
    for (const match of String(org.name ?? "").matchAll(/\bLO[-_\s]*(\d{4,})\b/gi)) {
      values.add(`LO${match[1]}`);
    }
  }
  const conflict = invalid || values.size > 1;
  return { values, conflict, serial: conflict ? "" : [...values][0] ?? "" };
}

function getRecordId(record: unknown) {
  return isRecord(record) && (typeof record.id === "string" || typeof record.id === "number")
    ? String(record.id)
    : null;
}

function dedupeById(records: Array<Record<string, unknown>>) {
  const result: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const record of records) {
    const id = getRecordId(record) ?? JSON.stringify(record);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    result.push(record);
  }
  return result;
}

async function zendeskFetch(path: string, init: RequestInit = {}) {
  const baseUrl = getZendeskBaseUrl();
  const request = (token: string) => {
    const headers = new Headers(init.headers);
    if (!headers.has("accept")) headers.set("accept", "application/json");
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    headers.set("authorization", `Bearer ${token}`);
    return fetch(baseUrl + path, {
      ...init, headers, cache: "no-store", redirect: "error",
      signal: init.signal ?? AbortSignal.timeout(20_000),
    });
  };
  let token = await measureTiming("oauth_max", getZendeskOAuthAccessToken);
  let response = await request(token);
  if (response.status === 401) {
    invalidateZendeskOAuthAccessToken(token);
    // Never replay a ticket/upload/update: a response is not delivery proof.
    if (["GET", "HEAD"].includes((init.method ?? "GET").toUpperCase())) {
      await response.body?.cancel();
      token = await measureTiming("oauth_max", getZendeskOAuthAccessToken);
      response = await request(token);
      if (response.status === 401) invalidateZendeskOAuthAccessToken(token);
    }
  }

  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    throw new ApiError(502, response.status === 403 ? "ZENDESK_PERMISSION_DENIED" : "ZENDESK_AUTH_FAILED", response.status === 403
      ? "Zendesk 조회 권한이 부족합니다. 관리자 화면의 업무 시스템 연결에서 해당 기능의 OAuth 범위와 연결 계정 권한을 확인해 주세요."
      : "Zendesk OAuth 인증에 실패했습니다. 관리자 화면에서 연결을 다시 확인하세요.");
  }
  const data = await parseJson(response);

  if (!response.ok) {
    const summary = summarizeZendeskError(data);
    console.error(
      JSON.stringify({
        level: "warn",
        message: "zendesk_request_failed",
        path,
        status: response.status,
        response: summary,
      }),
    );

    const message = [summary?.description || summary?.error || "Zendesk 요청을 처리할 수 없습니다.", summary?.details]
      .filter(Boolean)
      .join(": ");

    throw new ApiError(
      response.status === 429 ? 429 : 502,
      "ZENDESK_REQUEST_FAILED",
      message,
    );
  }

  return data;
}

async function parseJson(response: Response) {
  const text = await response.text();
  return text ? (JSON.parse(text) as unknown) : {};
}

function summarizeZendeskError(data: unknown) {
  if (!isRecord(data)) {
    return null;
  }

  return {
    error: typeof data.error === "string" ? data.error : undefined,
    description: typeof data.description === "string" ? data.description : undefined,
    details: summarizeZendeskDetails(data.details),
  };
}

function summarizeZendeskDetails(details: unknown) {
  const messages = collectDetailMessages(details).slice(0, 5);
  return messages.length > 0 ? messages.join(" / ") : undefined;
}

function collectDetailMessages(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectDetailMessages(item));
  }
  if (!isRecord(value)) {
    return [];
  }

  const direct = ["description", "message", "error"].flatMap((key) => collectDetailMessages(value[key]));
  const nested = Object.entries(value)
    .filter(([key]) => !["description", "message", "error"].includes(key))
    .flatMap(([key, item]) => collectDetailMessages(item).map((message) => `${key}: ${message}`));

  return [...direct, ...nested];
}

function getZendeskTicketUrl(ticketId: string) {
  const subdomain = process.env.ZENDESK_SUBDOMAIN;
  return subdomain ? `https://${subdomain}.zendesk.com/agent/tickets/${ticketId}` : null;
}

function buildConfiguredCustomFields(
  body: Record<string, unknown>,
  settings: ZendeskSettings,
): TicketDraft["customFields"] {
  const fieldValues = isRecord(body.fieldValues) ? body.fieldValues : {};

  return Object.entries(settings.fields)
    .map<TicketDraft["customFields"][number] | null>(([name, id]) => {
      const value = fieldValues[name] ?? settings.defaultValues[name];

      if (
        value === undefined ||
        value === null ||
        (typeof value === "string" && value.trim().length === 0)
      ) {
        return null;
      }

      return { id, value: String(value) };
    })
    .filter((value): value is TicketDraft["customFields"][number] => value !== null);
}
