import "server-only";

import { createClient } from "@supabase/supabase-js";

export function createServiceRoleSupabaseClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !serviceRoleKey) {
    throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
  }

  return createClient(url, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

// Do not send the service key or a bearer token to the public key endpoint.
// Supabase getClaims can fall back to a second getUser if no compatible key exists.
// Skip the optimization in that case. The mandatory live check is already in flight.
export async function verifiedPreviewSubject(token: string): Promise<string | null> {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/+$/, "");
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (process.env.VERCEL_ENV !== "preview" || !base || !key) return null;
  const issuer = base + "/auth/v1";
  const jwks = issuer + "/.well-known/jwks.json";
  const verifier = createClient(base, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: async (input, init) => {
      if (String(input) !== jwks || (init?.method ?? "GET") !== "GET") {
        return new Response(null, { status: 403 });
      }
      return fetch(jwks, { redirect: "error", signal: AbortSignal.timeout(1200), cache: "no-store" });
    } },
  });
  // Expired or malformed inputs may throw instead of returning an AuthError.
  const { data, error } = await verifier.auth.getClaims(token).catch(() => ({ data: null, error: true }));
  const claims = data?.claims;
  if (error || !claims || claims.iss !== issuer || claims.aud !== "authenticated" ||
      claims.role !== "authenticated" || !Number.isFinite(claims.exp) ||
      claims.exp <= Date.now() / 1000 || typeof claims.sub !== "string" ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(claims.sub)) return null;
  return claims.sub;
}

// Never use the service client for a read started before getUser completes.
export function createProfileReader(token: string) {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!base || !key) throw new Error("Missing public Supabase configuration.");
  return createClient(base, key, { accessToken: async () => token });
}
