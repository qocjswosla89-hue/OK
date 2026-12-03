import { NextResponse } from "next/server";
import { crawlOkNews, crawlCompetitors, crawlDart, recordLastCrawl } from "@/lib/crawlers";
import { runSlotBriefing } from "@/lib/briefing";
import { promoteNewsToReleases } from "@/lib/promote-news";
import { backfillArticleMeta } from "@/lib/article-meta";
import { cleanupOldAttachments } from "@/lib/blob-cleanup";
import { crawlPeopleNews } from "@/lib/people-news";
import { classifyPending } from "@/lib/sentiment";
import { runCrisisAlert } from "@/lib/crisis-alert";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300; // Pro 기준. Hobby는 60초로 제한되나 크롤러가 증분식이라 다음 실행 때 이어받음

// cron 1회에 순차 실행할 뉴스·공시 크롤러 (Hobby cron 2개 제한 → 통합 엔드포인트 1개로 몰아서 실행)
// ※ self-fetch(내부 HTTP 재호출) 없이 크롤러 로직을 직접 호출 → Deployment Protection·타임아웃에 안 막힘
// ※ 반송(메일) 수집은 cron에 넣지 않음 — 보도자료 발송 후 회신 왔을 때만 관리자가 수동 실행
// 언론사·기자 확인(원문 열기)은 마지막에 남은 시간만큼 — 브리핑 정리 시간을 남겨 두고, 못 끝내면 다음 실행이 이어받음
const META_DEADLINE_MS = 245000;

const STEPS: { name: string; run: (startedAt: number) => Promise<unknown> }[] = [
  { name: "ok-news", run: () => crawlOkNews() },
  { name: "sentiment", run: () => classifyPending(150) }, // 수집 때 분류가 빠진 기사 논조 다시 분류
  { name: "crisis-alert", run: () => runCrisisAlert() }, // 새 부정 기사 알림 (매시간 수집과 같은 로직, 중복 발송 없음)
  { name: "promote-releases", run: () => promoteNewsToReleases() }, // 새 기사 중 보도자료 → 메인 '보도자료' 목록
  { name: "competitors", run: () => crawlCompetitors() },
  { name: "dart", run: () => crawlDart() },
  { name: "people", run: () => crawlPeopleNews() }, // 연합뉴스 사람들(부고·인사) → 우리 기자 소식
  { name: "cleanup-attachments", run: () => cleanupOldAttachments() }, // 공개 저장소 임시 첨부 30일 뒤 삭제
  { name: "article-meta", run: (startedAt) => backfillArticleMeta(Math.max(0, META_DEADLINE_MS - (Date.now() - startedAt))) },
];

async function runAll() {
  const startedAt = Date.now();
  const results: { step: string; ok: boolean; ms: number; detail?: unknown; error?: string }[] = [];
  for (const s of STEPS) {
    const t0 = Date.now();
    try {
      const detail = await s.run(startedAt);
      results.push({ step: s.name, ok: true, ms: Date.now() - t0, detail });
    } catch (e) {
      results.push({ step: s.name, ok: false, ms: Date.now() - t0, error: String(e) });
    }
  }
  await recordLastCrawl(results); // 최근 크롤링 시각·요약 기록
  return results;
}

// Vercel Cron (GET) — CRON_SECRET Bearer 검증
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const auth = req.headers.get("authorization");
    if (auth !== `Bearer ${secret}`) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
  }
  const results = await runAll();
  // 크롤링 직후 이슈 브리핑 게시판 정리 (오전·오후 시간대별) + 카톡 연결 시 알림
  let briefing: unknown;
  try { briefing = await runSlotBriefing(); } catch (e) { briefing = { sent: false, error: String(e) }; }
  return NextResponse.json({ ranAt: new Date().toISOString(), results, briefing });
}

// 관리자 수동 트리거 (전체 한 번에 실행)
export async function POST() {
  const results = await runAll();
  return NextResponse.json({ ranAt: new Date().toISOString(), results });
}
