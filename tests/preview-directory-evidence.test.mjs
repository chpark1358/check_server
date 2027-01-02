import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import ts from "typescript";
const exports={};
const raw=readFileSync(new URL("../src/lib/validation/match-compare.ts",import.meta.url),"utf8");
new Function("exports",ts.transpileModule(raw,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(exports);
const {compareDirectory,pairedSerials}=exports;
const pair=["LO00000001","LO00000002"];
const noWait=async()=>{};
function harness(change) {
  const calls=[];
  const ctrl=new AbortController();
  const args={serials:pair,pause:noWait,signal:ctrl.signal,progress:()=>{},transport:async(url,baseline)=>{
    const u=new URL(url,"https://preview.invalid");
    assert.equal(u.pathname,"/api/zendesk/organizations");
    assert.equal(u.searchParams.get("includeUsers"),"true");assert.equal(u.searchParams.get("autoMatch"),"true");
    const serial=u.searchParams.get("serial");assert.equal(u.searchParams.get("query"),serial);
    calls.push([serial,baseline]);
    const id=pair.indexOf(serial)+1;
    const org={id,matched_serial:serial};
    const data={ok:true,serial,matchedOrganization:org,organizations:[org],users:[{id,email:"hidden"+id+"@example.invalid",match_reason:"private details"}]};
    const marks={auth:90,auth_profile:baseline?160:92,server:900,org_limit:30,org_lookup:400,oauth_max:13,user_limit:25,user_lookup:140,...(baseline?{profile:70}:{claims:2,profile_rls:70})};
    const o={data,marks,rev:"stable",status:200};
    change?.(o,calls.length,ctrl);
    return Response.json(o.data,{headers:{"x-match-revision":o.rev,"x-match-first-observed":calls.length===1?"1":"0","server-timing":Object.entries(o.marks).map(([k,d])=>k+";dur="+d).join(",")},status:o.status});
  }};
  return {run:()=>compareDirectory(args),reverse:()=>compareDirectory({...args,candidateFirst:true}),calls};
}
test("exactly two distinct serials, keeping leading zeros",()=>{
  assert.deepEqual(pairedSerials("00000001, lo00000002"),pair);
  for(const value of ["","00000001","00000001 LO00000001","00000001?x=aaa 00000002","00000001 00000002 00000003"])assert.deepEqual(pairedSerials(value),[]);
});
test("A/B produces four reads per customer per mode with no identifying evidence in report",async()=>{
  const f=harness(), rows=await f.run();
  assert.equal(rows.length,16);
  for(const s of pair)for(const baseline of [false,true])assert.equal(f.calls.filter(([v,b])=>v===s&&b===baseline).length,4);
  assert.equal(rows.filter(r=>r.earlyRead).length,8);
  assert.equal(rows.filter(r=>r.firstObserved).length,1);
  assert.doesNotMatch(JSON.stringify(rows),/example|hidden|private|0000000|@/);
});
test("a second customer without a match gets no inherited user, user lookup or user charge",async()=>{
  const f=harness(({data,marks})=>{
    if(data.serial!==pair[1])return;
    data.matchedOrganization=null;data.organizations=[];delete data.users;
    delete marks.user_lookup;delete marks.user_limit;
  });
  const rows=await f.run();
  assert.equal(rows.filter(x=>x.state==="matched"&&x.customer==="A").length,8);
  assert.equal(rows.filter(x=>x.state==="missing"&&x.customer==="B"&&x.recipientMs===null&&x.recipientCount===0&&x.limitsMs===30).length,8);
});
test("an unexpected recipient, shared organization, partial results or different deployment stops the run",async()=>{
  for(const change of [
    o=>{o.data.users[0].email="other@example.invalid";},
    o=>{o.data.matchedOrganization.id=1;},
    o=>{o.data.matchedOrganization=null;},
    o=>{o.data.matchedOrganization.serial_conflict=true;},
    o=>{o.data.matchIssue="incomplete";},
    o=>{o.rev="changed";},
    o=>{delete o.marks.auth_profile;},
    o=>{o.status=429;},
  ]){
    const f=harness((o,n)=>{if(n===3)change(o)});
    await assert.rejects(f.run(),/inconsistent|incomplete|quota/);assert.equal(f.calls.length,3);
  }
});
test("cancellation stops a pending read before it can update the report",async()=>{
  const f=harness((_,n,c)=>{if(n===2)c.abort()});
  await assert.rejects(f.run(),{name:"AbortError"});assert.equal(f.calls.length,2);
});
test("the alternate order preserves the counts and excludes instance-first observations", async()=>{
  const h=harness();const rows=await h.reverse();
  assert.equal(rows[0].mode,"candidate");
  assert.equal(rows.filter(r=>r.earlyRead).length,8);
  const [a,b]=exports.summarizeDirectory(rows);
  assert.equal(a.baseline.n,4);assert.equal(a.candidate.n,3);
  assert.equal(b.baseline.n,4);assert.equal(b.candidate.n,4);
  assert.equal(a.candidate.access,92);
  assert.equal(b.baseline.access,160);
  assert.equal(exports.summarizeDirectory(rows.slice(0,1))[0].candidate.access,null);
});
