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
  vm.runInNewContext(compiled, { exports, require(name) { assert.ok(Object.hasOwn(imports, name), `Unexpected import ${name}`); return imports[name]; } });
  return exports;
}
const {comparisonFiles,choosePair}=load("../src/lib/comparison-files.ts");
const at=Date.parse("2026-12-29T00:00Z");
const file=(id,hours=1,patch={})=>({id,companyName:"Demo",serial:"LO00001111",createdAt:new Date(at-hours*3600_000).toISOString(),expiresAt:"2027-01-01",pdf:{fileName:"demo.pdf"},...patch});
const list=rows=>comparisonFiles(rows,"LO00001111","demo",at);
const pair=(docs,id)=>Array.from(choosePair(docs,id));
test("image comparison includes only a valid exact serial and customer, with a live PDF",()=>{
 const rows=[file("older",48),file("valid"),file("valid"),file("gone",1,{expiresAt:new Date(at).toISOString()}),file("none",1,{pdf:null}),file("bad",1,{createdAt:"?"}),file("other",1,{companyName:"Other"}),file("mismatch",1,{serial:"LO000011110"}),file("text",1,{serial:"LO00001111 note"})];
 assert.deepEqual(Array.from(list(rows),x=>x.id),["valid","older"]);
 assert.equal(comparisonFiles(rows,"","Demo",at).length,0);
});
test("day-based previous document uses KST and skips a same-day reprint",()=>{
 const docs=list([file("now",1),file("sameDay",2),file("prev",10),file("muchOlder",54)]);
 assert.deepEqual(pair(docs),[2,0]);
 assert.deepEqual(pair(docs,"sameDay"),[2,1]);
 assert.deepEqual(pair(docs,"muchOlder"),[3,2]);
 assert.deepEqual(pair(docs.slice(0,2)),[1,0]);
});
test("fewer than two documents does not compare an item to itself",()=>{
 assert.deepEqual(pair([]),[-1,-1]); assert.deepEqual(pair(list([file("only")])),[-1,0]);
});
