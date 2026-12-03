import { NextResponse } from "next/server";
import { sql } from "@/lib/db";

export const dynamic = "force-dynamic";

// 관리자 전용(proxy 기본 정책): 매시간 수집(/api/cron/hourly) 키의 SHA-256 등록
// 키 원문은 GitHub 저장소 비밀값(OKPR_HOURLY_KEY)에만 두고, 여기엔 해시만 받음
// GET → 등록 여부만, POST {sha256}
export async function GET() {
  const rows = (await sql`SELECT updated_at FROM site_config WHERE key = 'hourly_cron_key_sha256'`) as { updated_at: string }[];
  const last = (await sql`SELECT value FROM site_config WHERE key = 'hourly_last_summary'`.catch(() => [])) as { value: string }[];
  let hourlyLast: unknown = null;
  try { hourlyLast = JSON.parse(last[0]?.value || "null"); } catch { /* 무시 */ }
  return NextResponse.json({ registered: rows.length > 0, updatedAt: rows[0]?.updated_at || null, hourlyLast });
}

export async function POST(req: Request) {
  const { sha256 } = await req.json().catch(() => ({}));
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
    return NextResponse.json({ error: "sha256(64자리 소문자 hex)이 필요합니다" }, { status: 400 });
  }
  await sql`INSERT INTO site_config (key, value) VALUES ('hourly_cron_key_sha256', ${sha256})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`;
  return NextResponse.json({ ok: true });
}
