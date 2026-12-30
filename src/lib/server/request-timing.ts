import { AsyncLocalStorage } from "node:async_hooks";

// Durations include Supabase HTTP round trips; they are not database execution plans.
// Labels and descriptions are fixed so tokens, filters and SQL never enter headers.
const descriptions = {
  server: "API handler wall time",
  handler: "Route handler including nested phases",
  auth: "Supabase Auth round trip",
  profile: "Permission profile round trip",
  org_limit: "Organization request limit",
  user_limit: "Recipient request limit",
  rl_http: "Cumulative rate limit HTTP client time",
  org_lookup: "Organization resolution wall time",
  candidates: "Candidate search wall time",
  by_serial: "All serial searches",
  serial_field: "Serial field search",
  serial_text: "Full serial search",
  serial_digits: "Numeric serial search",
  serial_external: "External identifier search",
  by_name: "Company autocomplete",
  details: "Organization detail wall time",
  detail_sum: "Cumulative detail request time",
  user_lookup: "Recipient lookup wall time",
  user_list: "End user search",
  tickets: "Ranking evidence search",
  fallback: "Fallback user search",
  ranking: "Recipient ranking",
  oauth_max: "Longest token wait within an upstream request",
  rate: "Checkup rate limit",
  input: "Checkup body read",
  session: "CRM session validation",
  crm: "CRM fetch and normalization",
  history: "Previous inspection read",
  post: "History read and audit write wall time",
  overlap: "Overlapping portion of history and audit",
  db: "Parallel search queries wall time",
  db_sum: "Sum of overlapping search query round trips",
  audit: "Audit log write round trip",
  actor: "Actor filter profile round trip",
  enrich: "Page profile enrichment round trip",
  auth_enrich: "Page Auth enrichment wall time",
  serialize: "JSON response construction",
  q_rows: "Main page query round trip",
  q_audit: "Check page query round trip",
  q_mail: "Mail page query round trip",
  q_documents: "Document page query round trip",
  q_total: "Total count round trip",
  q_pdf_ready: "Ready PDF count round trip",
  q_attached: "Attached document count round trip",
  q_check_count: "Check count round trip",
  q_document_count: "Document count round trip",
  q_mail_count: "Mail count round trip",
  q_check_failed: "Failed check count round trip",
  q_document_failed: "Failed document count round trip",
  q_mail_failed: "Failed mail count round trip",
  q_recent_audit: "Recent audit count round trip",
  q_recent_documents: "Recent document count round trip",
  q_recent_sends: "Recent send count round trip",
  q_recent_failed: "Recent failed send count round trip",
} as const;

type TimingName = keyof typeof descriptions;
type QueryTimingName = Extract<TimingName, `q_${string}`>;
type TimingState = {
  startedAt: number;
  durations: Partial<Record<TimingName, number>>;
  rateRequests?: number;
};
const context = new AsyncLocalStorage<TimingState>();
const searchPaths = new Set(["/api/history/overview", "/api/documents", "/api/admin/overview"]);
// Change only when deploying a measured optimization after recording its baseline.
const SEARCH_TIMING_VARIANT: "baseline" | "optimized" = "optimized";

export function isSearchTimingEnabled(request: { method?: string; nextUrl?: { pathname: string } }) {
  return process.env.VERCEL_ENV === "preview" && request.method === "GET" && searchPaths.has(request.nextUrl?.pathname ?? "");
}

export function isMatchTimingEnabled(request: {method?:string;nextUrl?:{pathname:string}}) {
  const path=request.nextUrl?.pathname;
  return process.env.VERCEL_ENV==="preview" && request.method==="GET" &&
    (path==="/api/zendesk/organizations" || path==="/api/zendesk/users" ||
      path==="/api/validation/sin1");
}

export function isCheckupTimingEnabled(request: { method?: string; nextUrl?: { pathname: string } }) {
  return process.env.VERCEL_ENV === "preview" && request.method === "POST" && request.nextUrl?.pathname === "/api/solution/checkup";
}

export async function withSearchTiming<T extends { headers: Headers; status?: number }>(
  enabled: boolean, action: () => Promise<T>, scope: "search" | "checkup" | "match" = "search",
): Promise<T> {
  if (!enabled) return action();
  const state: TimingState = { startedAt: performance.now(), durations: {} };
  if (scope === "match" && process.env.VERCEL_ENV === "preview") state.rateRequests = 0;
  return context.run(state, async () => {
    const response = await action();
    // Only successful, authenticated preview calls receive workflow timings.
    if (scope !== "search" && (response.status !== 200 || process.env.VERCEL_ENV !== "preview")) return response;
    record(state, "server", performance.now() - state.startedAt);
    const { history, audit, post } = state.durations;
    if (scope === "checkup" && history !== undefined && audit !== undefined && post !== undefined) {
      record(state, "overlap", history + audit - post);
    }
    response.headers.set("Server-Timing", Object.entries(descriptions)
      .filter(([name]) => state.durations[name as TimingName] !== undefined)
      .map(([name, description]) => `${name};dur=${state.durations[name as TimingName]!.toFixed(2)};desc="${description}"`)
      .join(", "));
    const prefix = scope === "match" ? "X-Match" : scope === "checkup" ? "X-Checkup" : "X-Search";
    if (state.rateRequests !== undefined) {
      response.headers.set("X-Match-Rate-Requests", String(state.rateRequests));
    }
    const revision = process.env.VERCEL_GIT_COMMIT_SHA;
    if (revision && /^[a-f0-9]{40,64}$/i.test(revision)) response.headers.set(prefix + "-Revision", revision);
    const region = process.env.VERCEL_REGION;
    if (region && /^[a-z]{3}[0-9]$/.test(region)) response.headers.set(prefix + "-Region", region);
    if (state.rateRequests !== undefined && state.durations.user_lookup !== undefined &&
        revision && /^[0-9a-f]{40}$/.test(revision) && region === "hnd1") {
      const v = Object.fromEntries(Object.entries(state.durations)
        .filter(([name]) => /^(server|auth|profile|org_limit|user_limit|rl_http|org_lookup|user_lookup|by_serial|oauth_max)$/.test(name))
        .map(([k,d])=>[k,Number(d.toFixed(2))]));
      console.info("PREVIEW_RATE_TRIAL", JSON.stringify({ rev: revision.slice(0,7), region, calls: state.rateRequests, ...v }));
    }
    if (scope === "search") response.headers.set("X-Search-Variant", SEARCH_TIMING_VARIANT);
    else response.headers.set("Cache-Control", "private, no-store");
    return response;
  });
}

function record(state: TimingState, name: TimingName, duration: number) {
  if (!(name in descriptions) || !Number.isFinite(duration)) return;
  const current = state.durations[name] ?? 0;
  state.durations[name] = name === "oauth_max" ? Math.max(current, duration) : current + Math.max(0, duration);
}

export async function measureTiming<T>(name: TimingName, action: () => PromiseLike<T> | T): Promise<T> {
  const state = context.getStore();
  if (!state) return action();
  const startedAt = performance.now();
  try { return await action(); }
  finally { record(state, name, performance.now() - startedAt); }
}

// Count SDK transport invocations. Retries inside the HTTP client are included in elapsed time.
export function measureRateTransport<T>(action: () => Promise<T>): Promise<T> {
  const state = context.getStore();
  if (state?.rateRequests === undefined) return action();
  state.rateRequests++;
  return measureTiming("rl_http", action);
}

export async function measureQuery<T>(name: QueryTimingName, action: () => PromiseLike<T> | T): Promise<T> {
  const state = context.getStore();
  if (!state) return action();
  const startedAt = performance.now();
  try { return await action(); }
  finally {
    const duration = performance.now() - startedAt;
    record(state, name, duration);
    record(state, "db_sum", duration);
  }
}

export function measureSync<T>(name: TimingName, action: () => T): T {
  const state = context.getStore();
  if (!state) return action();
  const startedAt = performance.now();
  try { return action(); }
  finally { record(state, name, performance.now() - startedAt); }
}
