"use client";

import { useEffect, useState } from "react";
import { ReportBody } from "@/components/ReportView";
import type { ReportItemView, ReportView } from "@/lib/report/types";

const PERIODS = [
  { days: 7, label: "최근 7일" },
  { days: 30, label: "최근 30일" },
  { days: 90, label: "최근 90일" },
] as const;

type Phase =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "creating" }
  | { kind: "checking"; done: number; total: number }
  | { kind: "assembling" }
  | { kind: "error"; message: string };

/**
 * 보고서 만들기 흐름(설계서 4절)입니다.
 *
 * 🔴 주문별 근거 확인은 브라우저가 **하나씩 차례로** 부릅니다. 한 요청에 다 돌리면
 * 함수 시간 제한에 걸리고, 중간에 실패하면 처음부터 다시 해야 합니다. 하나씩이면
 * 진행 상황을 보여 줄 수 있고, 실패한 주문만 [다시 확인] 할 수 있습니다.
 *
 * 🔴 자동으로 만들지 않습니다. 화면에 들어올 때마다 만들면 Gemini 호출을 낭비합니다
 * (JournalReview 와 같은 원칙). 지난 보고서만 불러 보여 줍니다.
 */
export function ReportBuilder({ initialReportId }: { initialReportId: number | null }) {
  const [days, setDays] = useState<number>(30);
  const [phase, setPhase] = useState<Phase>(initialReportId ? { kind: "loading" } : { kind: "idle" });
  const [view, setView] = useState<ReportView | null>(null);

  useEffect(() => {
    if (!initialReportId) return;
    let cancelled = false;
    fetch(`/api/report/${initialReportId}`)
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) return;
        if (data.ok) setView(data as ReportView);
        setPhase({ kind: "idle" });
      })
      .catch(() => !cancelled && setPhase({ kind: "idle" }));
    return () => {
      cancelled = true;
    };
  }, [initialReportId]);

  async function build() {
    setPhase({ kind: "creating" });
    try {
      const res = await fetch("/api/report", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ days }),
      });
      const data = await res.json();
      if (!data.ok) {
        setPhase({ kind: "error", message: data.message ?? "보고서를 만들지 못했습니다." });
        return;
      }

      const items = data.items as Array<{ id: number; status: string }>;
      const todo = items.filter((i) => i.status !== "done");
      setPhase({ kind: "checking", done: 0, total: todo.length });
      for (let i = 0; i < todo.length; i++) {
        try {
          await fetch(`/api/report/item/${todo[i].id}`, { method: "POST" });
        } catch {
          // 이 주문만 실패로 남고 나머지는 계속합니다(8.3). 카드에 [다시 확인] 이 뜹니다.
        }
        setPhase({ kind: "checking", done: i + 1, total: todo.length });
      }

      setPhase({ kind: "assembling" });
      const assembled = await fetch(`/api/report/${data.reportId}/assemble`, { method: "POST" }).then((r) =>
        r.json(),
      );
      if (assembled.ok) {
        setView(assembled as ReportView);
        setPhase({ kind: "idle" });
      } else {
        setPhase({ kind: "error", message: assembled.message ?? "보고서를 정리하지 못했습니다." });
      }
    } catch {
      setPhase({ kind: "error", message: "보고서를 만들지 못했습니다. 잠시 후 다시 시도해주세요." });
    }
  }

  async function recheck(itemId: number) {
    try {
      const data = await fetch(`/api/report/item/${itemId}?force=1`, { method: "POST" }).then((r) => r.json());
      if (!data.ok || !view) return;
      const fresh = data.item as ReportItemView;
      setView({
        ...view,
        items: view.items.map((i) => (i.id === itemId ? { ...fresh, ratiosNow: i.ratiosNow } : i)),
      });
    } catch {
      // 카드는 그대로 두고 다시 누를 수 있게 둡니다.
    }
  }

  const busy = phase.kind !== "idle" && phase.kind !== "error";

  return (
    <>
      <div className="flex flex-col gap-3 rounded-xl border border-neutral-200 bg-white p-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex gap-1" role="radiogroup" aria-label="보고서 기간">
          {PERIODS.map((p) => (
            <button
              key={p.days}
              role="radio"
              aria-checked={days === p.days}
              disabled={busy}
              onClick={() => setDays(p.days)}
              className={`rounded-lg px-3 py-1.5 text-sm transition disabled:opacity-50 ${
                days === p.days
                  ? "bg-neutral-100 font-medium text-neutral-900"
                  : "text-neutral-500 hover:bg-neutral-50 hover:text-neutral-900"
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
        <button
          onClick={build}
          disabled={busy}
          className="rounded-xl bg-neutral-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-neutral-700 disabled:opacity-50"
        >
          보고서 만들기
        </button>
      </div>

      <Progress phase={phase} />

      {view ? (
        <ReportBody view={view} onRecheck={recheck} />
      ) : (
        phase.kind === "idle" && (
          <div className="rounded-xl border border-dashed border-neutral-300 bg-white p-10 text-center">
            <p className="text-sm text-neutral-600">아직 만든 보고서가 없습니다.</p>
            <p className="mt-1 text-sm text-neutral-500">기간을 고르고 [보고서 만들기] 를 눌러 주세요.</p>
          </div>
        )
      )}
    </>
  );
}

function Progress({ phase }: { phase: Phase }) {
  if (phase.kind === "idle") return null;
  if (phase.kind === "error") {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">{phase.message}</div>
    );
  }
  const text =
    phase.kind === "loading"
      ? "지난 보고서를 불러오고 있습니다…"
      : phase.kind === "creating"
        ? "기간 안 주문을 모으고 있습니다…"
        : phase.kind === "checking"
          ? `근거를 공시와 맞춰 보고 있습니다… (${phase.done}/${phase.total}건)`
          : "점수를 계산하고 보고서를 정리하고 있습니다…";
  const ratio = phase.kind === "checking" && phase.total > 0 ? phase.done / phase.total : null;
  return (
    <div className="flex flex-col gap-2 rounded-lg bg-neutral-50 p-4 text-sm text-neutral-500">
      <span>{text}</span>
      {ratio !== null && (
        <div className="h-1.5 overflow-hidden rounded-full bg-neutral-200">
          <div className="h-full rounded-full bg-neutral-800 transition-all" style={{ width: `${ratio * 100}%` }} />
        </div>
      )}
    </div>
  );
}
