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
  vm.runInNewContext(compiled, { exports, URLSearchParams, require(name) { assert.ok(Object.hasOwn(imports, name), `Unexpected import ${name}`); return imports[name]; } });
  return exports;
}
const quality = load("../src/lib/check-result-quality.ts");
const presentation = load("../src/lib/check-result-presentation.ts", { "@/lib/check-result-quality": quality });
const review = load("../src/lib/send-review.ts", { "@/lib/check-result-presentation": presentation });
const pdf = { fileName:"sample.pdf", size:123 };
const doc = { id:"one", serial:"LO00001001", companyName:"고객 A", expiresAt:"2030-01-01", changes:[], pdf };
const target = { key:"abc", serial:doc.serial, company:doc.companyName, organizationId:"1", requesterEmail:"test@example.invalid",
  ccEmails:[], manual:[], generated:[pdf.fileName], result:null, document:doc, mappingSerial:doc.serial };
const org = { id:1, name:doc.companyName, matched_serial:doc.serial };
const directory = { organizations:async()=>({matchedOrganization:org}), users:async()=>({users:[{email:target.requesterEmail}]}) };
const at = Date.parse("2026-12-30");
const run = (item=target, access=directory)=>review.reviewTarget(item,access,at);
test("a precise match can proceed, but a company-only manual mapping needs an explicit review",async()=>{
  assert.equal((await run()).warnings.length,0);
  assert.equal((await run({...target,mappingSerial:""})).warnings.length,1);
  await assert.rejects(run({...target,mappingSerial:"LO11112222"}),/다른 시리얼/);
});
test("an incorrect organization, ambiguous directory or absent requester cannot proceed",async()=>{
  for (const patch of [{id:2},{serial_conflict:true},{matched_serial:null},{matched_serial:"LO1002"}]) {
    await assert.rejects(run(target,{...directory,organizations:async()=>({matchedOrganization:{...org,...patch}})}),/시리얼과 조직/);
  }
  await assert.rejects(run(target,{...directory,organizations:async()=>({matchedOrganization:org,matchIssue:"duplicate"})}),/조직/);
  await assert.rejects(run(target,{...directory,users:async()=>({users:[]})}),/수신자/);
});
test("acknowledgement binds every flagged row, email, CC, document and mode", async()=>{
  const row=await run(target,{...directory,organizations:async()=>({matchedOrganization:{...org,name:"고객 B"}})});
  assert.ok(row.warnings[0].includes("조직명"));
  const id=review.reviewIdentity([target],"dry-run");
  const state={identity:id,rows:[row],confirmed:[]};
  assert.equal(review.reviewComplete(state,id,1),false);
  state.confirmed.push(row.key);
  assert.equal(review.reviewComplete(state,id,1),true);
  assert.equal(review.reviewComplete(state,review.reviewIdentity([target],"real"),1),false);
  for(const patch of [{ccEmails:["extra@example.invalid"]},{requesterEmail:"new@example.invalid"},{document:{...doc,id:"two"}},{body:"new body"}]){
    assert.equal(review.reviewComplete(state,review.reviewIdentity([{...target,...patch}],"dry-run"),1),false);
  }
  assert.equal(review.reviewComplete(state,id,2),false);
});
test("expired, mismatched, missing or duplicate documents are blocked and manual uploads are flagged",async()=>{
  for(const patch of [{expiresAt:"2026-12-30"},{expiresAt:"invalid"},{serial:"LO00009999"},{companyName:"B"}])
    await assert.rejects(run({...target,document:{...doc,...patch}}));
  await assert.rejects(run({...target,generated:[]}),/첨부/);
  await assert.rejects(run({...target,manual:["SAMPLE.PDF"]}),/중복/);
  assert.equal((await run({...target,manual:["new.pdf"]})).warnings.length,1);
});
test("document review includes actual changes only and preserves uncollected evidence",async()=>{
  const r=collectedResult();r.quality.missingFields=["flags.agent"];
  const changes=review.documentChanges(r,{agent:true,iptables:true});
  assert.equal(changes.length,1);assert.match(changes[0],/미수집.*정상/);
  assert.equal((await run({...target,document:{...doc,changes}})).warnings[0],changes[0]);
});
test("attachment response must match the requested document, type, mode, name, size and token",()=>{
  const upload={...pdf,token:"test",type:"pdf",dryRun:true};
  const verify=(uploads,id="one")=>review.verifyUploads(doc,{documentId:id,uploads},["pdf"],true);
  verify([upload]);
  assert.throws(()=>verify([]));assert.throws(()=>verify([upload],"wrong"));assert.throws(()=>verify([upload,upload]));
  for(const patch of [{token:""},{type:"docx"},{fileName:"other.pdf"},{size:1},{dryRun:false}])assert.throws(()=>verify([{...upload,...patch}]));
});
function collectedResult() {
  return {
    quality: { version: 1, missingFields: [], invalidFields: [] },
    flags: { agent: true, mail: false, web: true, httpd: true, mysqld: true, ntp: true, iptables: true, firewall: false, backup: true },
    warnings: [], license: { total: 100, used: 0, unverified: 0 },
    system: { cpuUsagePercent: 0, memUsagePercent: 0, memTotalGb: 32, load1: 0, load5: 0, load15: 0 },
    disks: { root: { usedPercent: 0 }, home: { usedPercent: 0 }, storage: { usedPercent: 0 } },
  };
}
