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
// 제목에 경기 용어·V리그 팀명이 있거나, 스포츠 매체·스포츠 섹션 기사면 스포츠로 봄.
// 같은 건으로 묶이는 최근 기사 중 하나라도 스포츠면 그 건 전체를 스포츠로 봄 ("비예나 합류 후 박철우 매직"처럼 용어가 없는 제목 대비)
const SPORTS = new RegExp([
  "배구|V-?리그|프로배구|세트|감독|득점|선수|코트|럭비|당구|PBA|LPBA|스포츠|구단|읏맨",
  "연승|연패|완승|완패|진땀승|역전승|셧아웃|블로킹|공격수|세터|맹폭|외국인 선수|[0-9]+점",
  "우리카드|대한항공|삼성화재|한국전력|KB손해보험|현대건설|흥국생명|도로공사|GS칼텍스|IBK기업은행|정관장|페퍼저축은행",
].join("|"));
const SPORTS_OUTLET = /OSEN|스포츠|스포티비|SPOTV|엑스포츠|마이데일리|점프볼|더스파이크|STN|thesportstimes|sportsseoul|sportschosun|xportsnews|mydaily|spotvnews|osen\./i;
const isSports = (r: Row) =>
  SPORTS.test(String(r.title || "")) ||
  /스포츠|sports/i.test(String(r.article_section || "")) ||
  SPORTS_OUTLET.test(`${r.outlet_name || ""} ${r.source_url || ""}`);

// 단, 배구단도 우리 회사 일이므로 경기 결과가 아닌 논란·사건(폭행·징계·음주·경질 등)은 알림 (제목 앞에 [배구단] 표시)
const SPORTS_ISSUE = /폭행|폭언|논란|징계|음주|비위|갑질|경질|사퇴|사과문|성희롱|성추행|도핑|승부조작|학폭|구설|고소|고발|소송|퇴출|물의|사건|사고|부상 은폐|임금 체불|해체|매각/;

const REPEAT_HOURS = 36;     // 이미 알린 건과 같은 건이면 다시 알리지 않음 (같은 업계 기사가 매시간 따로 알림 가던 문제)
const ESCALATE_MIN = 5;      // 이미 알린 건이라도 3시간 새 5건 이상 쏟아지면 '확산' 한 번 더 알림

export interface CrisisAlertResult { alerted: number; spreading: number; repeats?: number; sports?: number; kakao?: string; head?: string; items?: CrisisItem[] }
export interface CrisisItem { text: string; url: string; spreading: boolean; escalation: boolean; volleyball: boolean }

async function ensureColumn() {
  await sql`ALTER TABLE news_monitoring ADD COLUMN IF NOT EXISTS alerted_at TIMESTAMPTZ`;
}

type Row = { id: string | number; title: string; article_section?: string | null; source_url: string; outlet_name: string | null; reporter_name: string | null; published_date: string; sentiment?: string; alerted_at?: string | null };
type Story = { at: number; words: string[] };

export async function runCrisisAlert(): Promise<CrisisAlertResult> {
  await ensureColumn();
  const claimed = (await sql`
    UPDATE news_monitoring SET alerted_at = NOW()
    WHERE alerted_at IS NULL AND sentiment = '부정'
      AND published_date >= NOW() - make_interval(hours => ${LOOKBACK_HOURS}::int)
    RETURNING id, title, source_url, outlet_name, reporter_name, published_date, article_section
  `) as Row[];
  if (claimed.length === 0) return { alerted: 0, spreading: 0 };
  const claimedIds = new Set(claimed.map((r) => String(r.id)));

  const asStory = (r: Row): Story => ({ at: new Date(r.published_date).getTime(), words: keywords(String(r.title || "")) });
  // 같은 건 판단용 최근 기사(논조 무관): 확산 수 세기 + 스포츠 건 판별 + 이미 알린 건 확인
  const recent = (await sql`
    SELECT id, title, source_url, outlet_name, published_date, article_section, sentiment, alerted_at
    FROM news_monitoring
    WHERE published_date >= NOW() - make_interval(hours => ${REPEAT_HOURS}::int)
  `) as Row[];
  const recentStories = recent.map((r) => ({ r, s: asStory(r) }));
  const spreadCut = Date.now() - SPREAD_HOURS * 3600000;
  const alertedBefore = recentStories.filter((x) => x.r.alerted_at && x.r.sentiment === "부정" && !claimedIds.has(String(x.r.id)) && !isSports(x.r));
  const escalated = await loadEscalated();

  // 새 부정 기사를 같은 건끼리 묶기
  const groups: { lead: Row; items: Row[]; spread: number; outlets: Set<string>; repeat: boolean; sports?: boolean }[] = [];
  let sports = 0;
  for (const r of claimed.sort((a, b) => +new Date(a.published_date) - +new Date(b.published_date))) {
    const s = asStory(r);
    const g = groups.find((x) => sameStory(asStory(x.lead), s));
    if (g) { g.items.push(r); continue; }
    const same = recentStories.filter((x) => sameStory(x.s, s));
    const sportsCtx = isSports(r) || same.some((x) => isSports(x.r));
    if (sportsCtx && !SPORTS_ISSUE.test(String(r.title || ""))) { sports++; continue; } // 경기 결과는 위기 아님
    const inWindow = same.filter((x) => x.s.at >= spreadCut);
    const outlets = new Set(inWindow.map((x) => outletName(x.r)));
    outlets.add(outletName(r));
    const repeat = alertedBefore.some((x) => sameStory(x.s, s));
    groups.push({ lead: r, items: [r], spread: Math.max(inWindow.length, 1), outlets, repeat, sports: sportsCtx });
  }

  // 이미 알린 건은 빼되, 3시간 새 5건 이상으로 번졌고 아직 확산 알림을 안 했으면 한 번 더
  const toSend = groups.filter((g) => {
    if (!g.repeat) return true;
    if (g.spread < ESCALATE_MIN) return false;
    const s = asStory(g.lead);
    if (escalated.some((e) => sameStory(e, s))) return false;
    escalated.push(s);
    return true;
  });
  const repeats = groups.length - toSend.length;
  await saveEscalated(escalated);
  if (toSend.length === 0) return { alerted: 0, spreading: 0, repeats, sports };
  const fresh = toSend.flatMap((g) => g.items);

  // 피클(폰 전달)용: 걸러진 알림 그대로 + 기사 링크. 매시간 수집 응답(키 보유자만)으로 나감
  const items = toSend.map((g) => {
    const tag = g.spread >= SPREAD_MIN ? `[확산 ${SPREAD_HOURS}시간 ${g.spread}건·${g.outlets.size}개 매체] ` : "";
    const who = [outletName(g.lead), g.lead.reporter_name].filter(Boolean).join(" ");
    const more = g.items.length > 1 ? ` 외 ${g.items.length - 1}건` : "";
    return {
      text: `${tag}${g.sports ? "[배구단] " : ""}${g.lead.title} (${who})${more}`,
      url: String(g.lead.source_url || ""),
      spreading: g.spread >= SPREAD_MIN,
      escalation: g.repeat,
      volleyball: !!g.sports,
    };
  });
  const lines = items.map((i) => i.text);
  const spreading = toSend.filter((g) => g.spread >= SPREAD_MIN).length;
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
  return { alerted: fresh.length, spreading, repeats, sports, kakao, head, items };
}

// 확산 재알림을 이미 보낸 건 (36시간 보관)
async function loadEscalated(): Promise<Story[]> {
  const rows = (await sql`SELECT value FROM site_config WHERE key = 'crisis_escalated'`.catch(() => [])) as { value: string }[];
  try {
    const list = JSON.parse(rows[0]?.value || "[]") as Story[];
    return list.filter((x) => x.at >= Date.now() - REPEAT_HOURS * 3600000);
  } catch { return []; }
}
async function saveEscalated(list: Story[]) {
  await sql`INSERT INTO site_config (key, value) VALUES ('crisis_escalated', ${JSON.stringify(list.slice(-50))})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`.catch(() => {});
}

function outletName(r: Row): string {
  return r.outlet_name || outletFromUrl(String(r.source_url || "")) || "기타";
}
