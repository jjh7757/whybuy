/**
 * 근거 유형별 확인 방법(설계서 5.2 · 5.2.1)입니다.
 *
 * 🔴 어떤 도구를 열지, 에이전트를 부를지는 **코드가** 정합니다(5.4절 첫 줄).
 * LLM 에게 "이 근거는 확인할 수 있나" 부터 맡기면 `gut` 에도 그럴듯한 판정을
 * 지어낼 수 있고, 호출 수도 근거 유형마다 들쭉날쭉해집니다.
 */

export type Verdict = "confirmed" | "contradicted" | "unknown" | "not_checkable";

export const VERDICTS: readonly Verdict[] = [
  "confirmed",
  "contradicted",
  "unknown",
  "not_checkable",
];

export const VERDICT_LABELS: Record<Verdict, string> = {
  confirmed: "확인됨",
  contradicted: "어긋남",
  unknown: "아직 모름",
  not_checkable: "대조 대상 없음",
};

export type ToolName = "list_disclosures" | "get_financials" | "get_dividend" | "read_disclosure";

export type Criterion = {
  /** false 면 에이전트(LLM)를 부르지 않습니다. 호출 0. */
  runAgent: boolean;
  /** 에이전트에게 열어 줄 도구(앞에 둔 것이 "먼저 볼 도구") */
  tools: ToolName[];
  /** runAgent=false 일 때 저장할 판정. 매도 근거는 판정하지 않으므로 null. */
  fixedVerdict: Verdict | null;
  /** runAgent=false 일 때 카드에 쓰는 한 줄 */
  fixedSummary: string;
  /** 저평가: 판정 대신 매수 때 · 지금 PER · PBR 을 나란히 보여 줌(10절 결정 2) */
  showRatios: boolean;
};

/** 에이전트가 판정하는 유형(점수 6절의 "확인할 수 있는 근거" 와 같은 목록) */
export const CHECKABLE_BUY_TYPES = ["earnings", "dividend", "industry", "news"] as const;

// 13.3 표. read_disclosure 는 목록에서 본 공시 하나의 본문을 여는 도구라 모든 유형에 엽니다.
const AGENT: Record<string, ToolName[]> = {
  earnings: ["get_financials", "list_disclosures", "read_disclosure"],
  dividend: ["get_dividend", "list_disclosures", "read_disclosure"],
  // 뉴스 기사는 증거로 쓰지 않고 공시만 봅니다(10절 결정 4).
  industry: ["list_disclosures", "read_disclosure"],
  news: ["list_disclosures", "read_disclosure"],
};

const NO_AGENT = (fixedVerdict: Verdict | null, fixedSummary: string, showRatios = false): Criterion => ({
  runAgent: false,
  tools: [],
  fixedVerdict,
  fixedSummary,
  showRatios,
});

/**
 * 주문 하나의 확인 방법을 돌려줍니다.
 *
 * - 매도 근거(`stop_loss` 등, 매도 `gut` 포함)는 판정하지 않습니다(5.2 표 마지막 줄).
 * - 매수 `gut` · `undervalued` 는 `not_checkable`, LLM 호출 0.
 * - 모르는 유형은 대조할 사실이 없다고 보고 `not_checkable` 로 둡니다.
 */
export function criterionFor(reasonType: string | null | undefined, side: "buy" | "sell" = "buy"): Criterion {
  if (side === "sell") {
    return NO_AGENT(null, "매도 근거는 판정하지 않습니다. 같은 종목의 매수 근거와 나란히 봅니다.");
  }
  if (reasonType && AGENT[reasonType]) {
    return { runAgent: true, tools: AGENT[reasonType], fixedVerdict: null, fixedSummary: "", showRatios: false };
  }
  if (reasonType === "undervalued") {
    return NO_AGENT(
      "not_checkable",
      "무엇이 저평가인지는 정답이 없어 판정하지 않습니다. 매수 때와 지금의 PER · PBR 을 나란히 봅니다.",
      true,
    );
  }
  if (reasonType === "gut") {
    return NO_AGENT("not_checkable", "\"그냥 감\" 은 이후 사실과 맞춰 볼 대상이 없습니다.");
  }
  return NO_AGENT("not_checkable", "근거 유형이 없어 맞춰 볼 대상이 없습니다.");
}

/**
 * 판정 기준표(설계서 5.2.1)를 프롬프트에 그대로 넣는 글입니다.
 *
 * 🔴 정답 세트를 만드는 쪽도 같은 표를 씁니다. 표 내용을 바꾸면 정답과 기준이
 * 어긋나므로, 바꿀 때는 설계서와 정답 세트를 같이 고쳐야 합니다(9절 4).
 */
export const CRITERIA_TABLE = `확인 구간은 매수일 다음 날 ~ 기준일입니다. 구간 밖 공시는 보지 않습니다.

| 근거 유형 | confirmed | contradicted | unknown |
|---|---|---|---|
| earnings(실적이 좋아짐) | 구간 안 첫 실적(분기 · 반기 · 사업보고서 또는 잠정실적 공시)의 영업이익이 전년 같은 기간보다 늘었음. 메모가 다른 지표(예: 매출)를 콕 집었으면 그 지표로 봄 | 같은 실적에서 그 지표가 줄었음 | 구간 안에 실적이 아직 안 나옴 |
| dividend(배당을 기대) | 구간 안 배당결정 공시의 주당 배당금이 직전 같은 종류(결산 · 분기 · 중간) 배당 이상 | 줄었거나, 배당을 정할 때가 지났는데 무배당으로 정함 | 구간 안에 배당을 정할 때가 아직 안 옴 |
| industry(업황) · news(뉴스나 이슈) | 메모에 적은 구체적 사실(수주 · 계약 · 증설 · 인허가 등)이 구간 안 공시로 확인됨 | 반대되는 공시(계약 해지 · 정정으로 규모 축소 · 중단 등) | 메모가 막연하거나 관련 공시가 없음 |

애매하면 unknown 입니다(근거 없이 confirmed · contradicted 를 주지 않음).`;
