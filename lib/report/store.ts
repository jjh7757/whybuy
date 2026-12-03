import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getQuote, getQuotes } from "@/lib/kis";
import { getMyPortfolio } from "@/lib/portfolio";
import { criterionFor, type Verdict } from "@/lib/report/criteria";
import { kstDate } from "@/lib/report/dates";
import { computePnl, type PnlFill, type PnlSummary, type ScoreParts } from "@/lib/report/score";
import type { ReportEvidence, ReportItemView, ReportView } from "@/lib/report/types";

/**
 * 보고서 행을 읽어 화면 꼴(ReportView)로 바꿉니다. 라우트 셋이 같이 씁니다.
 *
 * 🔴 모든 조회는 로그인 세션 클라이언트로 합니다. RLS "본인 행만" 이 남의 보고서를
 * 걸러 주므로, 여기서 user_id 를 다시 거르지 않습니다(신원 판정은 DB 한 곳에서만 —
 * app/journal/page.tsx 와 같은 원칙).
 */

export type OrderRow = {
  id: number;
  stock_code: string;
  stock_name: string;
  side: string;
  qty: number;
  filled_qty: number;
  filled_price: number | null;
  expected_price: number;
  created_at: string;
  per_at_order: number | null;
  pbr_at_order: number | null;
  rationales: Array<{ reason_type: string; reason_memo: string | null }>;
};

export const ORDER_COLUMNS =
  "id, stock_code, stock_name, side, qty, filled_qty, filled_price, expected_price, created_at, per_at_order, pbr_at_order, rationales(reason_type, reason_memo)";

type ItemRow = {
  id: number;
  report_id: number;
  order_id: number;
  verdict: Verdict | null;
  summary: string | null;
  evidence: ReportEvidence[] | null;
  tool_calls: number;
  checked_at: string | null;
  status: "pending" | "done" | "failed";
  orders: OrderRow | null;
};

export const ITEM_COLUMNS = `id, report_id, order_id, verdict, summary, evidence, tool_calls, checked_at, status, orders(${ORDER_COLUMNS})`;

type ReportRow = {
  id: number;
  period_from: string;
  period_to: string;
  status: "running" | "done" | "failed";
  habit_score: number | null;
  score_parts: ScoreParts | null;
  headline: string | null;
  created_at: string;
};

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export function toItemView(row: ItemRow): ReportItemView | null {
  const o = row.orders;
  if (!o) return null;
  const side = o.side === "sell" ? "sell" : "buy";
  const reasonType = o.rationales?.[0]?.reason_type ?? null;
  return {
    id: row.id,
    status: row.status,
    verdict: row.verdict,
    summary: row.summary,
    evidence: row.evidence ?? [],
    toolCalls: row.tool_calls,
    checkedAt: row.checked_at,
    order: {
      id: o.id,
      stockCode: o.stock_code,
      stockName: o.stock_name,
      side,
      qty: o.filled_qty || o.qty,
      price: o.filled_price ?? o.expected_price ?? null,
      date: kstDate(o.created_at),
      reasonType,
      reasonMemo: o.rationales?.[0]?.reason_memo ?? null,
      perAtOrder: num(o.per_at_order),
      pbrAtOrder: num(o.pbr_at_order),
    },
    showRatios: criterionFor(reasonType, side).showRatios,
    ratiosNow: null,
  };
}

/** 실현 · 평가 손익(점수와 따로). KIS 가 실패해도 보고서는 보여야 하므로 null 로 둡니다. */
async function livePnl(supabase: SupabaseClient, userId: string, from: string, to: string): Promise<PnlSummary | null> {
  try {
    const portfolio = await getMyPortfolio(supabase, userId);
    const { data } = await supabase
      .from("orders")
      .select("stock_code, stock_name, side, filled_qty, filled_price, created_at")
      .gt("filled_qty", 0);
    const fills: PnlFill[] = (data ?? []).map((r) => ({
      stockCode: r.stock_code,
      stockName: r.stock_name,
      side: r.side === "sell" ? "sell" : "buy",
      filledQty: r.filled_qty,
      filledPrice: r.filled_price ?? 0,
      date: kstDate(r.created_at),
    }));
    const { prices } = portfolio.holdings.length
      ? await getQuotes(portfolio.holdings.map((h) => h.stockCode))
      : { prices: {} };
    return computePnl({ fills, holdings: portfolio.holdings, prices, from, to });
  } catch (err) {
    console.error("[report] 손익 계산 실패", err);
    return null;
  }
}

/** 저평가 근거 종목의 지금 PER · PBR. 종목마다 따로 실패할 수 있습니다. */
async function liveRatios(codes: string[]): Promise<Record<string, { per: number | null; pbr: number | null }>> {
  const out: Record<string, { per: number | null; pbr: number | null }> = {};
  for (const code of codes) {
    try {
      const q = await getQuote(code);
      out[code] = { per: q.per, pbr: q.pbr };
    } catch {
      // 지금 값을 못 받으면 화면에 "—" 로 둡니다.
    }
  }
  return out;
}

/**
 * 보고서 한 건을 읽습니다. `live` 면 손익 · 지금 PER/PBR 을 KIS 로 붙입니다
 * (실시간 값은 저장하지 않는다는 원칙 — 데이터 구조 문서 8절).
 */
export async function loadReport(
  supabase: SupabaseClient,
  userId: string,
  reportId: number,
  live: boolean,
): Promise<ReportView | null> {
  const { data: report } = await supabase
    .from("reports")
    .select("id, period_from, period_to, status, habit_score, score_parts, headline, created_at")
    .eq("id", reportId)
    .maybeSingle();
  if (!report) return null;
  const r = report as ReportRow;

  const { data: rows } = await supabase
    .from("report_items")
    .select(ITEM_COLUMNS)
    .eq("report_id", reportId)
    .order("id", { ascending: true });
  const items = ((rows ?? []) as unknown as ItemRow[])
    .map(toItemView)
    .filter((v): v is ReportItemView => v !== null);

  let pnl: PnlSummary | null = null;
  if (live) {
    const ratioCodes = [...new Set(items.filter((i) => i.showRatios).map((i) => i.order.stockCode))];
    const [p, ratios] = await Promise.all([
      livePnl(supabase, userId, r.period_from, r.period_to),
      liveRatios(ratioCodes),
    ]);
    pnl = p;
    for (const i of items) if (i.showRatios) i.ratiosNow = ratios[i.order.stockCode] ?? null;
  }

  return {
    report: {
      id: r.id,
      periodFrom: r.period_from,
      periodTo: r.period_to,
      status: r.status,
      habitScore: r.habit_score,
      scoreParts: r.score_parts,
      headline: r.headline,
      createdAt: r.created_at,
    },
    items,
    pnl,
  };
}

/** 작업을 n 개씩 나눠 돌립니다(DART 를 한꺼번에 수십 번 두드리지 않게). */
export async function mapLimit<T, R>(list: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  return out;
}
