import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import vm from "node:vm";

import {hkdfSync} from "node:crypto";
import ts from "typescript";

function setup(role,owner,env="preview"){
  const exports={};
  const api={
    withApiHandler:(_req,handler)=>handler("request"),
    requireRole:async(_req,_id,minimum)=>{
      assert.equal(minimum,"operator");
      if(!["admin","operator"].includes(role))throw new Error("blocked");
      return {user:{id:owner}};
    },
    apiOk:(_id,payload)=>({payload,headers:new Headers()}),
  };
  const deps={"node:crypto":{hkdfSync},"@/lib/server/api":api,"@/lib/server/rate-limit":{enforceRateLimit:async()=>{}}};
  const js=ts.transpileModule(readFileSync(new URL("../src/app/api/user/batch-key/route.ts",import.meta.url),"utf8"),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
  }).outputText;
  vm.runInNewContext(js,{exports,require:name=>deps[name],Buffer,process:{env:{VERCEL_ENV:env,SUPABASE_SERVICE_ROLE_KEY:"test-secret-only"}}});
  return async(host="preview.example.invalid")=>exports.GET({nextUrl:{host}});
}
test("workspace keys are only for authenticated operators and admins",async()=>{
  for(const role of [null,"viewer"])await assert.rejects(setup(role,"a")(),/blocked/);
  const res=await setup("operator","a")();
  assert.equal(res.payload.owner,"a");assert.equal(Buffer.from(res.payload.material,"base64").length,32);
  assert.ok(res.headers.get("Cache-Control").includes("no-store"));
});
test("keys follow the signed-in user, deployment environment and origin",async()=>{
  const read=setup("admin","a");
  const first=(await read()).payload.material;
  assert.equal(first,(await read()).payload.material);
  assert.notEqual(first,(await setup("operator","b")()).payload.material);
  assert.notEqual(first,(await setup("admin","a","production")()).payload.material);
  assert.notEqual(first,(await read("other.example.invalid")).payload.material);
});
