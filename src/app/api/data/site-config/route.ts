import { NextResponse } from "next/server";
import { sql } from "@/lib/db";

// 서버 내부 기록 — 공개 조회(로그인 없이 가능)에서 제외
const INTERNAL_KEYS = new Set(["hourly_cron_key_sha256", "hourly_lock", "hourly_last_summary", "crisis_escalated", "last_crawl_summary", "people_last_crawl"]);

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const keys = searchParams.get("keys");
  try {
    let data;
    if (keys) {
      const keyList = keys.split(",");
      data = await sql`SELECT key, value FROM site_config WHERE key = ANY(${keyList})`;
    } else {
      data = await sql`SELECT key, value FROM site_config`;
    }
    const map: Record<string, string> = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data.forEach((r: any) => { if (!INTERNAL_KEYS.has(r.key)) map[r.key] = r.value; });
    return NextResponse.json(map);
  } catch (e) {
    console.error(e);
    return NextResponse.json({});
  }
}

export async function PATCH(req: Request) {
  try {
    const body = await req.json();
    for (const [key, value] of Object.entries(body)) {
      await sql`
        INSERT INTO site_config (key, value) VALUES (${key}, ${value as string})
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
      `;
    }
    return NextResponse.json({ success: true });
  } catch (e) {
    console.error(e);
    return NextResponse.json({ error: "저장 실패" }, { status: 500 });
  }
}
