import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { logEvent } from "@/lib/events";
import { criterionFor, type Verdict } from "@/lib/report/criteria";
import { addDays, kstDate } from "@/lib/report/dates";
import { mapLimit, ORDER_COLUMNS, type OrderRow } from "@/lib/report/store";
import { hasNewDisclosures } from "@/lib/report/tools";

export const dynamic = "force-dynamic";
// 지난 판정 다시 쓰기(8.2)에서 주문마다 DART 를 한 번씩 묻습니다.
export const maxDuration = 60;

const PERIOD_DAYS = new Set([7, 30, 90]);

type PrevItem = {
  order_id: number;
  verdict: Verdict | null;
  summary: string | null;
  evidence: unknown;
  tool_calls: number;
  checked_at: string;
};

/**
 * 보고서 만들기(설계서 4절 1단계). 기간 안 체결된 주문으로 보고서 행과 주문별 행을 만듭니다.
 *
 * 🔴 근거 확인(LLM)은 여기서 하지 않습니다. 주문마다 화면이 /api/report/item/:id 를
 * 하나씩 부릅니다 — 한 번에 다 돌리면 함수 시간 제한에 걸리고, 중간에 실패하면
 * 처음부터 다시 해야 하기 때문입니다.
 *
 * LLM 이 필요 없는 주문(gut · 저평가 · 매도 근거)과 다시 쓸 수 있는 지난 판정은
 * 여기서 바로 `done` 으로 만들어 화면이 부를 일을 줄입니다.
 */
export async function POST(request: Request) {
  let days = 30;
  try {
    const body = (await request.json()) as { days?: number };
    if (body.days !== undefined) days = Number(body.days);
  } catch {
    // 본문이 없으면 기본 30일입니다.
  }
  if (!PERIOD_DAYS.has(days)) {
    return NextResponse.json({ ok: false, message: "기간이 올바르지 않습니다." }, { status: 400 });
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ ok: false, message: "로그인이 필요합니다." }, { status: 401 });
  }

  const today = kstDate();
  const from = addDays(today, -(days - 1));

  // RLS의 "select own orders"가 본인 행만 돌려줍니다. 체결된(일부 체결 포함) 주문만 봅니다.
  const { data: orderData, error: orderErr } = await supabase
    .from("orders")
    .select(ORDER_COLUMNS)
    .gt("filled_qty", 0)
    .gte("created_at", `${from}T00:00:00+09:00`)
    .lte("created_at", `${today}T23:59:59.999+09:00`)
    .order("created_at", { ascending: true });
  if (orderErr) {
    console.error("[/api/report] 주문 조회 실패", orderErr);
    return NextResponse.json({ ok: false, message: "주문을 불러오지 못했습니다." }, { status: 502 });
  }
  const orders = (orderData ?? []) as unknown as OrderRow[];
  if (orders.length === 0) {
    return NextResponse.json({ ok: false, message: "이 기간에 체결된 주문이 없습니다." });
  }

  const { data: report, error: reportErr } = await supabase
    .from("reports")
    .insert({ user_id: user.id, period_from: from, period_to: today })
    .select("id")
    .single();
  if (reportErr || !report) {
    console.error("[/api/report] 보고서 행 생성 실패", reportErr);
    return NextResponse.json({ ok: false, message: "보고서를 만들지 못했습니다." }, { status: 502 });
  }

  const codes = [...new Set(orders.map((o) => o.stock_code))];
  const { data: stocks } = await supabase.from("stocks").select("stock_code, dart_corp_code").in("stock_code", codes);
  const corpByCode = new Map((stocks ?? []).map((s) => [s.stock_code as string, s.dart_corp_code as string | null]));

  // 같은 주문의 가장 최근 완료 판정(지난 보고서들)
  const { data: prevData } = await supabase
    .from("report_items")
    .select("order_id, verdict, summary, evidence, tool_calls, checked_at")
    .in("order_id", orders.map((o) => o.id))
    .eq("status", "done")
    .not("checked_at", "is", null)
    .order("checked_at", { ascending: false });
  const prevByOrder = new Map<number, PrevItem>();
  for (const p of (prevData ?? []) as PrevItem[]) if (!prevByOrder.has(p.order_id)) prevByOrder.set(p.order_id, p);

  const nowIso = new Date().toISOString();
  let reused = 0;

  const rows = await mapLimit(orders, 4, async (o) => {
    const side = o.side === "sell" ? "sell" : "buy";
    const reasonType = o.rationales?.[0]?.reason_type ?? null;
    const criterion = criterionFor(reasonType, side);
    const base = { report_id: report.id, order_id: o.id };

    if (!criterion.runAgent) {
      return {
        ...base,
        verdict: criterion.fixedVerdict,
        summary: criterion.fixedSummary,
        evidence: [],
        tool_calls: 0,
        checked_at: nowIso,
        status: "done",
      };
    }

    // 8.2 다시 쓰기: 확인됨 · 어긋남은 그대로, 아직 모름은 그 뒤 새 공시가 없을 때만 그대로.
    const prev = prevByOrder.get(o.id);
    const corpCode = corpByCode.get(o.stock_code) ?? null;
    if (prev) {
      let reuse = prev.verdict === "confirmed" || prev.verdict === "contradicted";
      if (!reuse && prev.verdict === "unknown" && corpCode) {
        const fresh = await hasNewDisclosures(corpCode, kstDate(prev.checked_at), today, reasonType === "earnings");
        reuse = fresh === false;
      }
      if (reuse) {
        reused++;
        return {
          ...base,
          verdict: prev.verdict,
          summary: prev.summary,
          evidence: prev.evidence ?? [],
          tool_calls: 0,
          checked_at: nowIso,
          status: "done",
        };
      }
    }
    // 🔴 여러 행을 한 번에 넣을 때 빠진 열은 기본값이 아니라 null 이 됩니다
    // (tool_calls not null 위반). 그래서 모든 열을 채워 넣습니다.
    return { ...base, verdict: null, summary: null, evidence: null, tool_calls: 0, checked_at: null, status: "pending" };
  });

  const { data: items, error: itemsErr } = await supabase
    .from("report_items")
    .insert(rows)
    .select("id, status")
    .order("id", { ascending: true });
  if (itemsErr) {
    console.error("[/api/report] 주문별 행 생성 실패", itemsErr);
    await supabase.from("reports").update({ status: "failed" }).eq("id", report.id);
    return NextResponse.json({ ok: false, message: "보고서를 만들지 못했습니다." }, { status: 502 });
  }

  await logEvent("report_created", "domain", {
    report_id: report.id,
    days,
    order_count: orders.length,
    reused,
  });

  return NextResponse.json({ ok: true, reportId: report.id, items: items ?? [] });
}
