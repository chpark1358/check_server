import type { CheckResult } from "@/components/check-flow/check-flow-panel";
import { collectedServiceText, collectionWarning, getBatchCheckReviewReasons } from "@/lib/check-result-presentation";

export type FileProof = { fileName: string; size: number };
export type GeneratedUpload = FileProof & { type: "pdf" | "docx"; token: string; dryRun: boolean };
type Document = { id: string; serial: string; companyName: string; expiresAt: string;
  pdf: FileProof | null; docx: FileProof; changes?: string[] };
export type SendTarget = {
  key: string; serial: string; company: string; result: CheckResult | null;
  organizationId: string; requesterEmail: string; ccEmails: string[];
  mappingSerial?: string; mappingName?: string; document: Document | null;
  manual: string[]; generated: string[]; subject: string; body: string;
};
export type ReviewedTarget = { organization: string; warnings: string[]; key: string };
type Directory = {
  organizations: (query: string) => Promise<{ matchedOrganization: { id: string | number; name?: string; matched_serial?: string | null; serial_conflict?: boolean } | null; matchIssue?: string | null }>;
  users: (id: string) => Promise<{ users: Array<{ email?: string | null }> }>;
};
const normalized = (text?: string | null) => (text ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const serialKey = (s: string) => /^(?:LO)?\d{4,}$/i.test(s.trim()) ? s.trim().replace(/^LO/i,"") : "";
const sameSerial = (a: string,b: string) => Boolean(serialKey(a)) && serialKey(a) === serialKey(b);

export function documentChanges(result: CheckResult, flags: Partial<Record<"agent" | "iptables", boolean>>) {
  return (["agent","iptables"] as const).flatMap(key => {
    if (flags[key] == null) return [];
    const before = collectedServiceText(result,key,result.flags[key]);
    const after = flags[key] ? "정상" : "이상";
    return before === after ? [] : [(key === "agent" ? "에이전트" : "방화벽 정책") + " · 수집 " + before + " → 문서 " + after];
  });
}

export function validateDocument(doc: Document, serial: string, now = Date.now()) {
  if (!sameSerial(doc.serial,serial)) throw new Error("점검 결과와 첨부 문서의 시리얼이 다릅니다.");
  if (!(Date.parse(doc.expiresAt) > now)) throw new Error("문서 보관 기한이 끝났거나 기한을 확인할 수 없습니다. 다시 생성하세요.");
}

// Check the upload response itself before its tokens can reach a ticket request.
export function verifyUploads(doc: Document, response: { documentId: string; uploads: GeneratedUpload[] }, types: Array<"docx" | "pdf">, dryRun: boolean) {
  if (response.documentId !== doc.id || response.uploads.length !== types.length ||
      !types.every(type => {
        const expected = doc[type];
        const upload = response.uploads.find(file => file.type === type);
        return expected && upload?.token?.trim() && upload.dryRun === dryRun && upload.size > 0 &&
          (!expected.size || upload.size === expected.size) && normalized(upload.fileName) === normalized(expected.fileName);
      })) throw new Error("첨부 문서의 식별자·형식·이름·크기 또는 발송 모드를 확인할 수 없습니다. 첨부를 다시 준비하세요.");
}

export async function reviewTarget(target: SendTarget, directory: Directory, now = Date.now()): Promise<ReviewedTarget> {
  const { result, document, serial, company, organizationId, requesterEmail } = target;
  const warnings: string[] = [];
  if (!organizationId || !requesterEmail.trim()) throw new Error("조직과 요청자를 선택하세요.");
  if (result && !sameSerial(serial,result.serial)) throw new Error("점검 대상의 시리얼을 다시 확인하세요.");
  if (target.mappingSerial !== undefined) {
    if (!target.mappingSerial.trim()) warnings.push("시리얼이 없는 매핑을 수동으로 연결했습니다.");
    else if (!sameSerial(target.mappingSerial,serial)) throw new Error("다른 시리얼의 매핑은 사용할 수 없습니다.");
    if (target.mappingName && normalized(company) !== normalized(target.mappingName)) warnings.push("저장된 고객명과 점검 고객명이 다릅니다.");
  }
  if ((result || document) && !target.manual.length && !target.generated.length) throw new Error("점검 확인서가 첨부되지 않았습니다. 문서를 첨부하고 다시 확인하세요.");
  if (document && target.generated.length) {
    validateDocument(document,serial,now);
    if (normalized(document.companyName) !== normalized(company)) throw new Error("첨부 문서와 점검 고객명이 다릅니다. 올바른 확인서를 첨부하세요.");
    if (document.changes) warnings.push(...document.changes);
    else warnings.push("문서함 자료는 생성 당시 설정을 확인할 수 없습니다. 원본 PDF를 확인하세요.");
  }
  if (target.manual.length) warnings.push("직접 첨부한 파일의 고객사와 내용을 확인하세요.");
  if (new Set([...target.generated,...target.manual].map(normalized)).size !== target.generated.length + target.manual.length)
    throw new Error("같은 이름의 첨부 파일이 있습니다. 중복 파일을 제거하세요.");
  if (result) {
    warnings.push(...getBatchCheckReviewReasons(result));
    const age = collectionWarning(result, now);
    if (age && !warnings.includes(age)) warnings.push(age);
  }
  let organization = company;
  if (serial) {
    const response = await directory.organizations(new URLSearchParams({query:company.trim().length >= 2 ? company : serial,serial,autoMatch:"true"}).toString());
    const org = response.matchedOrganization;
    if (response.matchIssue || !org || org.serial_conflict || String(org.id) !== organizationId || !sameSerial(org.matched_serial || "",serial))
      throw new Error("Zendesk에서 해당 시리얼과 조직을 하나로 확인할 수 없습니다. 조직·매핑을 다시 확인하세요.");
    organization = org.name ?? "";
    if (!normalized(company) || normalized(organization) !== normalized(company)) warnings.unshift("점검 고객명과 Zendesk 조직명이 다릅니다.");
  }
  const { users } = await directory.users(organizationId);
  if (!users.some(user => normalized(user.email) === normalized(requesterEmail)))
    throw new Error("요청자가 현재 Zendesk 조직의 수신자 목록에 없습니다.");
  return { key: target.key, organization, warnings: [...new Set(warnings)] };
}

// In-memory only. Never write this identity or any addresses into logs/storage.
export function reviewIdentity(targets: SendTarget[], scope: unknown) {
  return JSON.stringify([scope, targets.map(({ result, document, ...target }) => [
    target, result?.retrievedAt, result?.system.checkTime, document?.id, document?.expiresAt, document?.changes
  ])]);
}

export type SendReview = { identity: string; rows: ReviewedTarget[]; confirmed: string[]; checkedAt: number };
export function reviewComplete(review: SendReview | null, identity: string, count: number) {
  return !!review && count > 0 && review.rows.length === count && review.identity === identity &&
    review.rows.every(row => !row.warnings.length || review.confirmed.includes(row.key));
}
