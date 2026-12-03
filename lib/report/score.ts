import { BUY_REASON_TYPES, SELL_REASON_TYPES } from "@/lib/rationale";
import { CHECKABLE_BUY_TYPES } from "@/lib/report/criteria";

/**
 * 투자 습관 점수(설계서 6절) — 모두 코드로 계산하는 순수 함수입니다.
 *
 * 🔴 판정 결과(확인됨 · 어긋남)와 손익은 점수에 넣지 않습니다(10절 결정 1).
 * 둘 다 결과에 가까워 운이 섞이고, 손익 점수는 "근거 없이 샀는데 올랐다" 를
 * 높게 쳐서 근거를 남기게 하려는 서비스 목적과 반대로 갑니다. 그래서 점수는
 * 에이전트 결과를 기다리지 않고 주문 기록만으로 바로 나옵니다.
 */

export const MIN_ORDERS_FOR_SCORE = 5;

export const SCORE_MAX = { memo: 30, notGut: 25, spread: 20, checkable: 25 } as const;

export type ScoreOrder = {
  side: "buy" | "sell";
  reasonType: string | null;
  reasonMemo: string | null;
};

export type ScorePart = {
  /** 받은 점수(소수 첫째 자리) */
  score: number;
  max: number;
  /** 0 ~ 1 비율(고르기는 정규화 엔트로피) */
  ratio: number;
  /** 화면 설명용 "3/5건" 같은 실수 */
  count: number;
  total: number;
};

export type ScoreParts = {
  memo: ScorePart;
  notGut: ScorePart;
  spread: ScorePart;
  checkable: ScorePart;
};

export type HabitScore =
  | { score: number; parts: ScoreParts; orderCount: number }
  | { score: null; parts: null; orderCount: number };

const round1 = (n: number) => Math.round(n * 10) / 10;
const hasMemo = (o: ScoreOrder) => Boolean(o.reasonMemo?.trim());

/** 고를 수 있는 근거 유형 수(매수 6 + 매도 5, `gut` 은 양쪽 공통이라 한 번) */
const REASON_TYPE_COUNT = new Set([...BUY_REASON_TYPES, ...SELL_REASON_TYPES].map((r) => r.value)).size;

/**
 * 근거 유형 분포의 고르기(정규화 엔트로피, 0 ~ 1).
 *
 * H = −Σ p·ln p 를 ln K 로 나눕니다. 🔴 K 는 "이 주문 수로 나올 수 있는 최대 유형 수"
 * = min(근거 있는 주문 수, 고를 수 있는 유형 수) 입니다. 유형 전체 수(10)로만 나누면
 * 5건을 모두 다른 유형으로 골라도 1 에 못 미쳐, 적게 주문한 사람이 늘 깎입니다.
 * 근거가 없는 주문은 분포에서 뺍니다(메모 · gut 항목이 따로 봄).
 */
export function normalizedEntropy(types: string[]): number {
  const n = types.length;
  const k = Math.min(n, REASON_TYPE_COUNT);
  if (k <= 1) return 0;
  const counts = new Map<string, number>();
  for (const t of types) counts.set(t, (counts.get(t) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / n;
    h -= p * Math.log(p);
  }
  return Math.min(1, h / Math.log(k));
}

const part = (max: number, count: number, total: number, ratio = total > 0 ? count / total : 0): ScorePart => ({
  score: round1(ratio * max),
  max,
  ratio: Math.round(ratio * 1000) / 1000,
  count,
  total,
});

/**
 * 주문 목록으로 습관 점수를 냅니다. 5건 미만이면 `score: null`
 * (적은 표본으로 점수가 크게 흔들리므로 "주문 5건부터 점수가 나옵니다" 로 둠).
 */
export function computeHabitScore(orders: ScoreOrder[]): HabitScore {
  const total = orders.length;
  if (total < MIN_ORDERS_FOR_SCORE) return { score: null, parts: null, orderCount: total };

  const memoCount = orders.filter(hasMemo).length;
  const gutCount = orders.filter((o) => o.reasonType === "gut").length;
  const typed = orders.map((o) => o.reasonType).filter((t): t is string => Boolean(t));
  const buys = orders.filter((o) => o.side === "buy");
  const checkableTypes = new Set<string>(CHECKABLE_BUY_TYPES);
  const checkableCount = buys.filter((o) => o.reasonType && checkableTypes.has(o.reasonType) && hasMemo(o)).length;

  const parts: ScoreParts = {
    memo: part(SCORE_MAX.memo, memoCount, total),
    notGut: part(SCORE_MAX.notGut, total - gutCount, total),
    spread: part(SCORE_MAX.spread, new Set(typed).size, typed.length, normalizedEntropy(typed)),
    checkable: part(SCORE_MAX.checkable, checkableCount, buys.length),
  };
  const score = Math.round(parts.memo.score + parts.notGut.score + parts.spread.score + parts.checkable.score);
  return { score, parts, orderCount: total };
}

// ─── 손익(점수와 따로) ──────────────────────────────────────────────

export type PnlFill = {
  stockCode: string;
  stockName: string;
  side: "buy" | "sell";
  filledQty: number;
  filledPrice: number;
  /** 한국 날짜 YYYY-MM-DD */
  date: string;
};

export type PnlHolding = { stockCode: string; stockName: string; qty: number; avgOrderPrice: number };

export type PnlSummary = {
  /** 기간 안 매도 체결의 실현 손익 */
  realized: number;
  realizedSells: number;
  /** 지금 보유분의 평가 손익. 현재가를 하나도 못 받으면 null */
  unrealized: number | null;
  /** 현재가를 못 받아 평가에서 뺀 종목 */
  unpriced: string[];
};

/**
 * 실현 · 평가 손익을 따로 계산합니다(점수에 섞지 않음, 6절).
 *
 * 🔴 평단가는 lib/portfolio.ts 와 같은 규칙입니다 — 매수 체결분 전체의 가중평균이고
 * 매도해도 바뀌지 않습니다. 보유 종목(`holdings`)은 `getMyPortfolio` 결과를 그대로
 * 받고, 실현 손익만 같은 평단가로 여기서 셉니다. 규칙이 두 곳에서 갈라지면 계좌
 * 화면과 보고서의 손익이 어긋납니다.
 */
export function computePnl(input: {
  fills: PnlFill[];
  holdings: PnlHolding[];
  prices: Record<string, number | null>;
  from: string;
  to: string;
}): PnlSummary {
  const buy = new Map<string, { qty: number; amount: number }>();
  for (const f of input.fills) {
    if (f.side !== "buy" || f.filledQty <= 0) continue;
    const acc = buy.get(f.stockCode) ?? { qty: 0, amount: 0 };
    acc.qty += f.filledQty;
    acc.amount += f.filledQty * f.filledPrice;
    buy.set(f.stockCode, acc);
  }

  let realized = 0;
  let realizedSells = 0;
  for (const f of input.fills) {
    if (f.side !== "sell" || f.filledQty <= 0 || f.date < input.from || f.date > input.to) continue;
    const acc = buy.get(f.stockCode);
    if (!acc || acc.qty === 0) continue;
    realized += (f.filledPrice - acc.amount / acc.qty) * f.filledQty;
    realizedSells++;
  }

  let unrealized: number | null = null;
  const unpriced: string[] = [];
  for (const h of input.holdings) {
    const price = input.prices[h.stockCode];
    if (price === null || price === undefined) {
      unpriced.push(h.stockName);
      continue;
    }
    unrealized = (unrealized ?? 0) + (price - h.avgOrderPrice) * h.qty;
  }
  if (input.holdings.length === 0) unrealized = 0;

  return { realized: Math.round(realized), realizedSells, unrealized: unrealized === null ? null : Math.round(unrealized), unpriced };
}
