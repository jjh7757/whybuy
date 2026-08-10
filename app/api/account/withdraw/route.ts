import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getQuote, placeSellOrder, cancelOrder } from "@/lib/kis";
import { isMarketOpen } from "@/lib/market";
import { logEvent } from "@/lib/events";
import { getMyPortfolio } from "@/lib/portfolio";

export const dynamic = "force-dynamic";

/**
 * 회원 탈퇴: 대기중인 주문을 전부 취소하고 보유 종목을 전량 시장가로 매도한 뒤,
 * 이 서비스의 데이터와 로그인 계정을 삭제합니다.
 *
 * 🔴 가상 예산만 지우고 실제 보유 종목을 그대로 두면, 그 종목은 아무도 추적하지
 * 않는 채 공유 모의계좌에 남아 다른 사용자가 쓸 수 있는 실제 예수금·한도를
 * 영구히 갉아먹습니다. 이 기능의 목적은 그 실제 자원을 회수하는 것입니다.
 */
export async function POST() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ ok: false, message: "로그인이 필요합니다." }, { status: 401 });
  }

  let holdings, pendingOrders;
  try {
    ({ holdings, pendingOrders } = await getMyPortfolio(supabase, user.id));
  } catch (err) {
    console.error("[/api/account/withdraw] 계좌 조회 실패", err);
    return NextResponse.json(
      { ok: false, message: "계좌 정보를 확인하지 못했습니다." },
      { status: 502 },
    );
  }

  // 보유 종목이 있으면 시장가 매도가 필요해 장 시간이어야 합니다. 대기중인
  // 지정가 주문만 있거나 아무것도 없으면 시간과 무관하게 탈퇴할 수 있습니다.
  if (holdings.length > 0 && !isMarketOpen()) {
    return NextResponse.json({
      ok: false,
      code: "market_closed",
      message:
        "보유한 종목을 정리하려면 장 운영시간(평일 09:00~15:30)이어야 합니다. 그 시간에 다시 시도해주세요.",
    });
  }

  // 1. 대기중인 지정가 주문을 전부 취소합니다 — 매도 대기 물량을 남겨두면
  //    바로 다음 단계에서 시장가로 전량 매도할 때 실제 보유수량과 충돌합니다.
  for (const o of pendingOrders) {
    const remainingQty = o.qty - o.filledQty;
    try {
      await cancelOrder(o.orderNo, o.krxFwdgOrdOrgno, remainingQty);
    } catch (err) {
      console.error("[/api/account/withdraw] 대기 주문 취소 실패", o.id, err);
      return NextResponse.json({
        ok: false,
        code: "cancel_failed",
        message: "대기중인 주문을 정리하지 못했습니다. 잠시 후 다시 시도해주세요.",
      });
    }
    await supabase
      .from("orders")
      .update({ status: "cancelled", updated_at: new Date().toISOString() })
      .eq("id", o.id);
  }

  // 2. 보유 종목을 전량 시장가로 매도합니다. 성공한 종목은 그 자리에서 바로
  //    매도 주문 행을 기록해둡니다 — 중간에 실패해 재시도할 때, 이미 판 종목을
  //    또 팔려고 시도하지 않게 하기 위함입니다(재시도는 항상 안전합니다).
  for (const h of holdings) {
    let price: number;
    try {
      price = (await getQuote(h.stockCode)).price;
    } catch {
      price = h.avgOrderPrice;
    }

    try {
      await placeSellOrder(h.stockCode, h.qty);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error("[/api/account/withdraw] 전량매도 실패", h.stockCode, err);
      await logEvent("withdrawal_liquidation_failed", "operation", {
        user_id: user.id,
        stock_code: h.stockCode,
        qty: h.qty,
        reason,
      });
      return NextResponse.json({
        ok: false,
        code: "liquidation_failed",
        message: `${h.stockName} 매도에 실패했습니다(${reason}). 이미 처리된 종목은 정리되었으니, 다시 시도해주세요.`,
      });
    }

    await supabase.from("orders").insert({
      user_id: user.id,
      stock_code: h.stockCode,
      stock_name: h.stockName,
      side: "sell",
      qty: h.qty,
      expected_price: price,
      expected_amount: price * h.qty,
      status: "filled",
      order_type: "market",
      filled_qty: h.qty,
      filled_price: price,
    });
  }

  // 3. 이 시점부터는 실제 계좌에 남은 게 없습니다 — 서비스 데이터와 로그인
  //    계정을 지웁니다. orders 삭제는 rationales를 CASCADE로 함께 지우고, auth
  //    사용자 삭제는 user_wallets를 CASCADE로 함께 지웁니다(orders_user_id_fkey가
  //    user_wallets를 참조하므로, 반드시 orders를 먼저 지워야 합니다).
  const admin = createAdminClient();
  const { error: deleteOrdersErr } = await admin.from("orders").delete().eq("user_id", user.id);
  if (deleteOrdersErr) {
    console.error("[/api/account/withdraw] 주문 삭제 실패", deleteOrdersErr);
    return NextResponse.json(
      { ok: false, message: "계좌 반납 처리 중 오류가 발생했습니다." },
      { status: 502 },
    );
  }

  const { error: deleteUserErr } = await admin.auth.admin.deleteUser(user.id);
  if (deleteUserErr) {
    console.error("[/api/account/withdraw] 사용자 삭제 실패", deleteUserErr);
    return NextResponse.json(
      { ok: false, message: "계좌는 정리됐지만 탈퇴 처리를 완료하지 못했습니다. 다시 시도해주세요." },
      { status: 502 },
    );
  }

  await logEvent("account_withdrawn", "domain", { user_id: user.id });

  return NextResponse.json({ ok: true });
}
