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
  vm.runInNewContext(compiled, { exports, URLSearchParams, AbortSignal, require(name) { assert.ok(Object.hasOwn(imports, name), `Unexpected import ${name}`); return imports[name]; } });
  return exports;
}
const quality = load("../src/lib/check-result-quality.ts");
const presentation = load("../src/lib/check-result-presentation.ts", { "@/lib/check-result-quality": quality });
const comp=load("../src/lib/check-comparison.ts",{
  "@/lib/check-result-quality":quality,"@/lib/check-result-presentation":presentation,
});
const {inspectionHistory}=load("../src/lib/server/inspection-history.ts",{"server-only":{},"@/lib/check-comparison":comp});
function collectedResult() {
  return {
    quality: { version: 1, missingFields: [], invalidFields: [] },
    flags: { agent: true, mail: false, web: true, httpd: true, mysqld: true, ntp: true, iptables: true, firewall: false, backup: true },
    warnings: [], license: { total: 100, used: 0, unverified: 0 },
    system: { cpuUsagePercent: 0, memUsagePercent: 0, memTotalGb: 32, load1: 0, load5: 0, load15: 0 },
    disks: { root: { usedPercent: 0 }, home: { usedPercent: 0 }, storage: { usedPercent: 0 } },
  };
}
function make() {
  const r=collectedResult();
  Object.assign(r,{serial:"LO00001111",companyId:"abc",companyName:"Example",raw:{unused:"do not store"},retrievedAt:"2026-01-15T00:15:00.000Z"});
  r.system.checkTime="2026-01-15 09:00:00";
  r.disks.home.mount="/home";r.disks.storage.mount="/data";
  return r;
}
function dbStub(response) {
  const filters=[];
  const q={filters};
  for(const name of ["from","select","eq","lt","order","limit"]) q[name]=(...args)=>{filters.push([name,...args]);return q;};
  q.abortSignal=()=>typeof response==="function"?response():response;
  return q;
}
test("own previous read scopes account, customer, deployment, serial and action, with no raw payload",async()=>{
  const db=dbStub({data:[]}),r=make();
  const result=inspectionHistory(db,"owner",r,"preview");
  assert.equal(db.filters.length,0,"snapshot preparation must not start a database query");
  assert.equal((await result.readPrevious()).status,"first");
  const proof=JSON.stringify(result.audit);
  for(const k of ["unused","Example",r.serial,"do not store","LO00001111","companyId"])assert.ok(!proof.includes(k));
  for(const [key,value] of [["actor_id","owner"],["serial",r.serial],["action","solution.checkup"],["metadata->>companyId","abc"],["metadata->inspectionV1->>scope","preview"]])
    assert.ok(db.filters.some(([op,k,v])=>op==="eq"&&k===key&&v===value));
  assert.ok(db.filters.some(([op,k,v])=>op==="lt"&&k==="metadata->inspectionV1->>at"&&v==="2026-01-15T00:00:00.000Z"));
  assert.equal(result.audit.inspectionV1.values.cpu,0);
  assert.equal(result.audit.inspectionV1.values.backup,true);
});
test("repeated, future or corrupted samples never count as an older inspection",()=>{
  const sample=comp.takeSnapshot(make());
  for(const value of [null,{},sample,{...sample,at:"2032-01-01"},{...sample,at:"2026-01-01",values:{...sample.values,home:105}}])
    assert.equal(comp.readOlderSnapshot(value,sample.at),null);
});
test("a different older sample returns deltas, regressions and recoveries",async()=>{
  const r=make(),old=make();old.system.checkTime="2026-01-12 09:00:00";old.disks.home.usedPercent=82;old.flags.agent=false;
  const db=dbStub({data:[{metadata:{inspectionV1:comp.takeSnapshot(old)}}]});
  r.disks.home.usedPercent=91;r.flags.backup=false;r.system.memUsagePercent=64.2;r.license.unverified=2;
  r.previous=await inspectionHistory(db,"owner",r,"preview").readPrevious();
  assert.equal(r.previous.status,"ready");
  const rows=comp.compareMetrics(r,r.previous.snapshot);
  assert.equal(rows.length,13);
  for(const [key,delta] of [["home","+9%p"],["memory","+64.2%p"],["agent","회복"],["backup","신규 이상"],["cpu","동일"],["unverified","+2건"]])
    assert.equal(rows.find(x=>x.key===key).change,delta);
  assert.match(comp.summarizeCheck(r).actions.join(" "),/여유 공간/);
});
test("missing and invalid values cannot become zero deltas",()=>{
  const r=make(),prev=make();prev.quality.missingFields=["system.cpuUsagePercent"];
  r.quality.invalidFields=["system.memUsagePercent"];r.quality.missingFields=["flags.agent","backup.latest"];
  const rows=comp.compareMetrics(r,comp.takeSnapshot(prev));
  assert.equal(rows[0].before,"미수집");assert.equal(rows[0].after,"0%");
  assert.equal(rows[0].change,"수집 시작");assert.equal(rows[1].after,"확인불가");
  assert.equal(rows[1].change,"비교 불가");assert.equal(rows.find(x=>x.key==="agent").change,"비교 불가");
  assert.match(comp.summarizeCheck(r).actions.join(" "),/백업 시각/);
});
test("read failure degrades gracefully, unusable timestamps store nothing",async()=>{
  const r=make();r.companyId="";
  for(const result of [{error:{}},()=>{throw Error("timeout")}]){
    const db=dbStub(result),o=inspectionHistory(db,"owner",r,"preview");
    assert.equal((await o.readPrevious()).status,"unavailable");assert.ok(o.audit.inspectionV1);
    assert.ok(db.filters.some(([op,k,v])=>op==="eq"&&k==="company_name"&&v===r.companyName));
  }
  r.system.checkTime="N/A"; const db=dbStub({});
  const res=inspectionHistory(db,"owner",r,"preview");
  assert.equal((await res.readPrevious()).status,"no-time");assert.equal(db.filters.length,0);assert.deepEqual(Object.keys(res.audit),[]);
});
