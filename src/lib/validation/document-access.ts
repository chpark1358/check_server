export type PdfState = "available" | "expired";
type DocumentProbeResult = { name: string; expected: string; actual: string; pass: boolean; ms: number; note?: string };
type ResponseReader = (path: string, manualRedirect: boolean) => Promise<Response>;

// Probe only PDFs owned by the current administrator. Never follow a redirect
// or put a document ID, signed URL, or response payload in the exported rows.
export async function inspectOwnedPdf(
  state: PdfState, userId: string, read: ResponseReader,
): Promise<{ row: DocumentProbeResult; id?: string }> {
  const start = performance.now();
  const active = state === "available";
  const name = active ? "유효한 본인 PDF · 파일 URL 발급" : "만료된 본인 PDF · 접근 차단";
  const expected = active ? "서명 URL 발급" : "410";
  const result = (actual: string, pass: boolean, note?: string) => ({
    name, expected, actual, pass, ms: Math.round(performance.now() - start), ...(note ? { note } : {}),
  });
  const list = await read("/api/documents?limit=1&range=all&status=pdf_success&expiry=" + state, false);
  if (!list.ok) return { row: result(String(list.status), false, "문서 목록 조회 실패") };
  const { documents, asOf } = await list.json();
  if (!Array.isArray(documents) || documents.length > 1 || !Number.isFinite(Date.parse(asOf))) {
    return { row: result("형식 오류", false, "문서 응답 확인 필요") };
  }
  if (!documents.length) return { row: result("대상 없음", false, "해당 조건의 PDF가 없어 검사하지 못했습니다.") };
  const doc = documents[0];
  const expiry = Date.parse(doc?.expiresAt);
  if (!doc?.pdf || doc.createdBy !== userId || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(doc.id)
    || !Number.isFinite(expiry) || (expiry > Date.parse(asOf)) !== active) {
    return { row: result("대상 불일치", false, "소유자·기한·파일 상태 확인 필요") };
  }
  const response = await read("/api/documents/" + doc.id + "/download?type=pdf&mode=preview", true);
  const redirected = response.type === "opaqueredirect";
  const actual = redirected ? "서명 URL 발급" : String(response.status);
  const passed = active ? redirected : !redirected && response.status === 410;
  return { row: result(actual, passed), id: doc.id };
}
