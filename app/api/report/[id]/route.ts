import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { loadReport } from "@/lib/report/store";

export const dynamic = "force-dynamic";
// 손익 · 지금 PER/PBR 을 KIS 로 붙이느라 시세 조회가 여러 번 들 수 있습니다.
export const maxDuration = 60;

/** 보고서 한 건(화면 꼴). 손익은 저장하지 않으므로 열 때마다 계산합니다. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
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

  const view = await loadReport(supabase, user.id, reportId, true);
  if (!view) {
    return NextResponse.json({ ok: false, message: "보고서를 찾을 수 없습니다." }, { status: 404 });
  }
  return NextResponse.json({ ok: true, ...view });
}
