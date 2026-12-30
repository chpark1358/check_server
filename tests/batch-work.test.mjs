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
  vm.runInNewContext(compiled, { exports, TextEncoder, TextDecoder, URLSearchParams, require(name) { assert.ok(Object.hasOwn(imports, name), `Unexpected import ${name}`); return imports[name]; } });
  return exports;
}
const quality = load("../src/lib/check-result-quality.ts");
const presentation = load("../src/lib/check-result-presentation.ts", { "@/lib/check-result-quality": quality });
const recovery=load("../src/lib/browser/batch-work.ts",{"@/lib/check-result-presentation":presentation});
function collectedResult() {
  return {
    quality: { version: 1, missingFields: [], invalidFields: [] },
    flags: { agent: true, mail: false, web: true, httpd: true, mysqld: true, ntp: true, iptables: true, firewall: true, backup: true },
    warnings: [], license: { total: 100, used: 0, unverified: 0 },
    system: { cpuUsagePercent: 0, memUsagePercent: 0, memTotalGb: 32, load1: 0, load5: 0, load15: 0 },
    disks: { root: { usedPercent: 0 }, home: { usedPercent: 0 }, storage: { usedPercent: 0 } },
  };
}
const now = Date.parse('2026-12-30T01:30:00Z');
const row = (status="checked")=>({
 id:"item", selected:true,serial:"LO12345",status,normal:true,
 result:{...collectedResult(),system:{...collectedResult().system,checkTime:"2026-12-30 09:30:00"},serial:"LO12345"},
 document:null, sendIdempotencyKey:null,
});
const unpack=input=>recovery.unpackRows([input],now)[0];

test("a completed PDF is retained with its ID and is never queued for a new check",()=>{
 const item=row("documented");item.document={id:"doc",serial:item.serial,expiresAt:"2027-01-01",pdf:{fileName:"check.pdf"}};
 const resumed=unpack(item);
 assert.equal(resumed.document.id,"doc");assert.equal(resumed.selected,true);
 assert.equal(recovery.mayRetryLookup(resumed),false);
});
test("expired documents, an interrupted conversion or send are held, and sent rows stay out of selection",()=>{
 for(const x of [{...row(),documentPending:true},{...row(),document:{serial:"LO12345",expiresAt:"2025-12-30"}},row("sending"),row("sent")]){
   const restored=unpack(x);
   assert.equal(recovery.isHeld(restored),true);assert.equal(restored.selected,false);assert.equal(recovery.mayRetryLookup(restored),false);
 }
});
test("unfinished lookups alone can be retried",()=>{
 for(const status of ["queued","checking","failed"]){
   const r=unpack({...row(status),result:null});assert.equal(r.status,"failed");assert.equal(r.selected,false);
   assert.equal(recovery.mayRetryLookup(r),true);
 }
 assert.equal(recovery.mayRetryLookup(unpack(row("failed"))),false);
});
test("stale and risky findings are re-evaluated on restore",()=>{
 const old=row();old.result.system.checkTime="2026-12-29T00:00:00Z";
 const failed=row();failed.result.flags.agent=false;
 for(const item of [old,failed]){const restored=unpack(item);assert.equal(restored.normal,false);assert.equal(restored.selected,false)}
});
test("cross-serial state and duplicates are rejected",()=>{
 assert.throws(()=>unpack({...row(),document:{serial:"LO4321"}}));
 assert.throws(()=>recovery.unpackRows([row(),{...row(),id:"item2"}],now));
 assert.throws(()=>unpack({...row(),serial:"LO1234567"}));
});
test("a failed retry retains original recipient and immutable key but is never selected on load",()=>{
 const a={...row("failed"),sendIdempotencyKey:"key",sendRecipients:{requesterEmail:"test@example.invalid"}};
 const b=unpack(a);assert.equal(b.selected,false);assert.equal(b.sendIdempotencyKey,a.sendIdempotencyKey);
 assert.equal(b.sendRecipients.requesterEmail,a.sendRecipients.requesterEmail);
});
test("dormant drafts are limited to seven days",()=>{
 assert.equal(recovery.shelfLife,604800000);
 assert.equal(recovery.isWork({items:[],serialInput:"",opinion:""}),false);
 assert.equal(recovery.isWork({items:[],serialInput:"",opinion:"restore"}),true);
});
