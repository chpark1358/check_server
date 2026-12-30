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
const quality = load("../src/lib/check-result-quality.ts");
const presentation = load("../src/lib/check-result-presentation.ts", { "@/lib/check-result-quality": quality });
function collectedResult() {
  return {
    quality: { version: 1, missingFields: [], invalidFields: [] },
    flags: { agent: true, mail: false, web: true, httpd: true, mysqld: true, ntp: true, iptables: true, firewall: true, backup: true },
    warnings: [], license: { total: 100, used: 0, unverified: 0 },
    system: { cpuUsagePercent: 0, memUsagePercent: 0, memTotalGb: 32, load1: 0, load5: 0, load15: 0 },
    disks: { root: { usedPercent: 0 }, home: { usedPercent: 0 }, storage: { usedPercent: 0 } },
  };
}

test("partition meters, summary, and batch review agree at warning and danger thresholds", () => {
  const result=collectedResult();
  for(const [percent,tone] of [[0,"neutral"],[75,"neutral"],[79.9,"neutral"],[80,"warning"],[89.9,"warning"],[90,"danger"],[100,"danger"]]){
    result.disks.storage.usedPercent=percent;
    assert.equal(quality.diskUsageTone(percent),tone);
    assert.equal(presentation.getBatchCheckReviewReasons(result).length,tone==="neutral"?0:1);
  }
  for(const absent of [null,NaN,101,-1])assert.equal(quality.diskUsageTone(absent),"unknown");
});

test("presentation preserves real zero metrics and false service evidence", () => {
  const result = collectedResult();
  result.flags.agent = false;
  assert.equal(presentation.collectedNumberText(result, "system.cpuUsagePercent", 0, "%"), "0%");
  assert.equal(presentation.collectedNumberText(result, "system.load1", 0, "", 2), "0.00");
  assert.equal(presentation.collectedServiceText(result, "agent", false), "이상");
});

test("missing and invalid placeholders never appear as measured zero or failed service", () => {
  const result = collectedResult();
  result.quality.missingFields = ["system.cpuUsagePercent", "flags.agent"];
  result.quality.invalidFields = ["system.memUsagePercent", "flags.web"];
  assert.equal(presentation.collectedNumberText(result, "system.cpuUsagePercent", 0, "%"), "미수집");
  assert.equal(presentation.collectedNumberText(result, "system.memUsagePercent", 0, "%"), "확인불가");
  assert.equal(presentation.collectedServiceText(result, "agent", false), "미수집");
  assert.equal(presentation.collectedServiceText(result, "web", true), "확인불가");
});

test("agent, license, disk and each resource warning independently require review", () => {
  for (const mutate of [
    r => { r.flags.agent = false; }, r => { r.flags.firewall = false; }, r => { r.disks.home.usedPercent = 80; },
    r => { r.license.unverified = 1; }, r => { r.warnings = ["에이전트 연결 확인"]; },
    r => { r.system.cpuUsagePercent = 75; }, r => { r.system.memUsagePercent = 75; },
  ]) {
    const result = collectedResult();
    mutate(result);
    assert.equal(presentation.getBatchCheckReviewReasons(result).length, 1);
  }
});

test("collection age is checked in KST including exact threshold and invalid time", () => {
  const r = collectedResult();
  r.retrievedAt = "2026-12-30T00:00:00Z";
  for (const [time, count] of [["2026-12-29 09:00:00",1],["2026-12-29T00:00:01Z",0],["2026-12-30T10:00:00+09:00",1],["?",1]]) {
    r.system.checkTime = time;
    assert.equal(presentation.getBatchCheckReviewReasons(r).length, count);
  }
});

test("unknown required fields always block automatic selection", () => {
  for (const key of presentation.REQUIRED_CHECK_FIELDS) {
    for (const bucket of ["missingFields", "invalidFields"]) {
      const result = collectedResult();
      result.quality[bucket] = [key];
      const reasons = presentation.getBatchCheckReviewReasons(result);
      assert.ok(reasons.some(reason => reason.startsWith("수집 확인 필요:")), `${bucket} ${key} must block automatic selection`);
    }
  }
});

test("optional metadata gaps remain visible but do not block batch selection", () => {
  const result = collectedResult();
  result.quality.missingFields = ["versions.agentMac", "system.osInfo", "system.load5", "flags.mail", "flags.firewall"];
  assert.equal(presentation.getBatchCheckReviewReasons(result).length, 0);
  assert.ok(presentation.getUnknownCheckFields(result).includes("versions.agentMac"));
  assert.equal(presentation.getUnknownCheckFields(result).includes("flags.mail"), false);
});

test("saved document defaults cannot convert missing collected services into an implicit normal override", () => {
  const result = collectedResult();
  result.quality.missingFields = ["flags.agent"];
  assert.equal(Object.keys(presentation.resolveDefaultDocumentFlagOverride(result, "agent", "Y")).length, 0);
  assert.equal(Object.keys(presentation.resolveDefaultDocumentFlagOverride(result, "iptables", "auto")).length, 0);
  assert.equal(presentation.resolveDefaultDocumentFlagOverride(result, "iptables", "Y").iptables, true);
  assert.equal(presentation.resolveDefaultDocumentFlagOverride(result, "iptables", "N").iptables, false);
  assert.equal(result.flags.agent, true, "raw normalized flags are not mutated");
});
