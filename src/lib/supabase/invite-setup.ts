// The Supabase client consumes successful implicit callbacks before publishing its session.
// Inspect only residual errors after that point. URL contents must never grant access or
// determine which account's password gets updated.
export function invitationProblem(url: URL): string | null {
  const hash = new URLSearchParams(url.hash.slice(1));
  const get = (name: string) => hash.get(name) ?? url.searchParams.get(name);
  const code = get("error_code");
  if (code === "otp_expired") {
    return "인증 링크가 만료되었거나 이미 사용되었습니다. 비밀번호를 설정하지 못했다면 관리자에게 새 초대 메일을 요청하고 가장 최근 메일의 링크를 열어 주세요.";
  }
  if (get("type") === "invite" || code || get("error") || get("error_description")) {
    return "메일 인증을 완료하지 못했습니다. 메일의 최신 링크를 브라우저에서 열어 주세요. 계속 로그인 화면이 보이면 관리자에게 초대 상태를 확인해 달라고 요청하세요.";
  }
  return null;
}

export function needsInitialPassword(session: { user: { user_metadata?: Record<string, unknown> } } | null) {
  return session?.user.user_metadata?.password_set === false;
}
