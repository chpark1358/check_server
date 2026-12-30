import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";

const compiled = ts.transpileModule(
  readFileSync(new URL("../src/app/api/solution/checkup/route.ts",import.meta.url),"utf8"),
  { compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022} },
).outputText;

function harness({deny,read,write}={}) {
  const calls=[], records=[], serial="LO00001234";
  const result={serial, companyName:"Example",companyId:"example",warnings:[]};
  const step=name=>{ calls.push(name); if(name===deny)throw new Error("blocked "+name); };
  const modules={
    "@/lib/server/api":{
      ApiError:Error,withApiHandler:(_req,fn)=>fn("probe"),apiOk:(_id,v)=>v,
      requireRole:async (_req,_id,role)=>{step("permission");assert.equal(role,"operator");return {user:{id:"owner"},supabase:{}};},
      readJsonObject:async()=>{step("input");return {serial};},assertNonEmptyString:v=>v,
    },
    "@/lib/server/rate-limit":{enforceRateLimit:async(key,n,ms)=>{
      step("rate");assert.deepEqual([key,n,ms],["solution-checkup:owner",30,60000]);
    }},
    "@/lib/server/solution-auth":{readSolutionSessionFromRequest:(_req,owner)=>{
      step("session");assert.equal(owner,"owner");return {token:"synthetic",tokenType:"Bearer"};
    }},
    "@/lib/server/solution-checkup":{fetchCheckup:async(s,t)=>{
      step("crm");assert.deepEqual([s,t],[serial,"synthetic"]);return {result};
    }},
    "@/lib/server/audit":{writeAuditLog:async(_db,user,action,type,target,meta)=>{
      step("audit");records.push({user,action,type,target,meta});if(write)await write();
    }},
    "@/lib/server/inspection-history":{inspectionHistory:(_db,id,r,scope)=>{
      step("prepare");assert.equal(id,"owner");assert.equal(r,result);assert.equal(scope,"preview");
      return {audit:{inspectionV1:{scope}},readPrevious:async()=>{step("history");return read?read():{status:"first"};}};
    }},
    "@/lib/server/request-timing":{measureTiming:async(_label,work)=>await work(),measureSync:(_label,work)=>work()},
  };
  const exports={};
  new Function("exports","require","process",compiled)(exports,k=>{assert.ok(modules[k],k);return modules[k];},{env:{VERCEL_ENV:"preview"}});
  return {run:()=>exports.POST({}),calls,records,result};
}

test("permission, rate limit and session must pass before CRM, history and audit",async()=>{
  const order=["permission","rate","input","session"];
  for(const deny of order){
    const h=harness({deny});
    await assert.rejects(h.run(),/blocked/);
    assert.deepEqual(h.calls,order.slice(0,order.indexOf(deny)+1));
  }
});
test("CRM error writes one failure and never attempts comparison", async()=>{
  const h=harness({deny:"crm"});
  await assert.rejects(h.run(),/blocked crm/);
  assert.equal(h.records.length,1);
  assert.equal(h.records[0].action,"solution.checkup_failed");
  assert.ok(!h.calls.includes("history"));
});
test("the independent read and write start together, and the response waits for both in either order",async()=>{
  for(const first of ["read","write"]){
    const read=Promise.withResolvers(),write=Promise.withResolvers();
    const h=harness({read:()=>read.promise,write:()=>write.promise});
    let returned=false;
    const pending=h.run().then(value=>{returned=true;return value});
    await new Promise(r=>setImmediate(r));
    assert.deepEqual(h.calls,["permission","rate","input","session","crm","prepare","history","audit"]);
    if(first==="read")read.resolve({status:"unavailable"});else write.resolve();
    await new Promise(r=>setImmediate(r));assert.equal(returned,false);
    if(first==="read")write.resolve();else read.resolve({status:"unavailable"});
    const response=await pending;
    assert.equal(response.result.previous.status,"unavailable");
    assert.equal(response.result.serial,h.result.serial);
    assert.equal(h.records.length,1);
    const saved=h.records[0];
    assert.equal(saved.action,"solution.checkup");assert.equal(saved.user.id,"owner");
    assert.equal(saved.target,h.result.serial);assert.equal(saved.meta.inspectionV1.scope,"preview");
    assert.ok(Number.isFinite(saved.meta.durationMs));
  }
});
test("audit transport failures are not silently discarded",async()=>{
  const h=harness({write:async()=>{throw Error("transport failed")}});
  await assert.rejects(h.run(),/transport failed/);
  assert.equal(h.records.length,1);
});
