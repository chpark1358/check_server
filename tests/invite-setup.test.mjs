import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

function load(file, env = {}, mocks = {}) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("exports", "require", "process", compiled.outputText)(exports, id => {
    assert.ok(Object.hasOwn(mocks, id), "Unexpected import " + id);
    return mocks[id];
  }, { env });
  return exports;
}
const { invitationProblem, needsInitialPassword } = load("../src/lib/supabase/invite-setup.ts");
const problem = value => invitationProblem(new URL("https://workspace.example.invalid/" + value));

test("expired invitation callbacks display one actionable message and never echo provider input", () => {
  for (const prefix of ["#", "?"]) {
    const text = problem(prefix + "error=access_denied&error_code=otp_expired&error_description=private-info&sb=");
    assert.match(text, /만료/);
    assert.match(text, /새 초대/);
    assert.doesNotMatch(text, /private-info|otp_expired|access_denied/);
  }
});
test("a residual invite or provider failure is not a valid password session", () => {
  for (const path of ["#type=invite", "#type=invite&access_token=private-info", "?error_code=bad_code", "#error=access_denied"]) {
    const text = problem(path);
    assert.match(text, /인증을 완료하지 못했습니다/);
    assert.doesNotMatch(text, /private-info|access_token|bad_code/);
    assert.equal(needsInitialPassword(null), false);
  }
});
test("ordinary loads, navigation and schedule OAuth are left alone", () => {
  for (const path of ["", "#schedule", "?google_oauth_error=access_denied", "?google_oauth_result=ok", "#history"]) {
    assert.equal(problem(path), null);
  }
});
test("password setup follows the authenticated invite flag, independent of role", () => {
  for (const role of ["viewer", "operator", "admin"]) {
    assert.equal(needsInitialPassword({ user: { user_metadata: { role, password_set: false } } }), true);
    for (const password_set of [true, undefined, "false", null]) {
      assert.equal(needsInitialPassword({ user: { user_metadata: { role, password_set } } }), false);
    }
  }
});

async function invite(env) {
  const events = [];
  const api = {
    apiOk: (_requestId, data, status) => ({ status, data }),
    assertNonEmptyString: value => value, userRoles: ["viewer", "operator", "admin"],
    readJsonObject: async () => ({ email: "new@example.invalid", role: "operator", redirectTo: "https://untrusted.invalid" }),
    withApiHandler: (_request, fn) => fn("request"),
    requireRole: async (_request, _id, role) => {
      events.push(role);
      return { user: { id: "admin" }, supabase: {
        auth: { admin: { inviteUserByEmail: async (_email, opts) => {
          events.push(opts);
          return { data: { user: { id: "fixture" } }, error: null };
        } } },
        from: table => ({ upsert: async record => { events.push([table, record.role]); return { error: null }; } }),
      } };
    },
  };
  const { POST } = load("../src/app/api/admin/invitations/route.ts", env, {
    "@/lib/server/api": api, "@/lib/server/audit": { writeAuditLog: async () => { events.push("audit"); } },
  });
  const response = await POST({ headers: new Headers({ host: "untrusted.invalid" }) });
  assert.equal(response.status, 201);
  assert.equal(events[0], "admin");
  assert.equal(events[1].data.password_set, false);
  assert.deepEqual(events.slice(2), [["profiles", "operator"], "audit"]);
  return events[1].redirectTo;
}
test("production defaults to a stable address and never uses a submitted host or deployment hostname", async () => {
  const env = { VERCEL_ENV: "production", VERCEL_URL: "deployment.example.invalid" };
  assert.equal(await invite(env), "https://check-server-site.vercel.app/");
  assert.equal(await invite({ ...env, VERCEL_PROJECT_PRODUCTION_URL: "stable.example.invalid" }), "https://stable.example.invalid/");
  assert.equal(await invite({ ...env, SUPABASE_AUTH_INVITE_REDIRECT_URL: "  https://configured.example.invalid/  " }), "https://configured.example.invalid/");
});
test("preview and local invitations do not default to production", async () => {
  assert.equal(await invite({ VERCEL_ENV: "preview", VERCEL_URL: "preview.example.invalid", VERCEL_PROJECT_PRODUCTION_URL: "stable.example.invalid" }), "https://preview.example.invalid");
  assert.equal(await invite({}), "http://localhost:3000");
});
