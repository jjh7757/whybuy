import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { logEvent } from "@/lib/events";
import { checkOrder } from "@/lib/report/agent";
import { kstDate } from "@/lib/report/dates";
import { ITEM_COLUMNS, toItemView } from "@/lib/report/store";

export const dynamic = "force-dynamic";
// 🔴 Gemini 8초 끊기 안에서 고리를 여러 번(도구 최대 4번 + 답) 돌 수 있게 넉넉히 둡니다.
export const maxDuration = 60;

/**
 * 주문 하나의 근거 확인(설계서 4절 2 ~ 4단계). 화면이 주문마다 하나씩 부릅니다.
 *
 * 이미 `done` 이면 다시 돌리지 않고 그대로 돌려줍니다. `?force=1` 이면 다시 확인합니다
 * (화면의 [다시 확인] 버튼 — 실패했던 주문을 이어 할 때).
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const itemId = Number(id);
  if (!Number.isInteger(itemId)) {
    return NextResponse.json({ ok: false, message: "잘못된 요청입니다." }, { status: 400 });
  }
  const force = new URL(request.url).searchParams.get("force") === "1";

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ ok: false, message: "로그인이 필요합니다." }, { status: 401 });
  }

  // RLS "select own report_items" 가 남의 보고서 행을 걸러 줍니다.
  const { data: row } = await supabase.from("report_items").select(ITEM_COLUMNS).eq("id", itemId).maybeSingle();
  const view = row ? toItemView(row as unknown as Parameters<typeof toItemView>[0]) : null;
  if (!row || !view) {
    return NextResponse.json({ ok: false, message: "보고서 항목을 찾을 수 없습니다." }, { status: 404 });
  }
  if (view.status === "done" && !force) {
    return NextResponse.json({ ok: true, item: view });
  }

  const { data: stock } = await supabase
    .from("stocks")
    .select("dart_corp_code")
    .eq("stock_code", view.order.stockCode)
    .maybeSingle();

  const result = await checkOrder({
    stockCode: view.order.stockCode,
    stockName: view.order.stockName,
    corpCode: (stock?.dart_corp_code as string | null) ?? null,
    orderDate: view.order.date,
    asOf: kstDate(),
    reasonType: view.order.reasonType,
    reasonMemo: view.order.reasonMemo,
    side: view.order.side,
  });

  const checkedAt = new Date().toISOString();
  const evidence = result.evidence.map((e) => ({
    source_id: e.source_id,
    url: e.url,
    quote: e.quote,
    title: e.title,
    fact: e.fact,
  }));
  const { error: updateErr } = await supabase
    .from("report_items")
    .update({
      verdict: result.verdict,
      summary: result.summary,
      evidence,
      tool_calls: result.toolCalls,
      checked_at: checkedAt,
      status: result.status,
    })
    .eq("id", itemId);
  if (updateErr) console.error("[/api/report/item] 저장 실패", updateErr);

  // 🔴 측정용(8.3): 비용 · 시간 숫자는 구현 뒤 잰 값만 적기로 했으므로 매번 남깁니다.
  await logEvent(
    "report_item_checked",
    "operation",
    {
      report_item_id: itemId,
      reason_type: view.order.reasonType,
      verdict: result.verdict,
      status: result.status,
      tool_calls: result.toolCalls,
      llm_calls: result.llmCalls,
      read_calls: result.readCalls,
      dropped_quotes: result.droppedQuotes,
      ms: result.ms,
      fabricated: result.fabricated,
      tools_used: result.toolsUsed,
      error: result.error ?? null,
    },
    view.order.id,
  );

  return NextResponse.json({
    ok: true,
    item: {
      ...view,
      status: result.status,
      verdict: result.verdict,
      summary: result.summary,
      evidence,
      toolCalls: result.toolCalls,
      checkedAt,
    },
  });
}
