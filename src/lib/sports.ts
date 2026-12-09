// 배구단(읏맨) 경기 기사 판별 — 부정 알림·챗봇·통계에서 "경기 결과"를 위기 기사와 구분하기 위함.
// 제목에 경기 용어·V리그 팀명이 있거나, 스포츠 매체·스포츠 섹션 기사면 스포츠로 봄.
// 금융 기사와 겹치는 말은 빼거나 앞뒤를 보고 거름: 감독(금융감독·감독당국), 선수금, 코트라, 신용점수 900점 등
const SPORTS = new RegExp([
  "배구|V-?리그|프로배구|세트스코어|득점|럭비|당구|PBA|LPBA|스포츠|구단|읏맨",
  "선수(?!금|수익|협)|(?<!하이)코트(?!라)", // "감독"은 금융감독·감독당국과 겹쳐서 뺌 (배구단 감독 기사는 배구·팀명으로 걸림)
  "연승|연패|완승|완패|진땀승|역전승|셧아웃|블로킹|공격수|세터|맹폭|외국인 선수",
  "우리카드|대한항공|삼성화재|한국전력|KB손해보험|현대건설|흥국생명|도로공사|GS칼텍스|IBK기업은행|정관장|페퍼저축은행",
].join("|"));
const SPORTS_OUTLET = /OSEN|스포츠|스포티비|SPOTV|엑스포츠|마이데일리|점프볼|더스파이크|STN|thesportstimes|sportsseoul|sportschosun|xportsnews|mydaily|spotvnews|osen\./i;

// 배구단도 우리 회사 일이므로 경기 결과가 아닌 논란·사건(폭행·징계·음주·경질 등)은 위기로 봄
export const SPORTS_ISSUE = /폭행|폭언|논란|징계|음주|비위|갑질|경질|사퇴|사과문|성희롱|성추행|도핑|승부조작|학폭|구설|고소|고발|소송|퇴출|물의|사건|사고|부상 은폐|임금 체불|해체|매각/;

export interface ArticleLike {
  title?: unknown; article_section?: unknown; outlet_name?: unknown; source_url?: unknown;
}

export function isSports(r: ArticleLike): boolean {
  return SPORTS.test(String(r.title || "")) ||
    /스포츠|sports/i.test(String(r.article_section || "")) ||
    SPORTS_OUTLET.test(`${r.outlet_name || ""} ${r.source_url || ""}`);
}

/** 스포츠 기사 중 경기 결과 등(논란·사건 아님) — 위기/부정 집계에서 뺄 대상 */
export function isSportsResult(r: ArticleLike): boolean {
  return isSports(r) && !SPORTS_ISSUE.test(String(r.title || ""));
}
