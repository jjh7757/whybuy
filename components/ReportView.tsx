"use client";

import { useState } from "react";
import { reasonLabel } from "@/lib/rationale";
import { VERDICT_LABELS, type Verdict } from "@/lib/report/criteria";
import { MIN_ORDERS_FOR_SCORE, type ScoreParts } from "@/lib/report/score";
import type { ReportItemView, ReportView } from "@/lib/report/types";

const won = (n: number) => `${n.toLocaleString("ko-KR")}원`;
const signedWon = (n: number) => `${n > 0 ? "+" : ""}${won(n)}`;
const ratio = (v: number | null) => (v === null ? "—" : `${v.toFixed(2)}배`);

const PART_LABELS: Record<keyof ScoreParts, string> = {
  memo: "근거 메모를 남김",
  notGut: "\"그냥 감\" 이 적음",
  spread: "근거가 한쪽으로 몰리지 않음",
  checkable: "확인할 수 있는 근거를 댐",
};

/** 보고서 본문(설계서 7절 1 ~ 4). 고정 문구(5)는 페이지가 붙입니다. */
export function ReportBody({ view, onRecheck }: { view: ReportView; onRecheck: (itemId: number) => Promise<void> }) {
  const { report, items, pnl } = view;
  return (
    <>
      <ScoreCard
        periodFrom={report.periodFrom}
        periodTo={report.periodTo}
        orderCount={items.length}
        score={report.habitScore}
        parts={report.scoreParts}
        status={report.status}
      />

      {/* 🔴 손익은 점수와 다른 칸 · 다른 색입니다(6절). 점수에 섞지 않았다는 것을 화면에서도 보입니다. */}
      <PnlBox pnl={pnl} />

      {report.headline && (
        <div className="flex flex-col gap-2 rounded-lg bg-neutral-50 p-4">
          <p className="text-sm leading-relaxed text-neutral-700">{report.headline}</p>
          <p className="text-xs text-neutral-400">AI 가 위 점수와 확인 결과를 되비춘 것입니다.</p>
        </div>
      )}

      <OrderGroups items={items} onRecheck={onRecheck} />
    </>
  );
}

function ScoreCard({
  periodFrom,
  periodTo,
  orderCount,
  score,
  parts,
  status,
}: {
  periodFrom: string;
  periodTo: string;
  orderCount: number;
  score: number | null;
  parts: ScoreParts | null;
  status: ReportView["report"]["status"];
}) {
  return (
    <div className="flex flex-col gap-4 rounded-xl border border-neutral-200 bg-white p-5">
      <div className="flex items-end justify-between gap-4">
        <div>
          <div className="text-xs text-neutral-500">
            {periodFrom} ~ {periodTo} · 체결된 주문 {orderCount}건
          </div>
          <div className="mt-1 text-sm font-medium text-neutral-600">투자 습관 점수</div>
        </div>
        <div className="tnum text-3xl font-bold">
          {score === null ? "—" : score}
          {score !== null && <span className="text-base font-medium text-neutral-400"> / 100</span>}
        </div>
      </div>

      {status === "running" && !parts ? (
        <p className="text-xs text-neutral-500">아직 정리하지 않은 보고서입니다. [보고서 만들기] 를 다시 눌러 주세요.</p>
      ) : !parts ? (
        <p className="rounded-lg bg-neutral-50 px-3 py-2 text-xs text-neutral-600">
          주문 {MIN_ORDERS_FOR_SCORE}건부터 점수가 나옵니다. 적은 주문으로는 점수가 크게 흔들립니다.
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {(Object.keys(PART_LABELS) as Array<keyof ScoreParts>).map((key) => {
            const p = parts[key];
            return (
              <li key={key} className="text-sm">
                <div className="flex justify-between gap-2">
                  <span className="text-neutral-600">{PART_LABELS[key]}</span>
                  <span className="tnum font-medium">
                    {p.score}
                    <span className="text-neutral-400">/{p.max}</span>
                  </span>
                </div>
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-neutral-100">
                  <div className="h-full rounded-full bg-neutral-800" style={{ width: `${(p.score / p.max) * 100}%` }} />
                </div>
                <div className="mt-0.5 text-xs text-neutral-400">{partNote(key, p.count, p.total)}</div>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-xs text-neutral-400">
        점수는 근거를 남긴 습관만 봅니다. 근거 확인 결과와 손익은 점수에 넣지 않습니다.
      </p>
    </div>
  );
}

function partNote(key: keyof ScoreParts, count: number, total: number): string {
  if (key === "memo") return `메모를 남긴 주문 ${count}/${total}건`;
  if (key === "notGut") return `"그냥 감" 이 아닌 주문 ${count}/${total}건`;
  if (key === "spread") return `근거 유형 ${count}가지(근거를 단 주문 ${total}건)`;
  return `매수 ${total}건 중 확인할 수 있는 근거 + 메모 ${count}건`;
}

function PnlBox({ pnl }: { pnl: ReportView["pnl"] }) {
  const tone = (n: number) => (n > 0 ? "text-red-600" : n < 0 ? "text-blue-600" : "");
  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-5 text-sm">
      <div className="flex items-baseline justify-between">
        <span className="font-medium text-neutral-700">손익</span>
        <span className="text-xs text-neutral-500">점수와 따로 봅니다 — 짧은 기간 손익은 운이 크게 좌우합니다</span>
      </div>
      {!pnl ? (
        <p className="mt-2 text-xs text-neutral-500">지금 시세를 받지 못해 손익을 계산하지 못했습니다.</p>
      ) : (
        <div className="mt-3 grid grid-cols-2 gap-4">
          <div>
            <div className="text-xs text-neutral-500">실현 손익(기간 안 매도 {pnl.realizedSells}건)</div>
            <div className={`tnum mt-0.5 text-lg font-bold ${tone(pnl.realized)}`}>{signedWon(pnl.realized)}</div>
          </div>
          <div>
            <div className="text-xs text-neutral-500">평가 손익(지금 보유)</div>
            <div className={`tnum mt-0.5 text-lg font-bold ${pnl.unrealized === null ? "" : tone(pnl.unrealized)}`}>
              {pnl.unrealized === null ? "—" : signedWon(pnl.unrealized)}
            </div>
            {pnl.unpriced.length > 0 && (
              <div className="mt-0.5 text-xs text-neutral-400">시세를 못 받아 뺀 종목: {pnl.unpriced.join(", ")}</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const BADGE: Record<Verdict, string> = {
  confirmed: "bg-emerald-50 text-emerald-700 border-emerald-200",
  contradicted: "bg-orange-50 text-orange-700 border-orange-200",
  unknown: "bg-neutral-50 text-neutral-600 border-neutral-200",
  not_checkable: "bg-white text-neutral-400 border-neutral-200",
};

/** 같은 종목의 매수 · 매도를 한 묶음으로 이어 보여 줍니다(7절 4). */
function OrderGroups({ items, onRecheck }: { items: ReportItemView[]; onRecheck: (id: number) => Promise<void> }) {
  const groups = new Map<string, ReportItemView[]>();
  for (const i of items) {
    const list = groups.get(i.order.stockCode) ?? [];
    list.push(i);
    groups.set(i.order.stockCode, list);
  }
  return (
    <ul className="flex flex-col gap-3">
      {[...groups.entries()].map(([code, list]) => (
        <li key={code} className="flex flex-col gap-3 rounded-xl border border-neutral-200 bg-white p-4">
          <div className="font-medium">
            {list[0].order.stockName}
            <span className="ml-1 text-xs text-neutral-400">{code}</span>
          </div>
          <ol className="flex flex-col gap-3">
            {list
              .slice()
              .sort((a, b) => (a.order.date < b.order.date ? -1 : a.order.date > b.order.date ? 1 : a.id - b.id))
              .map((item) => (
                <OrderCard key={item.id} item={item} onRecheck={onRecheck} />
              ))}
          </ol>
        </li>
      ))}
    </ul>
  );
}

function OrderCard({ item, onRecheck }: { item: ReportItemView; onRecheck: (id: number) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const { order } = item;
  const retry = async () => {
    setBusy(true);
    await onRecheck(item.id);
    setBusy(false);
  };

  return (
    <li className="flex flex-col gap-2 border-t border-neutral-100 pt-3 text-sm first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={`rounded px-1.5 py-0.5 text-xs font-medium ${
            order.side === "sell" ? "bg-blue-50 text-blue-600" : "bg-red-50 text-red-600"
          }`}
        >
          {order.side === "sell" ? "매도" : "매수"}
        </span>
        <span className="text-xs text-neutral-500">
          {order.date} · {order.qty}주{order.price ? ` · ${won(order.price)}` : ""}
        </span>
        <span className="text-xs text-neutral-700">{reasonLabel(order.reasonType)}</span>
      </div>
      {order.reasonMemo && <p className="text-neutral-600">“{order.reasonMemo}”</p>}

      {item.showRatios ? (
        <RatioLines item={item} />
      ) : item.status === "pending" || item.status === "failed" ? (
        <div className="flex items-center justify-between gap-3 rounded-lg bg-neutral-50 px-3 py-2 text-xs">
          <span className="text-neutral-500">
            {item.status === "pending" ? "아직 확인하지 않았습니다." : (item.summary ?? "확인을 마치지 못했습니다.")}
          </span>
          <button
            onClick={retry}
            disabled={busy}
            className="shrink-0 rounded border border-neutral-300 px-2 py-1 hover:bg-neutral-100 disabled:opacity-50"
          >
            {busy ? "확인 중…" : "다시 확인"}
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-start gap-2">
            {item.verdict && (
              <span className={`shrink-0 rounded border px-1.5 py-0.5 text-xs font-medium ${BADGE[item.verdict]}`}>
                {VERDICT_LABELS[item.verdict]}
              </span>
            )}
            {item.summary && <span className="text-neutral-700">{item.summary}</span>}
          </div>
          {item.evidence.length > 0 && (
            <ul className="flex flex-col gap-1 pl-1 text-xs">
              {item.evidence.map((e) => (
                <li key={e.source_id} className="text-neutral-500">
                  {/* 숫자는 LLM 글이 아니라 도구 결과에서 코드가 만든 문장입니다(5.4). */}
                  {e.fact ?? e.title ?? e.quote}
                  {e.url && (
                    <a
                      href={e.url}
                      target="_blank"
                      rel="noreferrer"
                      className="ml-1 text-neutral-700 underline underline-offset-2 hover:text-neutral-900"
                    >
                      DART 원문
                    </a>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

/** 저평가 근거: 판정 배지 대신 매수 때 → 지금 PER · PBR 두 줄(10절 결정 2). */
function RatioLines({ item }: { item: ReportItemView }) {
  const { perAtOrder, pbrAtOrder } = item.order;
  const missingThen = perAtOrder === null && pbrAtOrder === null;
  return (
    <div className="flex flex-col gap-0.5 rounded-lg bg-neutral-50 px-3 py-2 text-xs text-neutral-600">
      <div className="tnum">
        PER {missingThen ? "매수 때 값 없음" : ratio(perAtOrder)} → 지금 {ratio(item.ratiosNow?.per ?? null)}
      </div>
      <div className="tnum">
        PBR {missingThen ? "매수 때 값 없음" : ratio(pbrAtOrder)} → 지금 {ratio(item.ratiosNow?.pbr ?? null)}
      </div>
      <div className="mt-1 text-neutral-400">무엇이 저평가인지는 정답이 없어 판정하지 않고 숫자만 나란히 둡니다.</div>
    </div>
  );
}
