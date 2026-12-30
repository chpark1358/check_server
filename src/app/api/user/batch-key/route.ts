import { hkdfSync } from "node:crypto";
import type { NextRequest } from "next/server";
import { apiOk, ApiError, requireRole, withApiHandler } from "@/lib/server/api";
import { enforceRateLimit } from "@/lib/server/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Only the signed-in operator's scoped browser key leaves this endpoint.
// Preview and production deliberately cannot unlock one another's drafts.
export function GET(request: NextRequest) {
  return withApiHandler(request, async (requestId) => {
    const auth = await requireRole(request, requestId, "operator");
    await enforceRateLimit("batch-workspace:" + auth.user.id, 30, 60_000);
    const master = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!master) throw new ApiError(503, "BATCH_KEY_UNAVAILABLE", "저장한 작업을 열 수 없습니다.");
    const scope = JSON.stringify(["inspection-batch-v1",process.env.VERCEL_ENV || "local",request.nextUrl.host,auth.user.id]);
    const material = hkdfSync("sha256", master, "check-server:local-draft:v1", scope, 32);
    const response = apiOk(requestId, { owner:auth.user.id, material:Buffer.from(material).toString("base64") });
    response.headers.set("Cache-Control","private, no-store");
    response.headers.set("Vary","Authorization");
    return response;
  });
}
