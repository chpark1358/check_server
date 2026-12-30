import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import * as crypto from "node:crypto";
import path from "node:path";

const require = createRequire(import.meta.url), ts = require("typescript");
class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const response = (data, status = 200) => new Response(JSON.stringify(data), {status});
const grant = (token = "test-access", expires = 1800) => response({access_token:token, token_type:"bearer", expires_in:expires});

function harness(handler = () => grant(), overrides = {}) {
  let now = Date.parse("2026-10-15T00:00:00Z");
  class Clock extends Date { static now() {return now;} }
  const env = {ZENDESK_SUBDOMAIN:"example",ZENDESK_OAUTH_CLIENT_ID:"test-client",ZENDESK_OAUTH_CLIENT_SECRET:"test-secret",VERCEL_ENV:"preview",ALLOW_REAL_ZENDESK_SEND:"true",...overrides};
  const calls=[], logs=[];
  const imports = {
    "server-only":{}, "node:crypto":crypto,
    "@/lib/server/request-timing": {measureSync:(_name,fn)=>fn(),measureTiming:(_name,fn)=>fn()},
    // Exercise the real send policy without reading or loading local credentials.
    "@next/env":{loadEnvConfig:()=>{}},
    "node:fs":{existsSync:()=>false}, "node:path":path,
    "@/lib/server/api":{ApiError,isRecord:value=>Boolean(value && typeof value==="object" && !Array.isArray(value))},
    "@/lib/server/mail-signature":{getMailSignaturePublicUrl:()=>null},
  };
  function load(file) {
    const exports={};
    const code=ts.transpileModule(readFileSync(new URL(file,import.meta.url),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    vm.runInNewContext(code,{
      exports,process:{env,cwd:()=>"/test",argv:["node"]},Date:Clock,Headers,Response,AbortSignal,URLSearchParams,Buffer,crypto,console:{error:(...args)=>logs.push(args)},
      fetch:async(url,init)=>{calls.push({url,init});return handler(url,init,calls.length);},
      require:name=>{assert.ok(Object.hasOwn(imports,name),"Unexpected dependency "+name);return imports[name];},
    });
    return exports;
  }
  imports["@/lib/env"]=load("../src/lib/env.ts");
  imports["@/lib/cc-recipients"]=load("../src/lib/cc-recipients.ts");
  const oauth=load("../src/lib/server/zendesk-oauth.ts");
  imports["@/lib/server/zendesk-oauth"]=oauth;
  return {oauth,env,calls,logs,load,advance:ms=>now+=ms};
}

function organizationLookup(records, { company = [], truncated = false } = {}) {
  const fixture = harness(url => {
    if (url.endsWith("/oauth/tokens")) return grant();
    if (url.includes("/search.json?")) return response({
      results: records, count: records.length + (truncated ? 1 : 0),
    });
    if (url.includes("/autocomplete.json?")) return response({ organizations: company });
    const id = url.match(/organizations\/(\d+)\.json/)?.[1];
    if (id) return response({ organization: [...records, ...company].find(item => String(item.id) === id) });
    throw Error("Unexpected organization request");
  });
  const client = fixture.load("../src/lib/server/zendesk.ts");
  return { calls:fixture.calls, lookup:()=>client.matchZendeskOrganizations("Example", "LO00001001") };
}
const orgA = {id:1,name:"Example",external_id:"unrelated",organization_fields:{product_serial:"lo-00001001"}};

test("organization lookup prefers the serial field and deduplicates repeated search hits",async()=>{
  const {lookup,calls}=organizationLookup([orgA],{company:[orgA]});
  const result=await lookup();
  assert.equal(result.match.id,1);
  assert.equal(result.match.matched_serial,"LO00001001");
  assert.equal(result.organizations.length,1);
  assert.equal(calls.filter(c=>c.url.endsWith("/organizations/1.json")).length,1);
  assert.equal(result.issue,null);
});

test("duplicate or incomplete candidate sets never auto-select a recipient",async()=>{
  const other={...orgA,id:2};
  for (const [records,options,reason] of [
    [[orgA,other],{},"duplicate"],[[orgA],{company:[other]},"duplicate"],
    [[orgA],{truncated:true},"incomplete"],
    [[{...orgA,serial:"LO99999999"}],{},"conflict"],
    [[{...orgA,external_id:"LO99999999"}],{},"conflict"],
    [[{...orgA,organization_fields:{...orgA.organization_fields,serial_extra:"LO22222222"}}],{},"conflict"],
  ]) {
    const result=await organizationLookup(records,options).lookup();
    assert.equal(result.match,null);
    assert.equal(result.issue,reason);
  }
});

test("arbitrary names, notes, ticket numbers and partial serials are never a match",async()=>{
  for(const extra of [
    {name:"Client 00001001"}, {external_id:"00001001"}, {notes:"LO00001001"},
    {organization_fields:{serial:"LO000010010"}}, {name:"FLO00001001"},
    {organization_fields:{serial:"LO00001001 LO00001002"}}, {name:"LO00001001",serial:"LO99999999"},
  ])assert.equal((await organizationLookup([{id:1,...extra}]).lookup()).match,null);
  for(const extra of [{external_id:"LO00001001"},{serial:"00001001"},{name:"Client (LO_00001001)"}]){
    assert.equal((await organizationLookup([],{company:[{id:2,...extra}]}).lookup()).match.id,2);
  }
});

test("status never issues a token or leaks credentials, even with invalid config",()=>{
  const f=harness();const status=f.oauth.getZendeskOAuthStatus();
  assert.equal(status.configured,true);assert.equal(f.calls.length,0);
  assert.equal(JSON.stringify(status).includes("test-secret"),false);
  assert.equal(JSON.stringify(status).includes("test-client"),false);
  f.env.ZENDESK_SUBDOMAIN="example.zendesk.com@evil.test";
  assert.equal(f.oauth.getZendeskOAuthStatus().configured,false);
  assert.throws(()=>f.oauth.getZendeskBaseUrl(),{code:"ZENDESK_OAUTH_CONFIG_INVALID"});
});

test("legacy API token alone cannot authenticate or trigger a request",async()=>{
  const f=harness(undefined,{ZENDESK_OAUTH_CLIENT_SECRET:"",ZENDESK_API_TOKEN:"legacy",ZENDESK_EMAIL:"example@example.test"});
  await assert.rejects(f.oauth.getZendeskOAuthAccessToken(),{code:"ZENDESK_OAUTH_NOT_CONFIGURED"});
  assert.equal(f.calls.length,0);
});

test("client credentials exchange is bounded, redirect-safe, cached and read-only in preview",async()=>{
  const f=harness();
  assert.equal(await f.oauth.getZendeskOAuthAccessToken(),"test-access");
  assert.equal(await f.oauth.getZendeskOAuthAccessToken(),"test-access");
  assert.equal(f.calls.length,1);
  const {url,init}=f.calls[0],body=JSON.parse(init.body);
  assert.equal(url,"https://example.zendesk.com/oauth/tokens");
  assert.equal(init.redirect,"error");assert.equal(init.cache,"no-store");assert.ok(init.signal);
  assert.equal(body.grant_type,"client_credentials");assert.equal(body.client_id,"test-client");
  assert.equal(body.expires_in,1800);assert.equal(body.scope,"read");
  assert.equal("refresh_token" in body,false);assert.equal("redirect_uri" in body,false);
  assert.equal(f.oauth.getZendeskOAuthStatus().accessTokenExpiresAt,"2026-10-15T00:30:00.000Z");
});

test("production write scopes require both production and explicit real-send enable",async()=>{
  const f=harness(undefined,{VERCEL_ENV:"production",ALLOW_REAL_ZENDESK_SEND:"false"});
  await f.oauth.getZendeskOAuthAccessToken();
  assert.equal(JSON.parse(f.calls[0].init.body).scope,"read");
  f.env.ALLOW_REAL_ZENDESK_SEND="true";await f.oauth.getZendeskOAuthAccessToken();
  assert.equal(f.calls.length,2);
  const scopes=JSON.parse(f.calls[1].init.body).scope.split(" ");
  assert.deepEqual(scopes,["read","tickets:write","ticket_attachments:write"]);
  // Scope changes participate in the cache fingerprint, including narrowing
  // back to Preview after a write-capable token was previously issued.
  f.env.VERCEL_ENV="preview";await f.oauth.getZendeskOAuthAccessToken();
  assert.equal(f.calls.length,3);assert.equal(JSON.parse(f.calls[2].init.body).scope,"read");
});

test("concurrent requests share a single exchange; expiry renews within the safety window",async()=>{
  let release; const gate=new Promise(resolve=>release=resolve);
  const f=harness(async()=>{await gate;return grant();});
  const pending=Array.from({length:10},()=>f.oauth.getZendeskOAuthAccessToken());
  assert.equal(f.calls.length,1);release();await Promise.all(pending);
  f.advance(1739_000);await f.oauth.getZendeskOAuthAccessToken();assert.equal(f.calls.length,1);
  f.advance(1000);await f.oauth.getZendeskOAuthAccessToken();assert.equal(f.calls.length,2);
});

test("credential rotation cannot return an old in-flight token",async()=>{
  let release;const gate=new Promise(resolve=>release=resolve);
  const f=harness(async()=>{await gate;return grant();});
  const pending=f.oauth.getZendeskOAuthAccessToken();f.env.ZENDESK_OAUTH_CLIENT_SECRET="rotated-secret";release();
  await assert.rejects(pending,{code:"ZENDESK_OAUTH_TOKEN_FAILED"});
  await f.oauth.getZendeskOAuthAccessToken();assert.equal(f.calls.length,2);
});

test("a late invalidation for an old token does not remove its replacement",async()=>{
  let count=0;const f=harness(()=>grant("token-"+(++count)));
  const old=await f.oauth.getZendeskOAuthAccessToken();f.oauth.invalidateZendeskOAuthAccessToken(old);
  const current=await f.oauth.getZendeskOAuthAccessToken();f.oauth.invalidateZendeskOAuthAccessToken(old);
  assert.equal(await f.oauth.getZendeskOAuthAccessToken(),current);assert.equal(f.calls.length,2);
});

test("provider errors, missing expiry, malformed token and network errors are sanitized",async()=>{
  for (const handler of [()=>response({error:"test-secret"},401),()=>response({access_token:"test-secret",token_type:"bearer"}),()=>grant("bad\nheader"),()=>grant("test-access",Infinity),()=>{throw new Error("test-secret");}]) {
    const f=harness(handler);
    await assert.rejects(f.oauth.getZendeskOAuthAccessToken(),error=>error.code==="ZENDESK_OAUTH_TOKEN_FAILED" && !error.message.includes("test-secret"));
    assert.equal(f.logs.length,0);assert.equal(f.oauth.getZendeskOAuthStatus().accessTokenExpiresAt,null);
  }
});

test("business GET uses Bearer, retries 401 once with a new token, and rejects repeated 401",async()=>{
  let issued=0,reads=0;
  const f=harness(url=>url.endsWith("/oauth/tokens")?grant("token-"+(++issued)):++reads===1?response({},401):response({groups:[{id:1}]}));
  const zendesk=f.load("../src/lib/server/zendesk.ts");
  assert.equal((await zendesk.getZendeskGroups())[0].id,1);
  assert.equal(issued,2);assert.equal(reads,2);
  assert.equal(f.calls[1].init.headers.get("authorization"),"Bearer token-1");
  assert.equal(f.calls[3].init.headers.get("authorization"),"Bearer token-2");
  const denied=harness(url=>url.endsWith("/oauth/tokens")?grant():new Response("sensitive-provider-body",{status:401}));
  await assert.rejects(denied.load("../src/lib/server/zendesk.ts").getZendeskGroups(),{code:"ZENDESK_AUTH_FAILED"});
  assert.equal(denied.calls.length,4);assert.equal(denied.logs.length,0);
});

test("mutating upload never replays on 401 and preserves binary content type",async()=>{
  const f=harness(url=>url.endsWith("/oauth/tokens")?grant():response({},401),{VERCEL_ENV:"production"});
  const zendesk=f.load("../src/lib/server/zendesk.ts");
  await assert.rejects(zendesk.uploadZendeskFile(new File(["test"],"test.pdf",{type:"application/pdf"}),{dryRun:false}),{code:"ZENDESK_AUTH_FAILED"});
  assert.equal(f.calls.length,2);assert.equal(f.calls[1].init.method,"POST");
  assert.equal(f.calls[1].init.headers.get("content-type"),"application/pdf");
});

for (const [label,env,dryRun] of [
  ["preview with an enabled flag",{VERCEL_ENV:"preview",ALLOW_REAL_ZENDESK_SEND:"true"},false],
  ["production with a false flag",{VERCEL_ENV:"production",ALLOW_REAL_ZENDESK_SEND:"false"},false],
  ["production with a missing flag",{VERCEL_ENV:"production",ALLOW_REAL_ZENDESK_SEND:undefined},false],
  ["production with an empty flag",{VERCEL_ENV:"production",ALLOW_REAL_ZENDESK_SEND:""},false],
  ["production with an uppercase flag",{VERCEL_ENV:"production",ALLOW_REAL_ZENDESK_SEND:"TRUE"},false],
  ["production with a whitespace-padded flag",{VERCEL_ENV:"production",ALLOW_REAL_ZENDESK_SEND:"true "},false],
  ["production with an enabled flag but explicit dry-run",{VERCEL_ENV:"production",ALLOW_REAL_ZENDESK_SEND:"true"},true],
]) {
  test(`${label} blocks uploads, ticket creation and auto-solve before OAuth or fetch`,async()=>{
    const f=harness(()=>{assert.fail("Blocked operations must not fetch");},env);
    let oauthCalls=0;
    const originalGetToken=f.oauth.getZendeskOAuthAccessToken;
    f.oauth.getZendeskOAuthAccessToken=(...args)=>{oauthCalls++;return originalGetToken(...args);};
    const zendesk=f.load("../src/lib/server/zendesk.ts");
    const file=new File(["test"],"test.pdf",{type:"application/pdf"});
    const upload=await zendesk.uploadZendeskFile(file,{dryRun});
    assert.equal(upload.dryRun,true);assert.match(upload.token,/^dry-run-/);
    assert.equal(upload.fileName,file.name);assert.equal(upload.size,file.size);
    const ticket=await zendesk.createZendeskTicket({
      idempotencyKey:"blocked-send-test",subject:"Local blocked-send test",body:"Test body",
      requesterName:"Test recipient",requesterEmail:"recipient@example.test",organizationId:"123",
      ccEmails:["cc@example.test"],
      groupId:"456",assigneeEmail:"agent@example.test",assigneeId:null,engineerName:"Test engineer",
      recipient:"support@example.test",autoSolve:true,dryRun,customFields:[],uploadTokens:[upload.token],
    });
    assert.equal(ticket.dryRun,true);assert.equal(ticket.ticketId,null);assert.equal(ticket.ticketUrl,null);
    assert.equal(ticket.autoSolveStatus,"not_requested");assert.equal(ticket.autoSolveError,null);
    assert.equal(ticket.payload.subject,"Local blocked-send test");
    assert.equal(ticket.payload.comment.uploads[0],upload.token);
    assert.equal(ticket.payload.custom_fields.find(field=>field.id===58864476958489).value,true);
    assert.deepEqual(JSON.parse(JSON.stringify(ticket.payload.email_ccs)),[{user_email:"cc@example.test",action:"put"}]);
    assert.equal(oauthCalls,0);assert.equal(f.calls.length,0);assert.equal(f.logs.length,0);
  });
}

test("automatic connection check requires admin and verifies read capabilities without writes",async()=>{
  let allow=true,checks=0;
  const f=harness(url=> {
    if (url.endsWith("/oauth/tokens")) return grant();
    if (url.endsWith("/users/me.json")) return response({user:{id:123,email:"agent@example.test",role:"admin"}});
    if (url.includes("/search.json?query=type%3A")) return response({},403);
    return response({groups:[],organizations:[],users:[],ticket_fields:[]});
  });
  const zendesk=f.load("../src/lib/server/zendesk.ts");
  const source=readFileSync(new URL("../src/app/api/zendesk/connection/route.ts",import.meta.url),"utf8");
  const exports={};
  vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{
    exports,Date,require:name=>({
      "@/lib/server/api":{withApiHandler:(_,fn)=>fn("id"),requireRole:async(_,__,role)=>{assert.equal(role,"admin");if(!allow)throw new Error("denied");return {user:{id:"admin"}};},apiOk:(_,body)=>({body,headers:new Headers()})},
      "@/lib/server/rate-limit":{enforceRateLimit:async()=>checks++},
      "@/lib/server/zendesk-oauth":f.oauth,"@/lib/server/zendesk":zendesk,
    })[name],
  });
  allow=false;await assert.rejects(exports.GET({}),/denied/);await assert.rejects(exports.POST({}),/denied/);assert.equal(f.calls.length,0);
  allow=true;const result=await exports.GET({});assert.equal(result.body.account.id,"123");assert.equal(checks,1);
  assert.equal(result.body.readAccess,"partial");assert.equal(result.body.capabilities.length,6);
  assert.equal(result.body.capabilities.filter(c=>c.status==="forbidden").length,2);
  assert.ok(result.body.verifiedAt);assert.equal(f.calls.filter(c=>c.init.method==="POST").length,1);
  assert.equal(f.calls.filter(c=>c.init.method==="POST")[0].url,"https://example.zendesk.com/oauth/tokens");
  assert.equal(result.headers.get("cache-control"),"no-store");
  assert.equal(JSON.stringify(result.body).includes("test-access"),false);
  assert.equal(JSON.stringify(result.body).includes("test-secret"),false);
  f.env.ZENDESK_OAUTH_CLIENT_SECRET="";const callsBefore=f.calls.length;
  assert.equal((await exports.GET({})).body.connection.configured,false);assert.equal(f.calls.length,callsBefore);
});

test("a forbidden ticket ranking request does not discard readable recipients",async()=>{
  const f=harness(url=> {
    if (url.endsWith("/oauth/tokens")) return grant();
    if (url.includes("/users/search")) return response({users:[{id:42,name:"담당자",email:"person@example.test"}]});
    return response({description:"private provider info"},403);
  });
  const users=await f.load("../src/lib/server/zendesk.ts").getZendeskUsersByOrganization("123");
  assert.equal(users.length,1);assert.equal(users[0].id,42);
  assert.equal(users[0].match_reason,"추천 이력 조회 불가 · 수신자 선택 가능");
  assert.equal(f.logs.length,0);
});

test("recipient permission failure is never converted to an empty successful list",async()=>{
  const f=harness(url=>url.endsWith("/oauth/tokens")?grant():response({},403));
  await assert.rejects(f.load("../src/lib/server/zendesk.ts").getZendeskUsersByOrganization("123"),{code:"ZENDESK_PERMISSION_DENIED"});
});

test("diagnostics reject malformed successful responses and do not leak provider errors",async()=>{
  const f=harness(url=>url.endsWith("/oauth/tokens")?grant():response({unexpected:"private"}));
  const checks=await f.load("../src/lib/server/zendesk.ts").checkZendeskReadCapabilities();
  assert.equal(checks.length,6);assert.ok(checks.every(item=>item.status==="unavailable"));
  assert.equal(JSON.stringify(checks).includes("private"),false);
});

test("requested and provider-granted scopes stay distinguishable and invalid_scope is actionable",async()=>{
  const f=harness(()=>response({access_token:"secret-token",token_type:"bearer",expires_in:1800,scope:"users:read"}));
  await f.oauth.getZendeskOAuthAccessToken();const status=f.oauth.getZendeskOAuthStatus();
  assert.equal(status.grantedScopes.join(" "),"users:read");assert.equal(status.scopes.join(" "),"read");
  assert.equal(JSON.stringify(status).includes("secret-token"),false);
  const denied=harness(()=>response({error:"invalid_scope",description:"test-secret"},400));
  await assert.rejects(denied.oauth.getZendeskOAuthAccessToken(),error=>error.code==="ZENDESK_OAUTH_SCOPE_NOT_ALLOWED"&&!error.message.includes("test-secret"));
});

// The real-mode branches below run inside the same closed VM as the other tests.
// No native fetch, environment loader, SDK or network-capable dependency is exposed.
// Every request must consume an exact method + URL fixture. Check unexpected calls
// afterwards as well, because application error handling can catch a thrown assertion.
function strictSendScenario(steps) {
  let consumed = 0;
  const unexpected = [];
  const f = harness((url, init) => {
    const step = steps[consumed++];
    try {
      assert.ok(step, `Unexpected request ${init.method ?? "GET"} ${url}`);
      assert.equal(init.method ?? "GET", step.method);
      assert.equal(url, "https://example.zendesk.com" + step.path);
      step.check?.(init);
      return step.respond();
    } catch (error) {
      unexpected.push(error.message);
      throw error;
    }
  }, { VERCEL_ENV: "production", ALLOW_REAL_ZENDESK_SEND: "true" });
  return {
    ...f,
    zendesk: f.load("../src/lib/server/zendesk.ts"),
    assertComplete() {
      assert.deepEqual(unexpected, []);
      assert.equal(consumed, steps.length, "Every expected mock request must be consumed");
    },
  };
}

function tokenStep(respond = () => grant()) {
  return {
    method: "POST", path: "/oauth/tokens", respond,
    check: init => assert.equal(
      JSON.parse(init.body).scope, "read tickets:write ticket_attachments:write",
    ),
  };
}

function enabledCcSettingsStep() {
  return {
    method: "GET", path: "/api/v2/account/settings.json",
    respond: () => response({ settings: {
      active_features: { allow_ccs: true },
      tickets: { follower_and_email_cc_collaborations: true, collaboration: false },
    } }),
  };
}

function ticketPreparationSteps() {
  return [
    {
      method: "GET", path: "/api/v2/users/search.json?query=agent%40example.test",
      respond: () => response({ users: [{ id: 101, email: "agent@example.test" }] }),
    },
    {
      method: "GET", path: "/api/v2/ticket_fields/32000684227225.json",
      respond: () => response({ ticket_field: {
        type: "multiselect", custom_field_options: [{ name: "오피스키퍼_구축형", value: "오피스키퍼_구축형." }],
      } }),
    },
    {
      method: "GET", path: "/api/v2/ticket_fields/31991461954201.json",
      respond: () => response({ ticket_field: {
        type: "multiselect", custom_field_options: [{ name: "정기점검", value: "정기점검" }],
      } }),
    },
  ];
}

function realDraft(overrides = {}) {
  return {
    idempotencyKey: "local-mock-only", subject: "[MOCK] Single send", body: "Synthetic report only",
    requesterName: "Synthetic recipient", requesterEmail: "recipient@example.test",
    organizationId: null, groupId: "456", assigneeEmail: "agent@example.test", assigneeId: null,
    engineerName: null, recipient: "support@example.test", autoSolve: false, dryRun: false,
    customFields: [], uploadTokens: [], ...overrides,
  };
}

const ccSettings = {
  defaultGroupId: "456", defaultGroupName: "Test group", fixedAssigneeEmail: "agent@example.test",
  autoSolveDefault: true, fields: {}, defaultValues: {}, supportAddress: "support@example.test",
};

test("draft validates CC before any provider request and requires a valid requester when CC remains", () => {
  const f = harness(() => assert.fail("Draft validation must not fetch"));
  const zendesk = f.load("../src/lib/server/zendesk.ts");
  const input = { idempotencyKey: "cc-draft", subject: "Synthetic", body: "Synthetic", requesterEmail: "owner@example.test" };
  const draft = zendesk.buildTicketDraft({ ...input, ccEmails: "CC@EXAMPLE.TEST;owner@example.test;cc@example.test" }, ccSettings);
  assert.deepEqual(JSON.parse(JSON.stringify(draft.ccEmails)), ["cc@example.test"]);
  for (const requesterEmail of [null, "", "not-an-email", "Name <owner@example.test>"]) {
    assert.throws(() => zendesk.buildTicketDraft({ ...input, requesterEmail, ccEmails: "cc@example.test" }, ccSettings), { status: 400, code: "REQUESTER_EMAIL_REQUIRED_FOR_CC" });
  }
  assert.throws(() => zendesk.buildTicketDraft({ ...input, ccEmails: null }, ccSettings), { status: 400, code: "INVALID_CC_EMAILS" });
  assert.throws(() => zendesk.buildTicketDraft({ ...input, ccEmails: "invalid-address" }, ccSettings), { status: 400, code: "INVALID_CC_EMAILS" });
  assert.equal(f.calls.length, 0);
});

test("an older client must explicitly confirm CC before effective real sending", () => {
  const f = harness(() => assert.fail("Draft validation must not fetch"), { VERCEL_ENV: "production", ALLOW_REAL_ZENDESK_SEND: "true" });
  const zendesk = f.load("../src/lib/server/zendesk.ts");
  const input = { idempotencyKey: "old-client", subject: "Synthetic", body: "Synthetic", requesterEmail: "owner@example.test", dryRun: false };
  assert.throws(() => zendesk.buildTicketDraft(input, ccSettings), { status: 400, code: "CC_CONFIRMATION_REQUIRED" });
  const explicitNone = zendesk.buildTicketDraft({ ...input, ccEmails: [] }, ccSettings);
  assert.deepEqual(JSON.parse(JSON.stringify(explicitNone.ccEmails)), []);
  assert.equal(explicitNone.dryRun, false);
  assert.equal(f.calls.length, 0);
});

test("older clients remain compatible when preview, the false gate or dry-run prevents real sending", () => {
  const input = { idempotencyKey: "old-client-safe", subject: "Synthetic", body: "Synthetic", requesterEmail: "owner@example.test", dryRun: false };
  for (const [env, dryRun] of [
    [{ VERCEL_ENV: "preview", ALLOW_REAL_ZENDESK_SEND: "true" }, false],
    [{ VERCEL_ENV: "production", ALLOW_REAL_ZENDESK_SEND: "false" }, false],
    [{ VERCEL_ENV: "production", ALLOW_REAL_ZENDESK_SEND: "true" }, true],
    [{ VERCEL_ENV: "production", ALLOW_REAL_ZENDESK_SEND: "true" }, undefined],
  ]) {
    const f = harness(() => assert.fail("Draft validation must not fetch"), env);
    const draft = f.load("../src/lib/server/zendesk.ts").buildTicketDraft({ ...input, dryRun }, ccSettings);
    assert.deepEqual(JSON.parse(JSON.stringify(draft.ccEmails)), []);
    assert.equal(f.calls.length, 0);
  }
});

test("CC preview returns normalized requested addresses and shared payload without external writes", async () => {
  const f = harness(() => assert.fail("Preview must not fetch"));
  const zendesk = f.load("../src/lib/server/zendesk.ts"), audits = [];
  const input = { idempotencyKey: "cc-preview", subject: "Synthetic", body: "Synthetic", requesterEmail: "owner@example.test", ccEmails: ["CC@EXAMPLE.TEST", "owner@example.test"] };
  const exports = {};
  const source = readFileSync(new URL("../src/app/api/zendesk/tickets/preview/route.ts", import.meta.url), "utf8");
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports,
    require: name => ({
      "@/lib/server/api": {
        withApiHandler: (_, fn) => fn("preview-request"), requireRole: async (_, __, role) => {
          assert.equal(role, "operator"); return { supabase: {}, user: { id: "test-operator" } };
        }, readJsonObject: async () => input, apiOk: (_, value) => value,
      },
      "@/lib/server/audit": { writeAuditLog: async (...args) => audits.push(args) },
      "@/lib/server/settings": { getZendeskSettings: async () => ccSettings },
      "@/lib/server/zendesk": zendesk,
    })[name],
  });
  const result = await exports.POST({});
  assert.equal(result.preview.dryRunOnly, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.preview.ccEmails)), ["cc@example.test"]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.preview.ticket.email_ccs)), [{ user_email: "cc@example.test", action: "put" }]);
  assert.equal(audits[0].at(-1).ccCount, 1);
  assert.equal(f.calls.length, 0);
});

test("real CC send stops before ticket creation if CC is disabled, unreadable or ambiguous", async () => {
  for (const [data, status, expectedCode, expectedStatus] of [
    [{ settings: { active_features: { allow_ccs: false }, tickets: { follower_and_email_cc_collaborations: true } } }, 200, "ZENDESK_CC_NOT_ENABLED", 409],
    [{ settings: { active_features: { allow_ccs: true }, tickets: { follower_and_email_cc_collaborations: false } } }, 200, "ZENDESK_CC_NOT_ENABLED", 409],
    [{ settings: { active_features: { allow_ccs: "true" }, tickets: { follower_and_email_cc_collaborations: true } } }, 200, "ZENDESK_CC_SETTINGS_UNAVAILABLE", 503],
    [{ settings: { active_features: { allow_ccs: true }, tickets: {} } }, 200, "ZENDESK_CC_SETTINGS_UNAVAILABLE", 503],
    [{ settings: [] }, 200, "ZENDESK_CC_SETTINGS_UNAVAILABLE", 503],
    [{ error: "private provider message" }, 403, "ZENDESK_CC_SETTINGS_UNAVAILABLE", 503],
    [{ error: "private provider message" }, 500, "ZENDESK_CC_SETTINGS_UNAVAILABLE", 503],
  ]) {
    const f = strictSendScenario([
      tokenStep(), { method: "GET", path: "/api/v2/account/settings.json", respond: () => response(data, status) },
    ]);
    await assert.rejects(f.zendesk.createZendeskTicket(realDraft({ ccEmails: ["cc@example.test"] })), error => {
      assert.equal(error.code, expectedCode); assert.equal(error.status, expectedStatus);
      assert.equal(error.message.includes("private provider message"), false);
      return true;
    });
    assert.equal(f.calls.some(call => call.url.endsWith("/api/v2/tickets.json")), false);
    f.assertComplete();
  }
});

for (const autoSolve of [false, true]) {
  test(`inspection automation stays checked in dry-run with autoSolve=${autoSolve}`, async () => {
    const f = harness(() => assert.fail("Dry-run must not contact Zendesk"), { VERCEL_ENV: "production" });
    const zendesk = f.load("../src/lib/server/zendesk.ts");
    const result = await zendesk.createZendeskTicket(realDraft({
      autoSolve, dryRun: true,
      customFields: [{ id: 58864476958489, value: false }, { id: "58864476958489", value: "false" }],
    }));
    const payload = JSON.parse(JSON.stringify(result.payload));
    assert.deepEqual(payload.custom_fields.filter(field => String(field.id) === "58864476958489"), [{ id: 58864476958489, value: true }]);
    assert.equal(payload.custom_fields.find(field => field.id === 32000684227225).value, "오피스키퍼_구축형");
    assert.equal(payload.custom_fields.find(field => field.id === 31991461954201).value, "정기점검");
    assert.equal(result.autoSolveStatus, "not_requested");
    assert.equal(f.calls.length, 0);
  });
}

test("mock real-mode PDF upload feeds the exact attachment token into a single ticket 201", async () => {
  const bytes = Buffer.from("%PDF-1.4 synthetic fixture, not a real customer document");
  const f = strictSendScenario([
    tokenStep(),
    {
      method: "POST", path: "/api/v2/uploads.json?filename=synthetic.pdf",
      check(init) {
        assert.equal(init.headers.get("content-type"), "application/pdf");
        assert.equal(init.headers.get("authorization"), "Bearer test-access");
        assert.deepEqual(init.body, bytes);
      },
      respond: () => response({ upload: { token: "mock-attachment-token" } }, 201),
    },
    ...ticketPreparationSteps(),
    {
      method: "POST", path: "/api/v2/tickets.json",
      check(init) {
        const ticket = JSON.parse(init.body).ticket;
        assert.deepEqual(ticket.comment.uploads, ["mock-attachment-token"]);
        assert.equal(ticket.comment.public, true);
        assert.equal(ticket.comment.author_id, "101");
        assert.equal(ticket.comment.body, "Synthetic report only");
        assert.equal(ticket.requester.email, "recipient@example.test");
        assert.equal(ticket.recipient, "support@example.test");
        assert.equal(ticket.assignee_id, "101");
        assert.deepEqual(ticket.custom_fields.find(field => field.id === 32000684227225).value, ["오피스키퍼_구축형."]);
        assert.deepEqual(ticket.custom_fields.find(field => field.id === 31991461954201).value, ["정기점검"]);
        assert.deepEqual(ticket.custom_fields.filter(field => String(field.id) === "58864476958489"), [{ id: 58864476958489, value: true }]);
        assert.equal("email_ccs" in ticket, false);
      },
      respond: () => response({ ticket: { id: 9001 } }, 201),
    },
  ]);
  const upload = await f.zendesk.uploadZendeskFile(
    new File([bytes], "synthetic.pdf", { type: "application/pdf" }), { dryRun: false },
  );
  assert.equal(upload.dryRun, false);
  const ticket = await f.zendesk.createZendeskTicket(realDraft({
    uploadTokens: [upload.token], customFields: [{ id: "58864476958489", value: false }],
  }));
  assert.equal(ticket.dryRun, false);
  assert.equal(ticket.ticketId, "9001");
  assert.equal(ticket.ticketUrl, "https://example.zendesk.com/agent/tickets/9001");
  assert.equal(ticket.autoSolveStatus, "not_requested");
  assert.equal(ticket.payload, null);
  f.assertComplete(); // No solve request, extra token exchange or second ticket is allowed.
});

test("mock real-mode ticket POST 401 is not replayed or followed by auto-solve", async () => {
  const f = strictSendScenario([
    tokenStep(), ...ticketPreparationSteps(),
    { method: "POST", path: "/api/v2/tickets.json", respond: () => response({}, 401) },
  ]);
  await assert.rejects(
    f.zendesk.createZendeskTicket(realDraft({ autoSolve: true })), { code: "ZENDESK_AUTH_FAILED" },
  );
  assert.equal(f.oauth.getZendeskOAuthStatus().accessTokenExpiresAt, null);
  f.assertComplete();
});

test("mock auto-solve failure preserves the created ticket as a partial result without a second create", async () => {
  const f = strictSendScenario([
    tokenStep(), ...ticketPreparationSteps(),
    { method: "POST", path: "/api/v2/tickets.json", respond: () => response({ ticket: { id: 9002 } }, 201) },
    { method: "PUT", path: "/api/v2/tickets/9002.json", respond: () => response({}, 403) },
  ]);
  const result = await f.zendesk.createZendeskTicket(realDraft({ autoSolve: true }));
  assert.equal(result.dryRun, false);
  assert.equal(result.ticketId, "9002");
  assert.equal(result.ticketUrl, "https://example.zendesk.com/agent/tickets/9002");
  assert.equal(result.autoSolveStatus, "failed");
  assert.ok(result.autoSolveError);
  assert.equal(JSON.stringify(result).includes("test-access"), false);
  f.assertComplete();
});

test("mock successful auto-solve updates only the just-created ticket and resolved fields", async () => {
  let createdFields;
  const f = strictSendScenario([
    tokenStep(), enabledCcSettingsStep(), ...ticketPreparationSteps(),
    {
      method: "POST", path: "/api/v2/tickets.json",
      check: init => {
        const ticket = JSON.parse(init.body).ticket;
        createdFields = ticket.custom_fields;
        assert.deepEqual(ticket.email_ccs, [{ user_email: "cc@example.test", action: "put" }]);
        assert.deepEqual(createdFields.filter(field => String(field.id) === "58864476958489"), [{ id: 58864476958489, value: true }]);
      },
      respond: () => response({ ticket: { id: 9003 } }, 201),
    },
    {
      method: "PUT", path: "/api/v2/tickets/9003.json",
      check(init) {
        const update = JSON.parse(init.body).ticket;
        assert.deepEqual(Object.keys(update).sort(), ["custom_fields", "status"]);
        assert.equal(update.status, "solved");
        assert.deepEqual(update.custom_fields, createdFields);
      },
      respond: () => response({ ticket: { id: 9003, status: "solved" } }),
    },
  ]);
  const result = await f.zendesk.createZendeskTicket(realDraft({ autoSolve: true, ccEmails: ["cc@example.test"] }));
  assert.equal(result.ticketId, "9003");
  assert.equal(result.autoSolveStatus, "solved");
  assert.equal(result.autoSolveError, null);
  f.assertComplete();
});

test("mock auto-solve HTTP success needs the same ticket and an explicit solved state", async () => {
  for (const [payload, expected] of [
    [{}, "unknown"],
    [{ ticket: { id: 9003 } }, "unknown"],
    [{ ticket: { status: "solved" } }, "unknown"],
    [{ ticket: { id: 9999, status: "solved" } }, "unknown"],
    [{ ticket: { id: 9003, status: "closed" } }, "unknown"],
    [{ ticket: { id: 9003, status: "unexpected" } }, "unknown"],
    [{ ticket: { id: 9003, status: "new" } }, "failed"],
    [{ ticket: { id: 9003, status: "open" } }, "failed"],
    [{ ticket: { id: 9003, status: "pending" } }, "failed"],
    [{ ticket: { id: 9003, status: "hold" } }, "failed"],
    [{ ticket: { id: "9003", status: "solved" } }, "solved"],
  ]) {
    const f = strictSendScenario([
      tokenStep(), ...ticketPreparationSteps(),
      { method: "POST", path: "/api/v2/tickets.json", respond: () => response({ ticket: { id: 9003 } }, 201) },
      { method: "PUT", path: "/api/v2/tickets/9003.json", respond: () => response(payload) },
    ]);
    const result = await f.zendesk.createZendeskTicket(realDraft({ autoSolve: true }));
    assert.equal(result.ticketId, "9003");
    assert.equal(result.autoSolveStatus, expected, JSON.stringify(payload));
    assert.equal(Boolean(result.autoSolveError), expected !== "solved");
    assert.equal(f.calls.filter(call => call.init.method === "POST" && call.url.endsWith("/tickets.json")).length, 1);
    f.assertComplete(); // No follow-up GET, solve retry or second ticket creation.
  }
});

test("mock ambiguous solve responses stay unknown while explicit rejection is failed", async () => {
  for (const [respond, expected] of [
    [() => Promise.reject(new Error("Timeout after PUT containing private detail")), "unknown"],
    [() => Promise.reject(new Error("Connection reset after PUT containing private detail")), "unknown"],
    [() => new Response("invalid JSON containing private detail", { status: 200 }), "unknown"],
    [() => response({ error: "upstream private detail" }, 500), "unknown"],
    [() => response({ error: "upstream private detail" }, 502), "unknown"],
    [() => response({ error: "upstream private detail" }, 422), "unknown"],
    [() => response({}, 401), "failed"],
    [() => response({}, 403), "failed"],
    [() => response({}, 429), "failed"],
  ]) {
    const f = strictSendScenario([
      tokenStep(), ...ticketPreparationSteps(),
      { method: "POST", path: "/api/v2/tickets.json", respond: () => response({ ticket: { id: 9003 } }, 201) },
      { method: "PUT", path: "/api/v2/tickets/9003.json", respond },
    ]);
    const result = await f.zendesk.createZendeskTicket(realDraft({ autoSolve: true }));
    assert.equal(result.ticketId, "9003");
    assert.equal(result.autoSolveStatus, expected);
    assert.ok(result.autoSolveError);
    assert.equal(result.autoSolveError.includes("private detail"), false);
    assert.equal(result.autoSolveError.includes("test-access"), false);
    assert.equal(f.calls.filter(call => call.init.method === "POST" && call.url.endsWith("/tickets.json")).length, 1);
    f.assertComplete();
  }
});

test("mock write-scope rejection stops real-mode upload before a business request", async () => {
  const f = strictSendScenario([
    tokenStep(() => response({ error: "invalid_scope", description: "private provider diagnostic" }, 400)),
  ]);
  await assert.rejects(
    f.zendesk.uploadZendeskFile(new File(["synthetic"], "synthetic.pdf"), { dryRun: false }),
    error => error.code === "ZENDESK_OAUTH_SCOPE_NOT_ALLOWED" && !error.message.includes("private provider"),
  );
  f.assertComplete();
});

test("mock missing upload token and provider attachment denial never become successful attachments", async () => {
  for (const [respond, code] of [
    [() => response({ upload: { id: 1 } }, 201), "ZENDESK_UPLOAD_FAILED"],
    [() => response({}, 403), "ZENDESK_PERMISSION_DENIED"],
  ]) {
    const f = strictSendScenario([
      tokenStep(),
      { method: "POST", path: "/api/v2/uploads.json?filename=synthetic.pdf", respond },
    ]);
    await assert.rejects(
      f.zendesk.uploadZendeskFile(new File(["synthetic"], "synthetic.pdf"), { dryRun: false }), { code },
    );
    f.assertComplete();
  }
});

test("mock rejected attachment token fails ticket creation without retry or auto-solve", async () => {
  const f = strictSendScenario([
    tokenStep(), ...ticketPreparationSteps(),
    {
      method: "POST", path: "/api/v2/tickets.json",
      check: init => assert.deepEqual(JSON.parse(init.body).ticket.comment.uploads, ["expired-mock-token"]),
      respond: () => response({ error: "RecordInvalid", description: "Upload token is invalid" }, 422),
    },
  ]);
  await assert.rejects(
    f.zendesk.createZendeskTicket(realDraft({ uploadTokens: ["expired-mock-token"], autoSolve: true })),
    { code: "ZENDESK_REQUEST_FAILED" },
  );
  f.assertComplete();
});

test("all four serial searches may overlap; every distinct candidate is checked in order with at most three details in flight", async()=>{
  let searchActive=0,detailActive=0,peakSearch=0,peakDetails=0;const details=[];
  const orgs=Array.from({length:7},(_,n)=>({id:n+1,name:"Sample",serial:n===0?"LO00001001":"LO00002000"}));
  const f=harness(async url=>{
    if(url.endsWith("/oauth/tokens"))return grant();
    if(url.includes("/search.json?")){
      peakSearch=Math.max(++searchActive,peakSearch);
      await new Promise(resolve=>setTimeout(resolve,8));searchActive--;
      return response({results:orgs,count:orgs.length});
    }
    if(url.includes("/autocomplete.json?"))return response({organizations:[orgs[0]]});
    const id=Number(url.match(/organizations\/(\d+)\.json/)?.[1]);
    details.push(id);peakDetails=Math.max(++detailActive,peakDetails);
    await new Promise(resolve=>setTimeout(resolve,10-id));detailActive--;
    return response({organization:orgs[id-1]});
  });
  const result=await f.load("../src/lib/server/zendesk.ts").matchZendeskOrganizations("Example","LO00001001");
  assert.equal(peakSearch,4);assert.equal(peakDetails,3);assert.deepEqual(details,[1,2,3,4,5,6,7]);
  assert.deepEqual(Array.from(result.organizations,o=>o.id),details);assert.equal(result.match.id,1);
  assert.equal(f.calls.filter(c=>c.url.endsWith("/oauth/tokens")).length,1);
});
test("a truncated or malformed parallel branch cannot select even a valid serial",async()=>{
  for(const invalid of [{organizations:[],next_page:"more"},{organizations:[null]},{organizations:[],count:3},{}]){
    const f=harness(url=>url.endsWith("/oauth/tokens")?grant():url.includes("autocomplete")?response(invalid)
      :url.includes("/search.json?")?response({results:[orgA]}):response({organization:orgA}));
    const res=await f.load("../src/lib/server/zendesk.ts").matchZendeskOrganizations("Example","LO00001001");
    assert.equal(res.match,null);assert.equal(res.issue,"incomplete");
  }
});
test("parallel serial search errors cannot produce partial success",async()=>{
  const f=harness(url=>url.endsWith("/oauth/tokens")?grant():url.includes("autocomplete")?response({organizations:[]})
    :url.includes("external_id")?response({},429):response({results:[orgA]}));
  await assert.rejects(f.load("../src/lib/server/zendesk.ts").matchZendeskOrganizations("Example","LO00001001"),{status:429});
  assert.equal(f.calls.filter(c=>c.url.endsWith("organizations/1.json")).length,0);
});

function matchRoute({issue=null,deny=false,failedLookup=false,blockUsers=false,empty=false}={}){
  const events=[];
  const fake={
    "@/lib/server/api":{ApiError,assertNonEmptyString:v=>v,apiOk:(_id,payload)=>payload,withApiHandler:(_req,f)=>f("sample"),
      requireRole:async(_req,_id,role)=>{assert.equal(role,"operator");events.push("role");if(deny)throw Error("forbidden");return {user:{id:"operator"}};}},
    "@/lib/server/request-timing":{measureTiming:async(_n,fn)=>fn()},
    "@/lib/server/rate-limit":{enforceRateLimit:async(scope,count,ms)=>{events.push(scope);assert.equal(count,30);assert.equal(ms,60000);if(blockUsers&&scope.startsWith("zendesk-users:"))throw new ApiError(429,"RATE_LIMITED","limited");}},
    "@/lib/server/zendesk":{
      matchZendeskOrganizations:async()=>{events.push("org");return {match:issue?null:orgA,organizations:[orgA],issue,mode:"serial",serial:"LO00001001"};},
      getZendeskUsersByOrganization:async id=>{events.push("users:"+id);if(failedLookup)throw new ApiError(403,"FORBIDDEN","denied");return empty?[]:[{id:"2"}];}
    }
  };
  const mod={};
  const code=ts.transpileModule(readFileSync(new URL("../src/app/api/zendesk/organizations/route.ts",import.meta.url),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  vm.runInNewContext(code,{exports:mod,require:id=>fake[id]});
  return {events,get:(both=true)=>mod.GET({nextUrl:new URL("https://site.invalid/api/zendesk/organizations?query=sample&serial=LO00001001&autoMatch=true&organizationId=98765"+(both?"&includeUsers=true":""))})};
}

test("opt-in recipient lookup reuses the server match only; user and org quotas each apply once",async()=>{
  for(const empty of [true,false]){
    const run=matchRoute({empty});const body=await run.get();
    assert.equal(body.users.length,empty?0:1);assert.equal(body.matchedOrganization.id,1);
    assert.deepEqual(run.events,["role","zendesk-organizations:operator","org","zendesk-users:operator","users:1"]);
  }
  const legacy=matchRoute();assert.equal("users" in await legacy.get(false),false);
  assert.deepEqual(legacy.events,["role","zendesk-organizations:operator","org"]);
});
test("missing, duplicate, conflicting or incomplete matches never query a recipient",async()=>{
  for(const issue of ["missing","conflict","incomplete","duplicate"]){
    const run=matchRoute({issue});const body=await run.get();
    assert.equal(body.matchIssue,issue);assert.equal(body.matchedOrganization,null);assert.equal("users" in body,false);
    assert.deepEqual(run.events,["role","zendesk-organizations:operator","org"]);
  }
});
test("role, rate limit and directory errors interrupt automatic selection",async()=>{
  const denied=matchRoute({deny:true});await assert.rejects(denied.get(),/forbidden/);assert.deepEqual(denied.events,["role"]);
  const limited=matchRoute({blockUsers:true});await assert.rejects(limited.get(),{code:"RATE_LIMITED"});
  assert.ok(!limited.events.some(x=>x.startsWith("users:")));
  await assert.rejects(matchRoute({failedLookup:true}).get(),{code:"FORBIDDEN"});
});
