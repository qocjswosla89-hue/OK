import { sql } from "@/lib/db";
import { keywords, sameStory } from "@/lib/release-detect";
import { outletFromUrl } from "@/lib/outlet";
import { SITE_URL, kakaoStatus, sendToMe } from "@/lib/kakao";

// 부정 기사 조기 알림
// 매시간 수집(GitHub 예약 실행 → /api/cron/hourly)과 하루 2번 cron 끝에 실행.
// 새로 들어온 OK 관련 '부정' 기사를 관리자 알림(종 모양)에 올리고, 카톡이 연결돼 있으면 '나에게 보내기'로도 보냄.
// 같은 건이 최근 3시간에 여러 매체로 나오면 "확산 중"으로 묶어서 알림.
// Vercel 프로젝트 2개가 같은 DB를 쓰므로 alerted_at을 원자적으로 찍은 행만 알림 (중복 발송 방지)

const LOOKBACK_HOURS = 12;   // 이보다 오래된 기사는 알림 안 함 (처음 켤 때 옛 기사 폭탄 방지)
const SPREAD_HOURS = 3;
const SPREAD_MIN = 3;        // 같은 건 3시간 새 3건 이상이면 확산 경고
const QUIET_FROM = 23, QUIET_TO = 7; // 이 시간(KST)엔 카톡 생략 — 알림 목록·아침 브리핑에서 확인

// 배구·당구·럭비 경기 결과(패배·연패)는 논조가 '부정'으로 나와도 위기가 아님 → 알림 제외
const SPORTS = /배구|V-?리그|프로배구|세트|감독|득점|선수|코트|럭비|당구|PBA|LPBA|스포츠|구단|읏맨/;
const isSports = (r: Row) => SPORTS.test(String(r.title || "")) || /스포츠|sports/i.test(String(r.article_section || ""));

export interface CrisisAlertResult { alerted: number; spreading: number; kakao?: string }

async function ensureColumn() {
  await sql`ALTER TABLE news_monitoring ADD COLUMN IF NOT EXISTS alerted_at TIMESTAMPTZ`;
}

type Row = { id: string | number; title: string; article_section?: string | null; source_url: string; outlet_name: string | null; reporter_name: string | null; published_date: string; sentiment?: string };

export async function runCrisisAlert(): Promise<CrisisAlertResult> {
  await ensureColumn();
  const claimed = (await sql`
    UPDATE news_monitoring SET alerted_at = NOW()
    WHERE alerted_at IS NULL AND sentiment = '부정'
      AND published_date >= NOW() - make_interval(hours => ${LOOKBACK_HOURS}::int)
    RETURNING id, title, source_url, outlet_name, reporter_name, published_date, article_section
  `) as Row[];
  const fresh = claimed.filter((r) => !isSports(r));
  if (fresh.length === 0) return { alerted: 0, spreading: 0 };

  // 확산 판단용: 최근 기사 전체(논조 무관)
  const recent = (await sql`
    SELECT id, title, source_url, outlet_name, published_date
    FROM news_monitoring
    WHERE published_date >= NOW() - make_interval(hours => ${SPREAD_HOURS}::int)
  `) as Row[];
  const asStory = (r: Row) => ({ at: new Date(r.published_date).getTime(), words: keywords(String(r.title || "")) });
  const recentStories = recent.map((r) => ({ r, s: asStory(r) }));

  // 새 부정 기사를 같은 건끼리 묶기
  const groups: { lead: Row; items: Row[]; spread: number; outlets: Set<string> }[] = [];
  for (const r of fresh.sort((a, b) => +new Date(a.published_date) - +new Date(b.published_date))) {
    const s = asStory(r);
    const g = groups.find((x) => sameStory(asStory(x.lead), s));
    if (g) { g.items.push(r); continue; }
    const same = recentStories.filter((x) => sameStory(x.s, s));
    const outlets = new Set(same.map((x) => outletName(x.r)));
    outlets.add(outletName(r));
    groups.push({ lead: r, items: [r], spread: Math.max(same.length, 1), outlets });
  }

  const lines = groups.map((g) => {
    const tag = g.spread >= SPREAD_MIN ? `[확산 ${SPREAD_HOURS}시간 ${g.spread}건·${g.outlets.size}개 매체] ` : "";
    const who = [outletName(g.lead), g.lead.reporter_name].filter(Boolean).join(" ");
    const more = g.items.length > 1 ? ` 외 ${g.items.length - 1}건` : "";
    return `${tag}${g.lead.title} (${who})${more}`;
  });
  const spreading = groups.filter((g) => g.spread >= SPREAD_MIN).length;
  const head = spreading > 0 ? `부정 기사 ${fresh.length}건 · 확산 중 ${spreading}건` : `부정 기사 ${fresh.length}건`;

  await sql`INSERT INTO notifications (title, message, type, read)
    VALUES (${`⚠ ${head}`}, ${lines.slice(0, 8).join("\n")}, ${"warning"}, false)`.catch((e) => console.error("[crisis-alert] 알림 저장 실패", e));

  let kakao: string | undefined;
  const hour = Number(new Date().toLocaleString("en-US", { timeZone: "Asia/Seoul", hour: "numeric", hourCycle: "h23" }));
  if (hour >= QUIET_FROM || hour < QUIET_TO) {
    kakao = "quiet-hours";
  } else {
    try {
      const st = await kakaoStatus();
      if (st.configured && st.connected) {
        await sendToMe(`[OKPR] ${head}\n${lines.slice(0, 3).map((l) => `· ${l}`).join("\n")}`, `${SITE_URL}/news-monitoring`, "기사 보기");
        kakao = "sent";
      } else kakao = "not-connected";
    } catch (e) {
      kakao = `error: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  return { alerted: fresh.length, spreading, kakao };
}

function outletName(r: Row): string {
  return r.outlet_name || outletFromUrl(String(r.source_url || "")) || "기타";
}
