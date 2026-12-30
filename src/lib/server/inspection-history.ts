import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { CheckResult } from "@/lib/server/check-result";
import { readOlderSnapshot, takeSnapshot, type Previous } from "@/lib/check-comparison";

type Comparison = { previous: Previous; audit: { inspectionV1?: { scope: string; at: string; values: object } } };

export async function inspectionHistory(db: SupabaseClient, actorId: string, result: CheckResult, scope: string): Promise<Comparison> {
  const current = takeSnapshot(result);
  if (!current || Date.parse(current.at) > Date.now()+300000) return { previous:{status:"no-time"}, audit:{} };
  if (!result.serial || (!result.companyId && !result.companyName)) return { previous:{status:"unavailable"}, audit:{} };
  const audit = { inspectionV1:{scope,...current} };
  try {
    // Keep the successful inspection log as the sole write. Exclude repeated reads of the same sample.
    const dateField = "metadata->inspectionV1->>at";
    let query = db.from("audit_logs").select("metadata")
      .eq("actor_id", actorId).eq("action","solution.checkup").eq("target_type","solution_serial")
      .eq("serial", result.serial).eq("metadata->inspectionV1->>scope",scope)
      .eq("metadata->>companyId",result.companyId || "");
    if (!result.companyId) query = query.eq("company_name",result.companyName);
    const { data,error } = await query.lt(dateField,current.at)
      .order(dateField,{ascending:false}).order("created_at",{ascending:false}).limit(1)
      .abortSignal(AbortSignal.timeout(2500));
    if (error || !data) return { previous:{status:"unavailable"}, audit };
    if (!data.length) return { previous:{status:"first"}, audit };
    const snapshot = readOlderSnapshot(data[0]?.metadata?.inspectionV1,current.at);
    return { previous: snapshot ? {status:"ready",snapshot} : {status:"unavailable"}, audit };
  } catch {
    return { previous:{status:"unavailable"}, audit };
  }
}
