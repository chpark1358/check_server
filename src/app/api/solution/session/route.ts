import type { NextRequest } from "next/server";
import { ApiError, apiOk, requireRole, withApiHandler } from "@/lib/server/api";
import { readSolutionSessionFromRequest } from "@/lib/server/solution-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// CRM cookies are intentionally limited to /api/solution. Only report their
// local validity for the authenticated administrator, never the cookie data.
export function GET(request: NextRequest) {
  return withApiHandler(request, async requestId => {
    const auth = await requireRole(request, requestId, "admin");
    let status: "session" | "sign-in" | "unset" = "unset";
    if (process.env.SOLUTION_API_BASE_URL?.trim()) {
      try {
        readSolutionSessionFromRequest(request, auth.user.id);
        status = "session";
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 401) throw error;
        status = "sign-in";
      }
    }
    const response = apiOk(requestId, { status });
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("Vary", "Authorization, Cookie");
    return response;
  });
}
