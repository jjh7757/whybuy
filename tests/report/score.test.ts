import { describe, expect, it } from "vitest";
import { computeHabitScore, computePnl, normalizedEntropy, type ScoreOrder } from "@/lib/report/score";

const buy = (reasonType: string | null, reasonMemo: string | null = null): ScoreOrder => ({
  side: "buy",
  reasonType,
  reasonMemo,
});

describe("computeHabitScore", () => {
  it("주문이 5건 미만이면 점수를 내지 않는다", () => {
    const r = computeHabitScore([buy("earnings", "실적"), buy("gut"), buy("news", "수주"), buy("dividend")]);
    expect(r.score).toBeNull();
    expect(r.parts).toBeNull();
    expect(r.orderCount).toBe(4);
  });

  it("모두 다른 확인 가능 유형 + 메모면 만점", () => {
    const r = computeHabitScore([
      buy("earnings", "영업이익 개선"),
      buy("dividend", "배당 유지"),
      buy("industry", "증설"),
      buy("news", "수주 공시"),
      { side: "sell", reasonType: "take_profit", reasonMemo: "목표 수익" },
    ]);
    expect(r.score).toBe(100);
    expect(r.parts!.memo.score).toBe(30);
    expect(r.parts!.notGut.score).toBe(25);
    expect(r.parts!.spread.score).toBe(20);
    // 확인 가능 항목은 매수 4건이 분모(매도 제외)
    expect(r.parts!.checkable).toMatchObject({ score: 25, count: 4, total: 4 });
  });

  it("전부 그냥 감 · 메모 없음이면 0점", () => {
    const r = computeHabitScore(Array.from({ length: 5 }, () => buy("gut")));
    expect(r.score).toBe(0);
    expect(r.parts!.spread.ratio).toBe(0);
  });

  it("항목별 배점 30/25/20/25 를 비율대로 나눈다", () => {
    const r = computeHabitScore([
      buy("earnings", "영업이익"),
      buy("earnings"),
      buy("gut"),
      buy("undervalued", "PER 낮음"),
      buy("news", ""),
    ]);
    // 메모 2/5 → 12, 그냥 감 아님 4/5 → 20, 확인 가능 + 메모 1/5 → 5
    expect(r.parts!.memo.score).toBe(12);
    expect(r.parts!.notGut.score).toBe(20);
    expect(r.parts!.checkable.score).toBe(5);
    expect(r.score).toBe(Math.round(12 + 20 + 5 + r.parts!.spread.score));
  });
});

describe("normalizedEntropy", () => {
  it("한 유형뿐이면 0, 주문 수만큼 모두 다르면 1", () => {
    expect(normalizedEntropy(["gut", "gut", "gut"])).toBe(0);
    expect(normalizedEntropy(["a", "b", "c", "d", "e"])).toBeCloseTo(1);
    expect(normalizedEntropy([])).toBe(0);
  });

  it("치우치면 1 보다 작다", () => {
    const v = normalizedEntropy(["a", "a", "a", "a", "b"]);
    expect(v).toBeGreaterThan(0);
    expect(v).toBeLessThan(0.5);
  });
});

describe("computePnl", () => {
  it("실현 손익은 기간 안 매도만, 평단가는 매수 전체 가중평균(portfolio 규칙)", () => {
    const r = computePnl({
      fills: [
        { stockCode: "A", stockName: "가", side: "buy", filledQty: 10, filledPrice: 1000, date: "2026-11-01" },
        { stockCode: "A", stockName: "가", side: "buy", filledQty: 10, filledPrice: 2000, date: "2026-11-02" },
        { stockCode: "A", stockName: "가", side: "sell", filledQty: 5, filledPrice: 2000, date: "2026-11-10" },
        // 기간 밖 매도는 세지 않음
        { stockCode: "A", stockName: "가", side: "sell", filledQty: 5, filledPrice: 3000, date: "2026-10-01" },
      ],
      holdings: [{ stockCode: "A", stockName: "가", qty: 10, avgOrderPrice: 1500 }],
      prices: { A: 1400 },
      from: "2026-11-01",
      to: "2026-11-30",
    });
    expect(r.realized).toBe(2500); // (2000 − 1500) × 5
    expect(r.realizedSells).toBe(1);
    expect(r.unrealized).toBe(-1000); // (1400 − 1500) × 10
  });

  it("현재가를 못 받은 종목은 평가에서 빼고 이름을 남긴다", () => {
    const r = computePnl({
      fills: [],
      holdings: [{ stockCode: "B", stockName: "나", qty: 1, avgOrderPrice: 100 }],
      prices: { B: null },
      from: "2026-11-01",
      to: "2026-11-30",
    });
    expect(r.unrealized).toBeNull();
    expect(r.unpriced).toEqual(["나"]);
  });
});
