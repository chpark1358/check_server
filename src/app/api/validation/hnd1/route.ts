import type { NextRequest } from "next/server";
import { GET as organizations } from "@/app/api/zendesk/organizations/route";
import { isRealZendeskSendAllowed } from "@/lib/env";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Temporary deployment comparison. Reuse normal role checks, limits and matching.
export async function GET(request: NextRequest) {
  if (process.env.VERCEL_ENV !== "preview" || process.env.VERCEL_GIT_COMMIT_REF !== "codex/preview-sandbox" ||
      isRealZendeskSendAllowed() || request.nextUrl.searchParams.get("autoMatch") !== "true" ||
      request.nextUrl.searchParams.get("includeUsers") !== "true") {
    return new Response(null, { status: 404 });
  }
  const response = await organizations(request);
  const revision = response.headers.get("x-match-revision");
  if (response.status === 200 && revision && /^[a-f0-9]{40}$/.test(revision)) {
    const v: Record<string,number> = {};
    for (const item of (response.headers.get("server-timing") ?? "").split(",")) {
      const pair = /^(server|auth|profile|org_limit|user_limit|rl_http|org_lookup|user_lookup|by_serial|oauth_max);dur=([\d.]+)/.exec(item.trim());
      if (pair) v[pair[1]] = Number(pair[2]);
    }
    // No query, serial, account, match result or credential in the comparison log.
    console.info("PREVIEW_RATE_TRIAL", JSON.stringify({ rev: revision.slice(0, 7),
      region: process.env.VERCEL_REGION, calls: Number(response.headers.get("x-match-rate-requests")), ...v }));
  }
  return response;
}
