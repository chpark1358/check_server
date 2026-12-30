import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";

const require = createRequire(import.meta.url);
function load(path, mocks = {}) {
  const output = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", output)(name => name in mocks ? mocks[name] : require(name), mod, mod.exports);
  return mod.exports;
}
const timing = load("../src/lib/server/request-timing.ts");
function metrics(response) {
  return Object.fromEntries((response.headers.get("server-timing") ?? "").split(", ").filter(Boolean).map(part => {
    const [name, duration] = part.split(";"); return [name, Number(duration.slice(4))];
  }));
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const response = () => Response.json({ ok: true, unchanged: [1, 2] });
function withEnv(values, action) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  return Promise.resolve().then(action).finally(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

test("only exact Preview GET search routes expose diagnostics", async () => withEnv({ VERCEL_ENV: "preview" }, async () => {
  const paths = ["/api/history/overview", "/api/documents", "/api/admin/overview"];
  for (const pathname of paths) assert.equal(timing.isSearchTimingEnabled({ method: "GET", nextUrl: { pathname } }), true);
  for (const request of [{ method: "POST", nextUrl: { pathname: paths[0] } }, { method: "GET", nextUrl: { pathname: "/api/documents/check-report" } }, {}]) {
    assert.equal(timing.isSearchTimingEnabled(request), false);
  }
  for (const env of ["production", "development", ""]) {
    process.env.VERCEL_ENV = env;
    assert.equal(timing.isSearchTimingEnabled({ method: "GET", nextUrl: { pathname: paths[0] } }), false);
  }
  const result = await timing.withSearchTiming(false, async () => {
    await timing.measureTiming("auth", async () => {});
    return response();
  });
  assert.equal(result.headers.has("server-timing"), false);
  assert.deepEqual(await result.json(), { ok: true, unchanged: [1, 2] });
}));

test("only successful Preview directory lookups receive bounded match diagnostics", async()=>withEnv({VERCEL_ENV:"preview", VERCEL_REGION:"iad1"},async()=>{
  for(const pathname of ["/api/zendesk/organizations","/api/zendesk/users"]){
    assert.equal(timing.isMatchTimingEnabled({method:"GET",nextUrl:{pathname}}),true);
    assert.equal(timing.isMatchTimingEnabled({method:"POST",nextUrl:{pathname}}),false);
  }
  assert.equal(timing.isMatchTimingEnabled({method:"GET",nextUrl:{pathname:"/api/zendesk/tickets"}}),false);
  const ok=await timing.withSearchTiming(true,async()=>{
    await timing.measureTiming("org_lookup", async()=>{});
    await timing.measureTiming("sensitive@example.invalid", async()=>{});
    return response();
  },"match");
  assert.equal(ok.headers.get("X-Match-Region"),"iad1");
  assert.equal(ok.headers.get("Cache-Control"),"private, no-store");
  assert.ok(Number.isFinite(metrics(ok).org_lookup));
  assert.doesNotMatch(ok.headers.get("Server-Timing"),/sensitive|@/);
  const denied=await timing.withSearchTiming(true,async()=>new Response(null,{status:403}),"match");
  assert.equal(denied.headers.has("Server-Timing"),false);
  process.env.VERCEL_ENV="production";
  assert.equal(timing.isMatchTimingEnabled({method:"GET",nextUrl:{pathname:"/api/zendesk/users"}}),false);
  assert.equal((await timing.withSearchTiming(true,async()=>response(),"match")).headers.has("Server-Timing"),false);
}));

test("Redis transport counts and durations are request-local and only visible on successful Preview matches", async () =>
  withEnv({ VERCEL_ENV: "preview" }, async () => {
    const run = (count, scope = "match", status = 200) => timing.withSearchTiming(true, async () => {
      for (let n = 0; n < count; n++) {
        const value = await timing.measureRateTransport(async () => { await sleep(2); return "not-for-headers"; });
        assert.equal(value, "not-for-headers");
      }
      return new Response(null, { status });
    }, scope);
    const [pair, single, blocked, checkup, search] = await Promise.all([
      run(2), run(1), run(1, "match", 429), run(1, "checkup"), run(1, "search"),
    ]);
    for (const [result, count] of [[pair, 2], [single, 1]]) {
      assert.equal(result.headers.get("x-match-rate-requests"), String(count));
      assert.ok(metrics(result).rl_http > 0);
      assert.doesNotMatch(result.headers.get("server-timing"), /not-for-headers/);
    }
    process.env.VERCEL_ENV = "production";
    for (const result of [blocked, checkup, search, await run(2)]) {
      assert.equal(result.headers.has("x-match-rate-requests"), false);
      assert.equal(metrics(result).rl_http, undefined);
    }
  }));

test("Preview rate transport preserves the two independent Upstash scopes, budgets and 429s", async (t) =>
  withEnv({ VERCEL_ENV: "preview", KV_REST_API_URL: "https://redis.example.invalid", KV_REST_API_TOKEN: "not-a-secret" }, async () => {
    class ApiError extends Error {
      constructor(status, code, message) { super(message); this.status = status; this.code = code; }
    }
    // Intercept at the HTTP boundary. The real SDK still builds and dispatches the commands.
    const commands = [];
    const counters = new Map();
    t.mock.method(globalThis, "fetch", async (_path, options) => {
      const body = JSON.parse(options.body);
      const reply = cmd => {
        commands.push(cmd);
        const key = cmd[3].split(":").slice(0, -1).join(":");
        const used = counters.get(key) || 0;
        if (used >= 30) return { result: [-1, 30] };
        counters.set(key, used + 1);
        return { result: [29 - used, 30] };
      };
      return Response.json(Array.isArray(body[0]) ? body.map(reply) : reply(body));
    });
    const limits = load("../src/lib/server/rate-limit.ts", {
      "server-only": {}, "@/lib/server/request-timing": timing, "@/lib/server/api": { ApiError },
    });
    const take = (scope, actor = "fixture") => limits.enforceRateLimit("zendesk-" + scope + ":" + actor, 30, 60_000);
    const pair = await timing.withSearchTiming(true, async () => {
      await take("organizations");
      await take("users");
      return response();
    }, "match");
    assert.equal(pair.headers.get("x-match-rate-requests"), "2");
    assert.ok(metrics(pair).rl_http >= 0);
    assert.doesNotMatch(pair.headers.get("server-timing"), /fixture|redis\.example|not-a-secret/);
    for (const scope of ["organizations", "users"]) {
      for (let i = 1; i < 30; i++) await take(scope);
      await assert.rejects(take(scope), { status: 429, code: "RATE_LIMITED" });
      await take(scope, "different-actor");
      assert.equal(counters.get("checksrv:rl:zendesk-" + scope + ":fixture"), 30);
      assert.equal(counters.get("checksrv:rl:zendesk-" + scope + ":different-actor"), 1);
    }
    assert.equal(commands.length, 64);
    for (const cmd of commands) {
      assert.equal(cmd[0].toLowerCase(), "evalsha");
      assert.equal(Number(cmd.at(-4)), 30);
      assert.equal(Number(cmd.at(-2)), 60_000);
      assert.equal(Number(cmd.at(-1)), 1);
    }
  }));

test("checkup phase headers are scoped to successful Preview POST requests",async()=>withEnv({
  VERCEL_ENV:"preview",VERCEL_REGION:"iad1",VERCEL_GIT_COMMIT_SHA:"b".repeat(40),
},async()=>{
  const args={method:"POST",nextUrl:{pathname:"/api/solution/checkup"}};
  assert.equal(timing.isCheckupTimingEnabled(args),true);
  assert.equal(timing.isCheckupTimingEnabled({...args,method:"GET"}),false);
  assert.equal(timing.isCheckupTimingEnabled({...args,nextUrl:{pathname:"/api/solution/login"}}),false);
  const res=await timing.withSearchTiming(true,async()=>{
    for(const key of ["auth","profile","rate","input","session","crm","history","audit","serialize"])await timing.measureTiming(key,async()=>{});
    return response();
  },"checkup");
  const m=metrics(res);
  for(const key of ["auth","profile","rate","input","session","crm","history","audit","serialize","server"])assert.ok(Number.isFinite(m[key]),key);
  assert.equal(res.headers.get("X-Checkup-Region"),"iad1");
  assert.equal(res.headers.get("X-Search-Variant"),null);
  for(const status of [401,403,429,500]){
    const denied=await timing.withSearchTiming(true,async()=>new Response(null,{status}),"checkup");
    assert.equal(denied.headers.has("Server-Timing"),false);
  }
  process.env.VERCEL_ENV="production";
  assert.equal(timing.isCheckupTimingEnabled(args),false);
  assert.equal((await timing.withSearchTiming(true,async()=>response(),"checkup")).headers.has("Server-Timing"),false);
}));

test("concurrent requests isolate their metrics and failed phases keep original errors", async () => {
  const [first, second] = await Promise.all([
    timing.withSearchTiming(true, async () => {
      await timing.measureTiming("auth", () => sleep(20));
      const error = new Error("original");
      await assert.rejects(timing.measureTiming("profile", async () => { throw error; }), candidate => candidate === error);
      return response();
    }),
    timing.withSearchTiming(true, async () => {
      await timing.measureTiming("enrich", () => sleep(5));
      return response();
    }),
  ]);
  assert.ok(metrics(first).auth >= 10);
  assert.ok(metrics(first).profile >= 0);
  assert.equal(metrics(first).enrich, undefined);
  assert.equal(metrics(second).auth, undefined);
  assert.equal(metrics(second).profile, undefined);
  assert.ok(metrics(second).enrich >= 0);
});

test("parallel DB wall time stays distinct from summed query round trips", async () => {
  const result = await timing.withSearchTiming(true, async () => {
    await timing.measureTiming("db", () => Promise.all([
      timing.measureQuery("q_rows", () => sleep(40)),
      timing.measureQuery("q_total", () => sleep(40)),
    ]));
    return timing.measureSync("serialize", response);
  });
  const m = metrics(result);
  assert.ok(m.db_sum > m.db * 1.5);
  assert.ok(Math.abs(m.db_sum - m.q_rows - m.q_total) < 0.03);
  assert.ok(m.server >= m.db);
  assert.ok(m.serialize >= 0);
});

test("fixed labels omit dynamic values and validate deployment revision and region", async () => withEnv({ VERCEL_GIT_COMMIT_SHA: "a".repeat(40), VERCEL_REGION: "icn1" }, async () => {
  const result = await timing.withSearchTiming(true, async () => {
    await timing.measureTiming("token-from-request", async () => {});
    return response();
  });
  assert.equal(result.headers.get("x-search-revision"), "a".repeat(40));
  assert.equal(result.headers.get("x-search-region"), "icn1");
  assert.equal(result.headers.get("x-search-variant"), "optimized");
  assert.equal(result.headers.get("server-timing").includes("token-from-request"), false);
  process.env.VERCEL_GIT_COMMIT_SHA = "unsafe\r\nvalue";
  process.env.VERCEL_REGION = "ICN1;token=unsafe";
  const invalid = await timing.withSearchTiming(true, async () => response());
  assert.equal(invalid.headers.has("x-search-revision"), false);
  assert.equal(invalid.headers.has("x-search-region"), false);
  delete process.env.VERCEL_REGION;
  const missing = await timing.withSearchTiming(true, async () => response());
  assert.equal(missing.headers.has("x-search-region"), false);
}));

test("API instrumentation preserves authorization and JSON responses on success and denial", async () => withEnv({ VERCEL_ENV: "preview" }, async () => {
  const calls = [];
  const supabase = {
    auth: { getUser: async () => { calls.push("auth"); return { data: { user: { id: "fixture", email: "fixture@example.invalid" } }, error: null }; } },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => { calls.push("profile"); return { data: { role: "operator" }, error: null }; } }) }) }),
  };
  const api = load("../src/lib/server/api.ts", {
    "server-only": {}, "next/server": { NextResponse: { json: Response.json } },
    "@/lib/server/request-timing": timing,
    "@/lib/supabase/server": { createServiceRoleSupabaseClient: () => supabase },
  });
  const request = { method: "GET", nextUrl: new URL("https://fixture.invalid/api/documents"), headers: new Headers({ authorization: "Bearer fixture" }) };
  const good = await api.withApiHandler(request, async id => {
    await api.requireRole(request, id, "operator");
    return api.apiOk(id, { documents: [] });
  });
  const goodMetrics = metrics(good);
  for (const key of ["server", "handler", "auth", "profile", "serialize"]) assert.ok(goodMetrics[key] >= 0);
  assert.deepEqual(calls, ["auth", "profile"]);
  assert.equal(good.status, 200);
  assert.deepEqual((await good.json()).documents, []);
  const denied = await api.withApiHandler(request, async id => {
    await api.requireRole(request, id, "admin");
    throw new Error("must never reach business code");
  });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, "FORBIDDEN");
  assert.ok(metrics(denied).serialize >= 0);
}));

test("checkup overlap never double counts the post-CRM phase",async()=>withEnv({VERCEL_ENV:"preview"},async()=>{
  const res=await timing.withSearchTiming(true,async()=>{
    await timing.measureTiming("post",()=>Promise.all([
      timing.measureTiming("history",()=>sleep(20)),
      timing.measureTiming("audit",()=>sleep(20)),
    ]));
    return response();
  },"checkup");
  const m=metrics(res);
  assert.ok(m.post>=Math.max(m.history,m.audit));
  assert.ok(Math.abs(m.overlap-Math.max(0,m.history+m.audit-m.post))<0.05);
}));
