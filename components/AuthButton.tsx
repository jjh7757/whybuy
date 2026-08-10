"use client";

import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import type { User } from "@supabase/supabase-js";

export function AuthButton() {
  const supabase = createClient();
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [withdrawing, setWithdrawing] = useState(false);

  useEffect(() => {
    supabase.auth.getUser().then(({ data }) => {
      setUser(data.user);
      setLoading(false);
    });

    const { data: subscription } = supabase.auth.onAuthStateChange(
      (_event, session) => {
        setUser(session?.user ?? null);
      },
    );

    return () => subscription.subscription.unsubscribe();
  }, [supabase]);

  // 보유 종목 전량 매도(장 시간 필요)까지 포함되어 몇 초 걸릴 수 있으므로,
  // 처리 중임을 보여주고 중복 클릭을 막습니다.
  async function withdraw() {
    if (
      !confirm(
        "회원 탈퇴 시 보유 종목이 전량 시장가로 매도되고, 이 서비스에 남긴 모든 기록이 삭제됩니다. 계속할까요?",
      )
    ) {
      return;
    }
    setWithdrawing(true);
    try {
      const res = await fetch("/api/account/withdraw", { method: "POST" });
      const data = await res.json();
      if (!data.ok) {
        alert(data.message ?? "탈퇴에 실패했습니다.");
        return;
      }
      await supabase.auth.signOut();
      location.href = "/";
    } catch {
      alert("탈퇴 요청을 보내지 못했습니다.");
    } finally {
      setWithdrawing(false);
    }
  }

  if (loading) {
    return <div className="h-8 w-24 shrink-0 animate-pulse rounded-lg bg-neutral-200" />;
  }

  if (user) {
    return (
      <div className="flex shrink-0 items-center gap-2 text-sm">
        {/* 좁은 화면에서는 주소가 내비게이션을 밀어냅니다. 버튼만 남깁니다. */}
        <span className="hidden max-w-40 truncate text-neutral-500 lg:inline">
          {user.email}
        </span>
        <button
          onClick={withdraw}
          disabled={withdrawing}
          className="rounded-lg px-2 py-1.5 text-xs font-medium text-neutral-400 transition hover:text-red-600 disabled:opacity-50"
        >
          {withdrawing ? "처리중..." : "회원 탈퇴"}
        </button>
        <button
          onClick={() => supabase.auth.signOut()}
          className="rounded-lg border border-neutral-200 px-3 py-1.5 font-medium text-neutral-600 transition hover:bg-neutral-100"
        >
          로그아웃
        </button>
      </div>
    );
  }

  return (
    <button
      onClick={() =>
        supabase.auth.signInWithOAuth({
          provider: "google",
          options: { redirectTo: `${location.origin}/auth/callback` },
        })
      }
      className="shrink-0 rounded-lg bg-neutral-900 px-3.5 py-1.5 text-sm font-medium text-white transition hover:bg-neutral-700"
    >
      로그인
    </button>
  );
}
