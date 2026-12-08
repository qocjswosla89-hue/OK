import { NextResponse } from "next/server";
import { createHash, timingSafeEqual } from "crypto";
import { sql } from "@/lib/db";
import { crawlOkNews } from "@/lib/crawlers";
import { classifyPending } from "@/lib/sentiment";
import { runCrisisAlert } from "@/lib/crisis-alert";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// 매시간 뉴스 수집 + 부정 기사 알림 (GitHub Actions 예약 실행이 호출 — Vercel 무료 cron은 하루 2개뿐)
// 하루 2번 cron(/api/cron)은 그대로: 경쟁사·공시·사람들·브리핑 등 무거운 작업 담당
// 인증: Authorization: Bearer <키>. 키 원문은 GitHub 저장소 비밀값에만 있고, DB(site_config)에는 SHA-256만 저장
//       (관리자가 /api/admin/hourly-key로 해시 등록). CRON_SECRET이 설정돼 있으면 그것도 허용.
// proxy 공개 목록에 GET만 열려 있고, 여기서 직접 검증

async function authorized(req: Request): Promise<boolean> {
  const auth = req.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return false;
  const secret = process.env.CRON_SECRET;
  if (secret && token === secret) return true;
  const rows = (await sql`SELECT value FROM site_config WHERE key = 'hourly_cron_key_sha256'`) as { value: string }[];
  const stored = rows[0]?.value || "";
  if (!/^[0-9a-f]{64}$/.test(stored)) return false;
  const got = createHash("sha256").update(token).digest();
  return timingSafeEqual(got, Buffer.from(stored, "hex"));
}

export async function GET(req: Request) {
  if (!(await authorized(req))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  // 외부 예약 서비스와 GitHub 예약이 같은 시각에 부르면 같은 기사가 두 번 저장될 수 있음 → 10분 점유 (원자적 선점)
  await sql`INSERT INTO site_config (key, value) VALUES ('hourly_lock', '1970-01-01T00:00:00Z') ON CONFLICT (key) DO NOTHING`;
  const lease = await sql`UPDATE site_config SET value = ${new Date().toISOString()}, updated_at = NOW()
    WHERE key = 'hourly_lock' AND value::timestamptz < NOW() - INTERVAL '10 minutes' RETURNING key`;
  if (lease.length === 0) return NextResponse.json({ skipped: "최근 10분 안에 이미 실행됨" });
  const results: { step: string; ok: boolean; ms: number; detail?: unknown; error?: string }[] = [];
  const step = async (name: string, run: () => Promise<unknown>) => {
    const t0 = Date.now();
    try { results.push({ step: name, ok: true, ms: Date.now() - t0, detail: await run() }); }
    catch (e) { results.push({ step: name, ok: false, ms: Date.now() - t0, error: String(e) }); }
    results[results.length - 1].ms = Date.now() - t0;
  };
  await step("ok-news", () => crawlOkNews({ timeBudgetMs: 30000 }));
  await step("sentiment", () => classifyPending(80));
  await step("crisis-alert", () => runCrisisAlert());
  // 화면의 '최근 수집' 시각은 갱신, 결과 요약은 하루 2번 cron 것과 따로 보관
  const now = new Date().toISOString();
  // 기록엔 기사 목록(items)은 빼고 건수만 — 응답 본문(키 보유자)에만 목록 포함
  const summary = results.map((r) => {
    if (!r.detail || typeof r.detail !== "object" || !("items" in r.detail)) return r;
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { items, ...rest } = r.detail as Record<string, unknown>;
    return { ...r, detail: rest };
  });
  await sql`INSERT INTO site_config (key, value) VALUES ('last_crawl_at', ${now}), ('hourly_last_summary', ${JSON.stringify({ ranAt: now, results: summary })})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`.catch((e) => console.error("[hourly] 기록 실패", e));
  return NextResponse.json({ ranAt: new Date().toISOString(), results });
}
