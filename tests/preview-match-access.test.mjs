import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);
function load(path, mocks = {}) {
  const js = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const out = {};
  new Function("exports", "require", js)(out, k => Object.hasOwn(mocks, k) ? mocks[k] : require(k));
  return out;
}
const timing = load("../src/lib/server/request-timing.ts");
const uid = "00000000-0000-4000-8000-000000000111";
const alt = "00000000-0000-4000-8000-000000000222";
const target = "https://app.example.invalid/api/zendesk/organizations?autoMatch=true&includeUsers=true";
const env = async (run, mode = "preview") => {
  const old = process.env.VERCEL_ENV;
  process.env.VERCEL_ENV = mode;
  try { await run(); }
  finally { if (old == null) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = old; }
};
function fixture(options = {}) {
  const log = [];
  const query = type => () => ({
    select(){return this;},
    eq(field,id){ assert.equal(field,"id"); assert.equal(id, options.hint ?? uid); return this; },
    async maybeSingle() {
      log.push(type);
      if (type==="rls" && options.fault) return {error: {message:"fail"},data:null};
      return {
        data: type==="rls" && options.missing ? null : {id:options.rowId ?? uid,role:options.role ?? "operator"},
        error:null,
      };
    },
  });
  const service = {
    auth: {getUser:async token=>{
      assert.equal(token,"fixture"); log.push("auth");
      await delay(options.delay ?? 14); log.push("verified");
      return options.denied ? {error:{},data:{user:null}} :
        {data:{user:{id:uid,app_metadata:{role:"admin"}}},error:null};
    }},
    from: query("trusted"),
  };
  const m = load("../src/lib/server/api.ts", {
    "server-only":{}, "next/server":{NextResponse:{json:Response.json}},
    "@/lib/server/request-timing":timing,
    "@/lib/supabase/server":{
      createServiceRoleSupabaseClient:()=>service,
      createProfileReader:t=>{assert.equal(t,"fixture");return {from:query("rls")};},
      verifiedPreviewSubject:async()=>{
        log.push("claims");
        if (options.claimFailure) throw Error("key unavailable");
        if (options.slow) await delay(55);
        return options.hint ?? uid;
      },
    },
  });
  return {log,async run(params = {}) {
    const request={method:params.method??"GET",nextUrl:new URL(params.target??target),headers:new Headers({
      authorization:"Bearer fixture",...(params.control?{"x-match-comparison":"sequential"}:{}),
    })};
    return m.withApiHandler(request,async id=>{
      const access=await m.requireRole(request,id,params.role??"operator");
      log.push("business");
      return m.apiOk(id,{role:access.role});
    });
  }};
}

test("Preview auto-match overlaps RLS with getUser, then waits for live identity",()=>env(async()=>{
  const f=fixture(), r=await f.run();
  assert.deepEqual(f.log,["auth","claims","rls","verified","business"]);
  assert.equal(r.status,200);assert.equal((await r.json()).role,"operator");
  assert.match(r.headers.get("server-timing"),/profile_rls;dur=/);
  assert.match(r.headers.get("server-timing"),/auth_profile;dur=/);
  assert.doesNotMatch(r.headers.get("server-timing"),/fixture|00000000|operator/);
}));
test("profile speculation is disabled for control, manual, write and admin routes",()=>env(async()=>{
  for(const args of [{control:true},{target:target.split("?")[0]},{method:"POST"},{role:"admin"},{target:target.replace("organizations","users")}]){
    const f=fixture();await f.run(args);
    assert.ok(!f.log.includes("claims")&&!f.log.includes("rls"));
    assert.deepEqual(f.log.slice(0,3),["auth","verified","trusted"]);
  }
}));
test("no new authentication or timing behavior on main",()=>env(async()=>{
  const f=fixture(),r=await f.run();assert.equal(r.status,200);
  assert.deepEqual(f.log,["auth","verified","trusted","business"]);
  assert.equal(r.headers.get("server-timing"),null);
  assert.equal(r.headers.get("x-match-first-observed"),null);
},"production"));
test("live failure, mismatched user or row, permission denial, RLS errors stay closed",()=>env(async()=>{
  for(const [args,code] of [[{denied:true},401],[{hint:alt},401],[{rowId:alt},500],[{role:"viewer"},403],[{fault:true},500]]){
    const f=fixture(args),r=await f.run();
    assert.equal(r.status,code);assert.ok(!f.log.includes("business")&&!f.log.includes("trusted"));
    assert.equal(r.headers.has("server-timing"),false);
    assert.equal(r.headers.has("x-match-first-observed"),false);
  }
}));
test("delayed or unavailable claims and an empty RLS response use current verified profile",()=>env(async()=>{
  for(const options of [{slow:true},{claimFailure:true},{missing:true}]){
    const f=fixture(options),r=await f.run();
    assert.equal(r.status,200);assert.equal((await r.json()).role,"operator");
    assert.ok(f.log.indexOf("trusted")>f.log.indexOf("verified"));
    assert.equal(f.log.filter(x=>x==="rls").length,options.missing?1:0);
  }
}));
test("no profile reuse across calls or stale grants after role downgrades",()=>env(async()=>{
  const options={role:"operator"}, f=fixture(options);
  assert.equal((await f.run()).status,200);
  options.role="viewer";
  assert.equal((await f.run()).status,403);
  assert.equal(f.log.filter(x=>x==="rls").length,2);
  assert.equal(f.log.filter(x=>x==="business").length,1);
}));

test("the SDK verifies a local asymmetric fixture and the early profile query carries only its caller credentials", async t => env(async()=>{
  const { generateKeyPairSync, sign }=require("node:crypto");
  const pair=generateKeyPairSync("ec",{namedCurve:"P-256"});
  const jwk={...pair.publicKey.export({format:"jwk"}),kid:"fixture-test",alg:"ES256",use:"sig"};
  const base="https://directory-tests.example.invalid";
  const tokenFor=claims=>{
    const encode=x=>Buffer.from(JSON.stringify(x)).toString("base64url");
    const message=encode({alg:"ES256",kid:jwk.kid,typ:"JWT"})+"."+encode({
      iss:base+"/auth/v1",aud:"authenticated",role:"authenticated",sub:uid,exp:Math.floor(Date.now()/1000)+120,...claims,
    });
    return message+"."+sign("sha256",Buffer.from(message),{key:pair.privateKey,dsaEncoding:"ieee-p1363"}).toString("base64url");
  };
  const token=tokenFor({});
  const seen=[];
  const old={...process.env};
  process.env.NEXT_PUBLIC_SUPABASE_URL=base;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY="fixture-public";
  process.env.SUPABASE_SERVICE_ROLE_KEY="fixture-service";
  try {
    t.mock.method(globalThis,"fetch",async(input,init)=>{
      const u=new URL(input);
      seen.push({url:u,headers:new Headers(init.headers)});
      if(u.pathname==="/auth/v1/.well-known/jwks.json") return Response.json({keys:[jwk]});
      if(u.pathname==="/rest/v1/profiles") return Response.json([{id:uid,role:"operator"}]);
      throw Error("unexpected request");
    });
    const sdk=load("../src/lib/supabase/server.ts",{"server-only":{}});
    assert.equal(await sdk.verifiedPreviewSubject(token),uid);
    assert.equal(await sdk.verifiedPreviewSubject(tokenFor({iss:"https://different.invalid/auth/v1"})),null);
    assert.equal(await sdk.verifiedPreviewSubject(tokenFor({role:"other"})),null);
    assert.equal(await sdk.verifiedPreviewSubject(tokenFor({exp:1})),null);
    const r=await sdk.createProfileReader(token).from("profiles").select("id,role").eq("id",uid).maybeSingle();
    assert.equal(r.data.id,uid);
    assert.equal(seen.length,2);
    assert.ok(seen.every(s=>s.url.origin===base));
    assert.equal(seen[0].headers.has("authorization"),false);
    assert.equal(seen[1].headers.get("authorization"),"Bearer "+token);
    assert.equal(seen[1].headers.get("apikey"),"fixture-public");
    assert.equal(seen[1].url.searchParams.get("id"),"eq."+uid);
  } finally {
    for(const name of ["NEXT_PUBLIC_SUPABASE_URL","NEXT_PUBLIC_SUPABASE_ANON_KEY","SUPABASE_SERVICE_ROLE_KEY"]){
      if(old[name]===undefined)delete process.env[name];else process.env[name]=old[name];
    }
  }
}));
