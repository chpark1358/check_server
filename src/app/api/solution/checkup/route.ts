import type { NextRequest } from "next/server";
import {
  ApiError,
  apiOk,
  assertNonEmptyString,
  readJsonObject,
  requireRole,
  withApiHandler,
} from "@/lib/server/api";
import { writeAuditLog } from "@/lib/server/audit";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { readSolutionSessionFromRequest } from "@/lib/server/solution-auth";
import { fetchCheckup } from "@/lib/server/solution-checkup";
import type { CheckResult } from "@/lib/server/check-result";
import { inspectionHistory } from "@/lib/server/inspection-history";
import { measureTiming, measureSync } from "@/lib/server/request-timing";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function POST(request: NextRequest) {
  return withApiHandler(request, async (requestId) => {
    const auth = await requireRole(request, requestId, "operator");
    await measureTiming("rate", () => enforceRateLimit(`solution-checkup:${auth.user.id}`, 30, 60_000));

    const body = await measureTiming("input", () => readJsonObject(request));
    const serial = assertNonEmptyString(body.serial, "SERIAL_REQUIRED", "시리얼이 필요합니다.");
    const { token, tokenType } = measureSync("session", () => readSolutionSessionFromRequest(request, auth.user.id));

    let result: CheckResult;
    const started=Date.now();
    try {
      ({ result } = await measureTiming("crm", () => fetchCheckup(serial, token, tokenType)));
    } catch (error) {
      await writeAuditLog(auth.supabase, auth.user, "solution.checkup_failed", "solution_serial", serial, {
        requestId,
        durationMs:Math.max(0,Date.now()-started),
        serial,
        errorCode: error instanceof ApiError ? error.code : "SOLUTION_CHECKUP_FAILED",
        errorSummary: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }

    const retrievedAt = new Date().toISOString();
    const { readPrevious, audit } = inspectionHistory(
      auth.supabase, auth.user.id, result, process.env.VERCEL_ENV ?? "development",
    );
    const [previous] = await measureTiming("post", () => Promise.all([
      measureTiming("history", readPrevious),
      measureTiming("audit", () => writeAuditLog(auth.supabase, auth.user, "solution.checkup", "solution_serial", result.serial || serial, {
        requestId,
        durationMs: Math.max(0, Date.parse(retrievedAt) - started),
        companyId: result.companyId,
        companyName: result.companyName,
        warningsCount: result.warnings.length,
        ...audit,
      })),
    ]));

    return apiOk(requestId, { result: { ...result, retrievedAt, previous } });
  });
}
