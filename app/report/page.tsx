import { createClient } from "@/lib/supabase/server";
import { AppHeader } from "@/components/AppHeader";
import { ReportBuilder } from "@/components/ReportBuilder";

export const dynamic = "force-dynamic";

/**
 * 투자 습관 점수 · 근거 확인 보고서(설계서 7절).
 *
 * 화면 틀만 서버에서 그리고, 보고서 만들기 · 주문별 확인은 클라이언트가 하나씩
 * 부릅니다(주문 하나 = 요청 하나, 4절 2단계).
 */
export default async function ReportPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // 가장 최근 보고서가 있으면 들어오자마자 보여 줍니다. RLS 가 본인 것만 돌려줍니다.
  let latestId: number | null = null;
  if (user) {
    const { data } = await supabase
      .from("reports")
      .select("id")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    latestId = (data?.id as number | undefined) ?? null;
  }

  return (
    <>
      <AppHeader current="/report" />
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-5 px-5 py-6 sm:px-8 sm:py-8">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">투자 습관 보고서</h1>
          <p className="mt-1 text-sm text-neutral-500">
            기간 안 주문의 근거 기록 습관을 점수로 보고, 근거로 든 사실이 이후 공시로 확인됐는지 맞춰 봅니다.
          </p>
        </div>

        {!user ? (
          <div className="rounded-xl border border-neutral-200 bg-white p-8 text-center">
            <p className="text-sm text-neutral-600">보고서를 보려면 로그인이 필요합니다.</p>
            <p className="mt-1 text-sm text-neutral-500">오른쪽 위의 [로그인] 버튼을 눌러주세요.</p>
          </div>
        ) : (
          <ReportBuilder initialReportId={latestId} />
        )}

        <p className="text-xs text-neutral-400">
          AI 는 근거로 든 사실이 이후 확인됐는지만 봅니다. 투자 결정이 옳았는지는 평가하지 않습니다.
        </p>
      </main>
    </>
  );
}
