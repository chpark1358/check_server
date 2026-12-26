import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import path from "node:path";

const require = createRequire(import.meta.url);
const ts = require("typescript"), PizZip = require("pizzip"), Docxtemplater = require("docxtemplater");
const isRecord = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
class ApiError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
function loadTs(file, imports = {}, append = "") {
  const source = readFileSync(new URL(file, import.meta.url), "utf8") + append;
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } }).outputText, {
    exports, Buffer, Date, process, console: { error() {} },
    require(name) { assert.ok(Object.hasOwn(imports, name), `Unexpected dependency ${name}`); return imports[name]; },
  });
  return exports;
}
const q = loadTs("../src/lib/check-result-quality.ts");
const model = loadTs("../src/lib/server-model.ts");
const normalize = loadTs("../src/lib/server/check-result.ts", {
  "server-only": {}, "@/lib/server/api": { isRecord }, "@/lib/server-model": model, "@/lib/check-result-quality": q,
}).normalizeCheckResult;
const report = loadTs("../src/app/api/documents/check-report/route.ts", {
  docxtemplater: Docxtemplater, pizzip: PizZip, "node:fs": { readFileSync, existsSync }, "node:path": path,
  "@/lib/server/api": { ApiError, isRecord }, "@/lib/server/audit": {}, "@/lib/server/rate-limit": {},
  "@/lib/server/document-converter": {}, "@/lib/server/document-storage": {},
  "@/lib/server/engineer-signatures": { loadEngineerSignatureBuffer: async () => null },
  "@/lib/server-model": model, "@/lib/engineer-roster": { isRetiredEngineerName: () => false },
  "@/lib/server/check-result": { normalizeCheckResult: normalize }, "@/lib/check-result-quality": q,
}, "\nexport const testOnly = { buildReportContext, buildTemplateData, buildDocx, buildResultCheckMap, applyChecksToTable }; ").testOnly;

const base = () => ({ serial: "LO1001", companyName: "검증 고객사", cpuUsage: 0 });
const body = (raw = base(), manual = {}) => ({ checkResult: normalize(raw), manual });
const text = xml => Array.from(xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g), match => match[1]).join("");
function rowCells(xml, label) {
  const row = Array.from(xml.matchAll(/<w:tr(?:\s|>)[\s\S]*?<\/w:tr>/g), match => match[0]).find(row => text(row).includes(label));
  assert.ok(row, `No row for ${label}`);
  return Array.from(row.matchAll(/<w:tc(?:\s|>)[\s\S]*?<\/w:tc>/g), match => text(match[0]));
}

test("disk grades come from the measured maximum, including the 80 and 90 percent boundaries", async () => {
  const input = () => ({
    ...base(),rootDirectoryUsage:0,homeDirectoryUsage:30,storageDirectoryUsage:42,
    rootDirectoryUsed:"0GB",homeDirectoryUsed:"30GB",storageDirectoryUsed:"42GB",
    rootDirectorySize:"100GB",homeDirectorySize:"100GB",storageDirectorySize:"100GB",
  });
  for (const [extra,expected] of [
    [{},true],[{homeDirectoryUsage:79.9},true],[{storageDirectoryUsage:80},false],
    [{rootDirectoryUsage:90},false],[{homeDirectoryUsage:91},false],
    [{homeDirectoryUsage:101},null],[{storageDirectoryUsage:undefined},null],
    [{rootDirectorySize:"-"},null],[{storageDirectoryUsed:"-"},null],
    [{homeDirectoryUsage:91,storageDirectoryUsage:null},false],
  ]) {
    const source = body({...input(),...extra});
    source.checkResult.disks.home.usedPercent = 0;
    const ctx = report.buildReportContext(source);
    assert.equal(report.buildResultCheckMap(ctx)["디스크 사용량 확인"],expected);
    const xml = new PizZip(await report.buildDocx(ctx, {})).file("word/document.xml").asText();
    const cells = rowCells(xml,"디스크 사용량 확인");
    assert.equal(cells[2].includes("✓"),expected===true);
    assert.equal(cells[3].includes("✓"),expected===false);
    assert.match(cells.at(-1),/\/storage :/);
    assert.doesNotMatch(cells.at(-1),/\/home\/storage/);
    if (extra.homeDirectoryUsage===91) assert.match(cells.at(-1),/91%/);
  }
});

test("memory capacity matches desktop reporting while preserving the CRM reading and usage", async () => {
  for (const [rawGb, expected] of [[3,4], [7,8], [15,16], ["31 GB",32], [63,64], [127,128], [255,256],
    [8,8], [16,16], [24,24], [32,32], [15.5,15.5], [0,0]]) {
    const raw = { ...base(), totalMemorySize: rawGb, memoryUsage: 31 };
    const input = body(raw);
    assert.equal(input.checkResult.system.memTotalGb, expected);
    assert.equal(input.checkResult.raw.totalMemorySize, rawGb);
    assert.equal(input.checkResult.system.memUsagePercent, 31);
    const context = report.buildReportContext(input);
    const xml = new PizZip(await report.buildDocx(context, {})).file("word/document.xml").asText();
    assert.equal(rowCells(xml, "Memory 사용량 확인").at(-1), `Total : ${expected} GB, Actual : 31%`);
  }
  assert.equal(normalize({ ...base(), system: { memory: { totalGB: 31 } } }).system.memTotalGb, 32);
});

test("partial results identify absent and invalid fields without losing actual zero or false", () => {
  const raw = { ...base(), memoryUsage: "", totalMemorySize: "NaN", loadAvg1Min: "0.00", agentStatus: false,
    webConnectionStatus: "maybe", rootDirectoryUsage: "0%", homeDirectoryUsage: "101%", useLicence: 0, totalLicence: "1,000" };
  const result = normalize(raw);
  assert.equal(result.system.cpuUsagePercent, 0);
  assert.equal(result.system.load1, 0);
  assert.equal(result.flags.agent, false);
  assert.equal(result.license.total, 1000);
  for (const key of ["system.cpuUsagePercent", "system.load1", "flags.agent", "license.used", "disks.root.usedPercent"]) assert.equal(q.checkFieldIssue(result, key), null, key);
  assert.equal(q.checkFieldIssue(result, "system.memUsagePercent"), "missing");
  for (const key of ["system.memTotalGb", "flags.web", "disks.home.usedPercent"]) assert.equal(q.checkFieldIssue(result, key), "invalid", key);
  assert.equal(result.raw, raw, "raw measurements must remain untouched");
});

test("garbage numeric strings, nonfinite values, negatives and impossible percentages are invalid", () => {
  for (const value of ["bad12", "12 apples", "1.2.3", "--1", "Infinity", "NaN", Infinity, -1, 101, {}, true]) {
    assert.equal(q.checkFieldIssue(normalize({ ...base(), cpuUsage: value }), "system.cpuUsagePercent"), "invalid", String(value));
  }
  for (const value of [undefined, null, "", "  ", "-", "N/A"]) {
    assert.equal(q.checkFieldIssue(normalize({ ...base(), cpuUsage: value }), "system.cpuUsagePercent"), "missing", String(value));
  }
  for (const value of [0, "0", "0.0%", "12.5%", "100%"])
    assert.equal(q.checkFieldIssue(normalize({ ...base(), cpuUsage: value }), "system.cpuUsagePercent"), null, String(value));
});

test("SMTP and firewall exceptions require collected evidence and unknown strings are not false measurements", () => {
  const empty = normalize(base());
  assert.equal(q.checkFieldIssue(empty, "flags.mail"), "missing");
  assert.equal(q.checkFieldIssue(empty, "flags.firewall"), "missing");
  for (const logData of [{ checkMailServer: "N", isFirewallActive: "file not found" }, JSON.stringify({ checkMailServer: "N", isFirewallActive: "inactive" })]) {
    const result = normalize({ ...base(), logData });
    assert.equal(result.flags.mail, true);
    assert.equal(result.flags.firewall, true);
    assert.equal(q.checkFieldIssue(result, "flags.mail"), null);
    assert.equal(q.checkFieldIssue(result, "flags.firewall"), null);
  }
  const explicit = normalize({ ...base(), mailServerStatus: false, firewallStatus: false });
  assert.equal(explicit.flags.mail, false);
  assert.equal(explicit.flags.firewall, false);
  assert.equal(q.checkFieldIssue(explicit, "flags.mail"), null);
  const error = normalize({ ...base(), mailServerStatus: "Y", logData: { checkMailServer: "connection failed" } });
  assert.equal(error.flags.mail, false);
  assert.equal(q.checkFieldIssue(error, "flags.mail"), null);
  const firewall = normalize({ ...base(), logData: { isFirewallActive: "active" } });
  assert.equal(firewall.flags.firewall, true);
  assert.equal(q.checkFieldIssue(firewall, "flags.firewall"), null);
  assert.equal(q.checkFieldIssue(normalize({ ...base(), agentStatus: "unreadable" }), "flags.agent"), "invalid");
});

test("formatted disks retain explicit zero and expose absent component values", () => {
  const result = normalize({ ...base(), root_disk_formatted: "0G / 0.5% (Total : 100G)", homeDirectoryUsage: 0 });
  assert.equal(result.disks.root.usedPercent, 0.5);
  assert.equal(q.checkFieldIssue(result, "disks.root.size"), null);
  assert.equal(q.checkFieldIssue(result, "disks.root.used"), null);
  assert.equal(q.checkFieldIssue(result, "disks.home.usedPercent"), null);
  assert.equal(q.checkFieldIssue(result, "disks.home.size"), "missing");
});

test("cached results without quality recompute raw availability instead of trusting fallback zeros", () => {
  const result = normalize(base());
  delete result.quality;
  assert.equal(q.checkFieldIssue(result, "system.cpuUsagePercent"), null);
  assert.equal(q.checkFieldIssue(result, "system.memUsagePercent"), "missing");
  assert.equal(q.checkFieldIssue(result, "flags.httpd"), "missing");
});

test("report context recomputes availability from raw, ignores forged known metadata and normalized values", () => {
  const input = body({ ...base(), memoryUsage: "broken" });
  input.checkResult.quality = { version: 1, missingFields: [], invalidFields: [] };
  input.checkResult.system.memUsagePercent = 0;
  input.checkResult.flags.httpd = true;
  const context = report.buildReportContext(input);
  assert.equal(context.cpuUsage, "0.0%");
  assert.equal(context.memTotalText, "미수집");
  assert.equal(context.memActualText, "확인불가");
  assert.equal(context.flags.httpd, null);
  assert.match(context.licenseSummary, /미수집/);
  assert.equal(context.checkDate, "미수집");
  const template = report.buildTemplateData(context, false);
  assert.match(template.httpd_status, /미수집.*원본 상태값 없음/);
  const map = report.buildResultCheckMap(context);
  assert.equal(map["CPU 점유율 확인"], true);
  assert.equal(map["Memory 사용량 확인"], null);
  assert.equal(map["Httpd 서비스 구동 확인"], null);
});

test("normalized-only or mismatching source identity is rejected before document rendering", () => {
  for (const input of [{ checkResult: { serial: "LO1001", system: { cpuUsagePercent: 0 } } },
    { checkResult: { ...normalize(base()), serial: "LO1002" } }, { checkResult: { ...normalize(base()), raw: {} } }]) {
    assert.throws(() => report.buildReportContext(input), error => error.code === "CHECK_REPORT_SOURCE_INVALID");
  }
});

test("actual DOCX displays partial missing data and puts no check mark in either column for unknowns", async () => {
  const context = report.buildReportContext(body({ ...base(), agentStatus: false, webConnectionStatus: "Y", memoryUsage: "invalid" }));
  const docx = await report.buildDocx(context, {});
  const xml = new PizZip(docx).file("word/document.xml").asText();
  assert.match(text(xml), /미수집/);
  assert.match(text(xml), /확인불가/);
  for (const label of ["Httpd 서비스 구동 확인", "Memory 사용량 확인", "디스크 사용량 확인"]) {
    const cells = rowCells(xml, label);
    assert.ok(!cells.join("").includes("✓"), `${label} unknown must not be marked normal or abnormal`);
  }
  assert.ok(rowCells(xml, "CPU 점유율 확인").join("").includes("✓"));
  const agent = rowCells(xml, "에이전트 통신 확인");
  assert.equal(agent[2], "", "known false must not be marked in normal column");
  assert.equal(agent[3], "✓", "known false belongs in abnormal column");
});

test("manual overrides mark services without adding a document annotation or modifying collected data", async () => {
  const raw = base();
  const input = body(raw, { flagOverrides: { httpd: true, mysqld: false } });
  const context = report.buildReportContext(input);
  assert.equal(context.flags.httpd, true);
  assert.equal(context.flags.mysqld, false);
  assert.equal(context.raw, raw);
  assert.equal(context.quality.missingFields.includes("flags.httpd"), true);
  assert.deepEqual([...context.manualFlagKeys].sort(), ["httpd", "mysqld"]);
  const xml = new PizZip(await report.buildDocx(context, {})).file("word/document.xml").asText();
  assert.doesNotMatch(text(xml), /수동 확인/);
  const httpd = rowCells(xml, "Httpd 서비스 구동 확인");
  assert.equal(httpd.filter(cell => cell === "✓").length, 1);
  assert.equal(httpd[2], "✓");
  assert.equal(httpd[3], "");
  const mysql = rowCells(xml, "MySQL 서비스 구동 확인");
  assert.equal(mysql.filter(cell => cell === "✓").length, 1);
  assert.equal(mysql[2], "");
  assert.equal(mysql[3], "✓");
  assert.throws(() => report.buildReportContext(body(raw, { flagOverrides: { httpd: "true" } })), error => error.code === "CHECK_REPORT_OVERRIDE_INVALID");
});

test("DOCX prints a dash for Iptables and monthly DB dump details and never grades the dump", async () => {
  for (const { raw, overrides, iptablesMarks } of [
    { raw: {}, overrides: {}, iptablesMarks: ["", ""] },
    { raw: { iptablesStatus: true, backupStatus: true, backupLatest: "dump.sql", backupLatestSizeGb: 4 }, overrides: {}, iptablesMarks: ["✓", ""] },
    { raw: { iptablesStatus: false, backupStatus: false }, overrides: {}, iptablesMarks: ["", "✓"] },
    { raw: { iptablesStatus: "invalid", backupStatus: "invalid" }, overrides: {}, iptablesMarks: ["", ""] },
    { raw: {}, overrides: { iptables: true, backup: true }, iptablesMarks: ["✓", ""] },
    { raw: {}, overrides: { iptables: false, backup: false }, iptablesMarks: ["", "✓"] },
  ]) {
    const input = body({ ...base(), ...raw, monthlyReportStatus: false }, { flagOverrides: overrides });
    const xml = new PizZip(await report.buildDocx(report.buildReportContext(input), {})).file("word/document.xml").asText();
    assert.deepEqual(rowCells(xml, "Iptables 서비스 구동 확인").slice(-3), [...iptablesMarks, "-"]);
    assert.deepEqual(rowCells(xml, "월간 DB 덤프파일 생성 여부 확인").slice(-3), ["", "", "-"]);
    assert.deepEqual(rowCells(xml, "월간 보고서 생성 여부 확인").slice(-3), ["", "✓", "이상"]);
    assert.doesNotMatch(text(xml), /수동 확인/);
  }
});

test("check mark rewrite clears both old template marks for unknown and checks only actual false column", () => {
  const cell = value => `<w:tc><w:p><w:r><w:t>${value}</w:t></w:r></w:p></w:tc>`;
  const table = `<w:tbl><w:tr>${["항목", "정상", "비정상"].map(cell).join("")}</w:tr><w:tr>${["HTTP", "✓", "✓"].map(cell).join("")}</w:tr></w:tbl>`;
  assert.deepEqual(rowCells(report.applyChecksToTable(table, { HTTP: null }), "HTTP"), ["HTTP", "", ""]);
  assert.deepEqual(rowCells(report.applyChecksToTable(table, { HTTP: false }), "HTTP"), ["HTTP", "", "✓"]);
});

test("zero CPU and load are not inflated in document text", () => {
  const context = report.buildReportContext(body({ ...base(), loadAvg1Min: 0, loadAvg5Min: "0", loadAvg15Min: 0, monthlyReportStatus: false, logData: { monthlyReportStatus: true } }));
  assert.equal(context.cpuUsage, "0.0%");
  assert.equal(context.loadSummary, "0.00 / 0.00 / 0.00");
  assert.equal(context.flags.monthlyReport, false, "explicit false takes priority over log fallback");
});

test("actual DOCX CPU cell includes one percent unit for collected values and preserves unknown labels", async () => {
  for (const [value, expected] of [
    [0, "0.0%"], [4, "4.0%"], [12.5, "12.5%"], ["4.0%", "4.0%"], ["100%", "100.0%"],
    [undefined, "미수집"], [null, "미수집"], ["", "미수집"], ["N/A", "미수집"],
    ["broken", "확인불가"], [101, "확인불가"], [-1, "확인불가"],
  ]) {
    const context = report.buildReportContext(body({ ...base(), cpuUsage: value }));
    assert.equal(context.cpuUsage, expected, `context for ${String(value)}`);
    const xml = new PizZip(await report.buildDocx(context, {})).file("word/document.xml").asText();
    const cells = rowCells(xml, "CPU 점유율 확인");
    assert.equal(cells.at(-1), expected, `DOCX CPU cell for ${String(value)}`);
    assert.equal(cells.join("").includes("✓"), expected.endsWith("%"), "unknown CPU must not receive a result check mark");
  }
});
