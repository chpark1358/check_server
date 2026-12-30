import { checkFieldIssue, type CheckFieldKey } from "@/lib/check-result-quality";
import { collectionEpoch, getBatchCheckReviewReasons } from "@/lib/check-result-presentation";
import type { CheckResult } from "@/lib/server/check-result";

// These fields are the entire comparison payload. No CRM response, notes or contact details.
const metrics = [
  ["cpu","CPU", "system.cpuUsagePercent","%"],
  ["memory","메모리","system.memUsagePercent","%"],
  ["root","/","disks.root.usedPercent","%"],
  ["home","/home","disks.home.usedPercent","%"],
  ["storage","스토리지","disks.storage.usedPercent","%"],
  ["unverified","미인증 라이선스","license.unverified","건"],
  ["agent","에이전트","flags.agent",""],
  ["backup","DB 백업","flags.backup",""],
  ["web","웹 접속","flags.web",""],
  ["httpd","웹 서비스","flags.httpd",""],
  ["mysqld","DB 서비스","flags.mysqld",""],
  ["ntp","시간 동기화","flags.ntp",""],
  ["iptables","방화벽 정책","flags.iptables",""],
] as const;
type Key = typeof metrics[number][0];
type Value = number | boolean | null;
export type MetricSnapshot = { at: string; values: Record<Key,Value> };
export type Previous = { status: "first" | "unavailable" | "no-time" } | { status:"ready"; snapshot: MetricSnapshot };
type Input = Pick<CheckResult,"system" | "disks" | "license" | "quality"> & {
  flags: Record<string,boolean>; retrievedAt?: string;
};

export function valuesOf(r: Input): MetricSnapshot["values"] {
  const measured: Record<Key,Value> = {
    cpu:r.system.cpuUsagePercent, memory:r.system.memUsagePercent,
    root:r.disks.root.usedPercent, home:r.disks.home.usedPercent, storage:r.disks.storage.usedPercent,
    unverified:r.license.unverified, agent:r.flags.agent, backup:r.flags.backup,
    web:r.flags.web, httpd:r.flags.httpd, mysqld:r.flags.mysqld, ntp:r.flags.ntp, iptables:r.flags.iptables,
  };
  for (const [k,,path] of metrics) if (checkFieldIssue(r,path) !== null) measured[k] = null;
  return measured;
}

export function takeSnapshot(result: Input): MetricSnapshot | null {
  const at = collectionEpoch(result.system.checkTime);
  if (at === null || checkFieldIssue(result,"system.checkTime")) return null;
  return { at:new Date(at).toISOString(), values: valuesOf(result) };
}

function validReading(unit: string, v: unknown) {
  if (v === null) return true;
  if (!unit) return typeof v === "boolean";
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && (unit === "%" ? v <= 100 : Number.isInteger(v));
}

export function readOlderSnapshot(raw: unknown, before: string): MetricSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const {at,values} = raw as MetricSnapshot;
  if (typeof at !== "string" || !(Date.parse(at) < Date.parse(before)) || !values) return null;
  const clean = {} as MetricSnapshot["values"];
  for (const [key,,,unit] of metrics) {
    if (!validReading(unit,values[key])) return null;
    clean[key] = values[key];
  }
  return {at,values:clean};
}

const labelValue = (v: Value, unit:string) => v == null ? "미수집" : typeof v === "boolean" ? v ? "정상" : "이상" : String(v)+unit;
export function compareMetrics(result: Input, older: MetricSnapshot) {
  const current = valuesOf(result);
  return metrics.map(([key,label,path,unit]) => {
    const left = older.values[key], right = current[key];
    let change = "동일", tone = "same";
    if (left === null || right === null) {
      change = left === null && right !== null ? "수집 시작" : "비교 불가";
      tone = "unknown";
    } else if (typeof left === "boolean" && right !== left) {
      change = right ? "회복" : "신규 이상"; tone = right ? "better" : "worse";
    } else if (typeof left === "number" && typeof right === "number") {
      const delta = Math.round((right-left)*100)/100;
      if (delta) {
        change = (delta > 0 ? "+" : "−") + Math.abs(delta) + (unit === "%" ? "%p" : unit);
        tone = delta > 0 ? "worse" : "better";
      }
    }
    return { key, label: key === "storage" ? (result.disks.storage.mount || label) : label,
      before:labelValue(left,unit), after:checkFieldIssue(result,path) === "invalid" ? "확인불가" : labelValue(right,unit), change,tone };
  });
}

export function summarizeCheck(result: Input & { warnings: string[]; serial: string; previous?: Previous }) {
  const reasons = getBatchCheckReviewReasons(result);
  const lines = [result.serial + " · " + (reasons.length ? "검토 필요" : "필수 항목 정상")];
  const collected = takeSnapshot(result);
  lines.push("수집 " + (collected ? formatKst(collected.at) : "시각 확인 필요"));
  const actions: string[] = [];
  for (const [key,disk] of Object.entries(result.disks)) {
    if (!checkFieldIssue(result,("disks." + key + ".usedPercent") as CheckFieldKey) && disk.usedPercent >= 80)
      actions.push((disk.mount || key) + " " + disk.usedPercent + "% · " + (disk.usedPercent >= 90 ? "여유 공간 확보 검토" : "용량 추이 확인"));
  }
  for (const reason of reasons) {
    if (!reason.startsWith("파티션 최대")) actions.push(reason);
  }
  if (!result.flags.agent && !checkFieldIssue(result,"flags.agent")) actions.push("에이전트 연결 및 서비스 상태 확인");
  const missingBackup = (["backup.latest","backup.sizeGb"] as const).filter(k=>checkFieldIssue(result,k));
  if (missingBackup.length) actions.push("백업 " + missingBackup.map(k=>k==="backup.latest"?"시각":"용량").join("·") + " 수집 확인");
  if (result.previous?.status === "ready") {
    const changes = compareMetrics(result,result.previous.snapshot).filter(d=>d.tone==="worse" || d.tone==="better");
    if (changes.length) actions.push("이전 대비 " + changes.map(d=>d.label + " " + d.change).join(" · "));
  }
  return { lines, actions };
}

export function formatKst(value: string) {
  return new Date(Date.parse(value) + 9*3600000).toISOString().slice(0,16).replace("T"," ")+" KST";
}
