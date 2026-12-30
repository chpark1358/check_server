import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { CheckResult } from "@/lib/server/check-result";
import { readOlderSnapshot, takeSnapshot, type Previous } from "@/lib/check-comparison";

type HistoryPlan = {
  readPrevious: () => Promise<Previous>;
  audit: { inspectionV1?: { scope: string; at: string; values: object } };
};

// Prepare once, before any IO. The read uses a strict earlier-than constraint so
// the current audit row cannot match even if its concurrent insert finishes first.
export function inspectionHistory(db: SupabaseClient, actorId: string, result: CheckResult, scope: string): HistoryPlan {
  const current = takeSnapshot(result);
  if (!current || Date.parse(current.at) > Date.now() + 300000) {
    return { readPrevious: async () => ({ status: "no-time" }), audit: {} };
  }
  if (!result.serial || (!result.companyId && !result.companyName)) {
    return { readPrevious: async () => ({ status: "unavailable" }), audit: {} };
  }
  return {
    audit: { inspectionV1: { scope, ...current } },
    readPrevious: async () => {
      try {
        const dateField = "metadata->inspectionV1->>at";
        let query = db.from("audit_logs").select("metadata")
          .eq("actor_id", actorId).eq("action", "solution.checkup").eq("target_type", "solution_serial")
          .eq("serial", result.serial).eq("metadata->inspectionV1->>scope", scope)
          .eq("metadata->>companyId", result.companyId || "");
        if (!result.companyId) query = query.eq("company_name", result.companyName);
        const { data, error } = await query.lt(dateField, current.at)
          .order(dateField, { ascending: false }).order("created_at", { ascending: false }).limit(1)
          .abortSignal(AbortSignal.timeout(2500));
        if (error || !data) return { status: "unavailable" };
        if (!data.length) return { status: "first" };
        const snapshot = readOlderSnapshot(data[0]?.metadata?.inspectionV1, current.at);
        return snapshot ? { status: "ready", snapshot } : { status: "unavailable" };
      } catch {
        return { status: "unavailable" };
      }
    },
  };
}
