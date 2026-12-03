import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { generateText, REPORT_SAFETY_LINE, SAFETY_RULES } from "@/lib/gemini";
import { logEvent } from "@/lib/events";
import { reasonLabel } from "@/lib/rationale";
import { VERDICT_LABELS, type Verdict } from "@/lib/report/criteria";
import { computeHabitScore, MIN_ORDERS_FOR_SCORE, SCORE_MAX } from "@/lib/report/score";
import { loadReport } from "@/lib/report/store";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 보고서 조립(설계서 4절 5단계): 점수 · 손익은 코드, 머리 문단 한 개만 LLM.
 *
 * 🔴 LLM 에게는 코드가 계산한 값만 넘깁니다(app/api/ai/review 와 같은 꼴). 점수를
 * LLM 이 세거나 손익을 말로 풀게 하면 화면 숫자와 글의 숫자가 어긋날 수 있습니다.
 * 손익은 머리 문단에도 넣지 않습니다 — 점수와 따로 보여 주기로 한 이유(6절)와 같습니다.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const reportId = Number(id);
  if (!Number.isInteger(reportId)) {
    return NextResponse.json({ ok: false, message: "잘못된 요청입니다." }, { status: 400 });
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ ok: false, message: "로그인이 필요합니다." }, { status: 401 });
  }

  const view = await loadReport(supabase, user.id, reportId, false);
  if (!view) {
    return NextResponse.json({ ok: false, message: "보고서를 찾을 수 없습니다." }, { status: 404 });
  }

  const orders = view.items.map((i) => i.order);
  const habit = computeHabitScore(
    orders.map((o) => ({ side: o.side, reasonType: o.reasonType, reasonMemo: o.reasonMemo })),
  );

  const verdictCounts = new Map<Verdict, number>();
  for (const i of view.items) {
    if (i.verdict) verdictCounts.set(i.verdict, (verdictCounts.get(i.verdict) ?? 0) + 1);
  }
  const byType = new Map<string, number>();
  for (const o of orders) {
    const t = o.reasonType ?? "none";
    byType.set(t, (byType.get(t) ?? 0) + 1);
  }

  const scoreLine = habit.parts
    ? `투자 습관 점수: ${habit.score}점 / 100점
- 근거 메모를 남김: ${habit.parts.memo.score}/${SCORE_MAX.memo}점 (${habit.parts.memo.count}/${habit.parts.memo.total}건)
- "그냥 감" 이 적음: ${habit.parts.notGut.score}/${SCORE_MAX.notGut}점 ("그냥 감" 아닌 주문 ${habit.parts.notGut.count}/${habit.parts.notGut.total}건)
- 근거가 한쪽으로 몰리지 않음: ${habit.parts.spread.score}/${SCORE_MAX.spread}점 (근거 유형 ${habit.parts.spread.count}가지)
- 확인할 수 있는 근거를 댐: ${habit.parts.checkable.score}/${SCORE_MAX.checkable}점 (매수 ${habit.parts.checkable.total}건 중 ${habit.parts.checkable.count}건)`
    : `주문이 ${habit.orderCount}건이라 점수는 아직 없습니다(${MIN_ORDERS_FOR_SCORE}건부터).`;

  const distribution = [...byType.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([t, c]) => `${t === "none" ? "근거 없음" : reasonLabel(t)} ${c}건`)
    .join(", ");
  const verdictLine = [...verdictCounts.entries()]
    .map(([v, c]) => `${VERDICT_LABELS[v]} ${c}건`)
    .join(", ");

  const prompt = `당신은 모의투자 사용자의 기간 보고서 맨 위에 들어갈 짧은 문단을 쓰는 역할입니다.

${SAFETY_RULES}
${REPORT_SAFETY_LINE}
- 이것은 평가가 아니라 되비추기입니다. "잘했다/잘못했다" 라고 말하지 마십시오.
- 아래에 없는 숫자를 만들지 마십시오. 손익은 언급하지 마십시오.

기간: ${view.report.periodFrom} ~ ${view.report.periodTo}, 체결된 주문 ${orders.length}건
근거 유형 분포: ${distribution}
${scoreLine}
근거 확인 결과(근거로 든 사실이 이후 공시로 확인됐는지): ${verdictLine || "없음"}

다음 내용을 한국어 3~4문장으로 쓰십시오.
1) 점수 항목 가운데 가장 낮은 것을 짚으십시오(점수가 없으면 근거 유형 분포를 짚으십시오).
2) 근거 확인 결과를 한 문장으로 되비추십시오. 판단이 맞았다는 뜻으로 쓰지 마십시오.
3) 마지막 문장은 사용자가 스스로 생각해볼 질문 1개로 끝내십시오.
목록이나 제목 없이 문단 하나로만 쓰십시오.`;

  const result = await generateText(prompt, "report_headline");
  // 🔴 머리 문단이 실패해도 보고서는 완성합니다(점수 · 카드가 본 내용, 예외 2.7).
  const headline = result.ok ? result.text : null;

  const { error: updateErr } = await supabase
    .from("reports")
    .update({
      status: "done",
      habit_score: habit.score,
      score_parts: habit.parts,
      headline,
    })
    .eq("id", reportId);
  if (updateErr) console.error("[/api/report/assemble] 저장 실패", updateErr);

  await logEvent("report_assembled", "domain", {
    report_id: reportId,
    order_count: orders.length,
    habit_score: habit.score,
    headline_ok: result.ok,
  });

  const full = await loadReport(supabase, user.id, reportId, true);
  return NextResponse.json({ ok: true, ...full });
}
