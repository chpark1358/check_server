import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";

const ts = createRequire(import.meta.url)("typescript");
function load(file, imports = {}) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports,performance,AbortSignal,process:{env:{VERCEL_ENV:"preview",SOLUTION_API_BASE_URL:"configured"}},require(name) { assert.ok(Object.hasOwn(imports, name), `Unexpected import ${name}`); return imports[name]; } });
  return exports;
}
const monitor=load("../src/lib/admin-monitor.ts");
const sample=load("../src/lib/preview/monitor.ts",{"@/lib/admin-monitor":monitor});
const now=Date.parse("2026-12-30T03:00:00.000Z");
const stamp=(offset=0)=>new Date(now-offset).toISOString();
const id=(n)=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const facts={crm:"session",google:"connected",pdf:true,databaseMs:100,sendAllowed:false};
const evidence=rows=>({rows,complete:true,total:rows.length});
function report(a=[],d=[],s=[],days="1"){
 const make=rows=>evidence(rows.map((row,i)=>({id:id(i+1),created_at:stamp(12000),...row})));
 return monitor.aggregateMonitor({audit:make(a),documents:make(d),sends:make(s)},days,now,"preview",facts);
}
test("empty windows show no rates or unmeasured time and no invented failures",()=>{
 const r=report();assert.equal(r.docs.failureRate,null);assert.equal(r.timings.check.average,null);
 assert.equal(r.issues,0);assert.equal(r.trend.length,8);assert.equal(r.partial,false);
});
test("PDF denominator only includes generated successes and failures; retries don't double count",()=>{
 const d=["success","success","failed","unavailable","not_requested"].map(pdf_status=>({pdf_status}));
 const r=report([{action:"document.check_report.pdf_retry.success"},{action:"document.check_report.pdf_retry.failed",phase:"conversion"}],d);
 assert.equal(r.docs.failureRate,33.3);assert.equal(r.docs.attempts,3);assert.equal(r.docs.unavailable,1);assert.equal(r.docs.skipped,1);
 assert.equal(r.checks.retryFailed,1);assert.equal(r.checks.retries,2);assert.equal(r.issues,3);
 assert.equal(report([],d.slice(3)).docs.failureRate,null);
});
test("diagnostics match a PDF failure by document ID and discard free-form text, emails and arbitrary identifiers",()=>{
 const r=report([{action:"document.check_report.generate",target_id:id(1),converted:"failed",code:"PDF_CONVERTER_TIMEOUT"},
  {action:"solution.checkup_failed",code:"private@example.invalid",id:"secret-test",target_id:"LO99997777"},
  {action:"zendesk.ticket.send_result_unknown",id:id(5)}],[{pdf_status:"failed",pdf_error_summary:"private-example"}]);
 assert.ok(r.groups.some(x=>x.latest.cause==="pdfTimeout"&&x.latest.id===id(1)));
 assert.equal(r.groups[0].latest.cause,"unknownSend");
 assert.doesNotMatch(JSON.stringify(r),/private|LO99997777|secret-test/);
});
test("test sends, pending, solve warnings and real successes stay independent",()=>{
 const r=report([],[],[{status:"dry_run",auto_solve_status:"failed"},{status:"pending",created_at:stamp(599999)},
  {status:"pending",created_at:stamp(600000)},{status:"failed"},{status:"success",auto_solve_status:"failed"},
  {status:"success",auto_solve_status:"unknown"},{status:"success",auto_solve_status:null}]);
 assert.equal(r.sends.created,3);assert.equal(r.sends.test,1);assert.equal(r.sends.pending,2);
 assert.equal(r.sends.delayed,1);assert.equal(r.sends.solveUnknown,1);assert.equal(r.sends.solveFailed,1);assert.equal(r.urgent,1);
 assert.equal(r.trend.reduce((v,b)=>v+b.mail,0),7);
});
test("timings use only measured samples in the current environment and keep real zeros",()=>{
 const mk=(elapsed,measured_in="preview")=>({action:"solution.checkup",elapsed,measured_in});
 const data=Array.from({length:20},(_,i)=>mk(i*100));
 const r=report([...data,mk("3000","production"),mk(null),mk(""),mk("bad"),mk(-1),mk(2e8),
  {action:"zendesk.ticket.send",elapsed:100,mode:"true",measured_in:"preview"},
  {action:"zendesk.ticket.send",elapsed:"230",mode:"false",measured_in:"preview"}]);
 assert.equal(r.timings.check.samples,20);assert.equal(r.timings.check.average,950);assert.equal(r.timings.check.p95,1800);
 assert.equal(r.timings.send.samples,1);assert.equal(r.timings.send.average,230);
});
test("start and end boundaries count once and newest samples stay in the final bucket",()=>{
 for(const days of ["1","7","30"]){
 const r=report([{action:"solution.checkup",created_at:stamp(86400000*Number(days))},{action:"solution.checkup_failed",created_at:stamp()}],[],[],days);
 assert.equal(r.trend[0].checks,1);assert.equal(r.trend.at(-1).checks,1);assert.equal(r.trend.reduce((v,b)=>v+b.issues,0),1);
 assert.equal(r.since,stamp(86400000*Number(days)));
 }
});
test("recovery-needed signals don't inflate converter attempts and remain urgent",()=>{
 const r=report([{action:"document.check_report.pdf_retry.recovery_needed",phase:"claim_release"},
 {action:"document.check_report.pdf_retry.in_progress"},{action:"document.check_report.pdf_retry.started"}]);
 assert.equal(r.issues,1);assert.equal(r.urgent,1);assert.equal(r.docs.attempts,0);
});
test("preview demonstrations use local-only fixture rows with linked records",()=>{
 for(const days of ["1","7","30"]){
 const {monitor:m,audit,sends,docs}=sample.sampleMonitor(days,now);
 assert.equal(m.services.sendAllowed,false);assert.equal(m.checks.ok+m.checks.failed,Number(days)*12);
 assert.equal(m.trend.reduce((s,b)=>s+b.issues,0),m.issues);
 for(const group of m.groups)assert.ok([...audit,...sends,...docs].some(x=>x.id===group.latest.id));
 }
});

function setup({role="admin",failed="",rows=1}={}){
 const calls=[];let business=0;
 const db={from(table){
    const args={table};calls.push(args);
    return {select(fields,options){args.fields=fields;args.options=options;return this;},
      gte(k,v){args.since=v;return this;},lte(k,v){args.to=v;return this;},in(k,v){args.actions=v;return this;},order(){return this;},
      range(start,end){args.start=start;args.end=end;return this;},async abortSignal(){
       if(table===failed)throw Error("confidential failure");
       const n=table==="generated_documents"?rows:0;
       return {error:null,count:n,data:Array.from({length:Math.max(0,Math.min(n-args.start,args.end-args.start+1))},(_,i)=>({
          id:id(i+1+args.start),created_at:new Date(Date.parse(args.to)-15000).toISOString(),pdf_status:"failed"
       }))};
    }};
 }};
 const route=load("../src/app/api/admin/monitor/route.ts",{
  "@/lib/server/api":{
   requireRole:async(req,id,minimum)=>{assert.equal(minimum,"admin");if(role!=="admin")throw Error("denied");return {supabase:db,user:{id:"actor"}};},
   ApiError:class extends Error{},apiOk:(id,data)=>({data,headers:new Headers()}),
   withApiHandler:(req,fn)=>fn("fake"),
  },
  "@/lib/server/rate-limit":{enforceRateLimit:async()=>{business++}},
  "@/lib/server/document-converter":{isPdfConverterEnabled:()=>true},
  "@/lib/server/solution-auth":{readSolutionSessionFromRequest:()=>{throw Error("login")}},
  "@/lib/server/google-oauth":{getGoogleConnectionStatus:async()=>({status:"connected",accountEmail:"do-not-export@example.invalid"})},
  "@/lib/env":{isRealZendeskSendAllowed:()=>false},
  "@/lib/admin-monitor":monitor,
 });
 return {calls,count:()=>business,run:(days="1")=>route.GET({nextUrl:new URL("https://example.invalid/?days="+days)})};
}
test("permission and input validation precede business logic; no writes or returned PII",async()=>{
 for(const role of ["viewer","operator"]){const h=setup({role});await assert.rejects(h.run(),/denied/);assert.equal(h.count(),0);assert.equal(h.calls.length,0)}
 const h=setup();await assert.rejects(h.run("999"));assert.equal(h.calls.length,0);
 const ok=await h.run();assert.equal(ok.headers.get("Cache-Control"),"private, no-store");
 assert.equal(h.calls.length,3);assert.equal(ok.data.monitor.services.crm,"sign-in");assert.equal(ok.data.monitor.docs.failureRate,100);
 assert.doesNotMatch(JSON.stringify(ok.data),/do-not-export|@|credential|user_id/);
 for(const c of h.calls){assert.doesNotMatch(c.fields,/email|subject|serial|recipient|summary|password|token|company_name/);assert.equal(c.end,499);assert.equal(c.since,ok.data.monitor.since)}
});
test("partial DB failure leaves other counts intact and does not invent a rate",async()=>{
 const h=setup({failed:"generated_documents"}),r=(await h.run()).data.monitor;
 assert.ok(r.partial);assert.equal(r.coverage.documents.complete,false);assert.equal(r.coverage.documents.total,null);
 assert.equal(r.coverage.sends.complete,true);assert.equal(r.docs.failureRate,null);
 assert.doesNotMatch(JSON.stringify(r),/confidential/);
});
test("bounded scans include later rows and signal truncation above 2500",async()=>{
 const full=setup({rows:502});const r=(await full.run("7")).data.monitor;
 assert.equal(r.docs.failed,502);assert.equal(r.coverage.documents.complete,true);assert.equal(full.calls.length,4);
 const huge=setup({rows:2501}),h=(await huge.run("30")).data.monitor;
 assert.equal(h.docs.failed,2500);assert.equal(h.docs.failureRate,null);assert.equal(h.coverage.documents.total,2501);assert.equal(h.partial,true);
});
test("CRM login errors preserve the cause category without exporting credential details",()=>{
 const cases={SOLUTION_LOGIN_PASSWORD_INVALID:"credentials",SOLUTION_LOGIN_USER_NOT_FOUND:"credentials",
 SOLUTION_LOGIN_ACCOUNT_RESTRICTED:"restricted",SOLUTION_LOGIN_RATE_LIMITED:"loginLimit",
 SOLUTION_LOGIN_UPSTREAM_FAILED:"upstream",SOLUTION_API_UNREACHABLE:"upstream",PRIVATE_TEXT:"auth"};
 for(const [code,cause] of Object.entries(cases)){
   const r=report([{action:"solution.login_failed",code}]);
   assert.equal(r.groups[0].latest.cause,cause);
   assert.equal(r.checks.failed,0);assert.equal(r.checks.loginFailed,1);assert.ok(!JSON.stringify(r).includes(code));
 }
});
