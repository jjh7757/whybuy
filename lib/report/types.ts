/**
 * 보고서 화면과 API 가 같이 쓰는 꼴입니다. 브라우저에서도 불리므로 서버 전용
 * 모듈(server-only)을 import 하지 않습니다.
 */
import type { Verdict } from "@/lib/report/criteria";
import type { PnlSummary, ScoreParts } from "@/lib/report/score";

export type ReportEvidence = {
  source_id: string;
  url: string;
  quote: string;
  title?: string;
  fact?: string | null;
};

export type ReportItemView = {
  id: number;
  status: "pending" | "done" | "failed";
  verdict: Verdict | null;
  summary: string | null;
  evidence: ReportEvidence[];
  toolCalls: number;
  checkedAt: string | null;
  order: {
    id: number;
    stockCode: string;
    stockName: string;
    side: "buy" | "sell";
    qty: number;
    price: number | null;
    /** 한국 날짜 YYYY-MM-DD */
    date: string;
    reasonType: string | null;
    reasonMemo: string | null;
    perAtOrder: number | null;
    pbrAtOrder: number | null;
  };
  /** 저평가 근거: 판정 대신 PER · PBR 을 나란히(10절 결정 2) */
  showRatios: boolean;
  ratiosNow: { per: number | null; pbr: number | null } | null;
};

export type ReportView = {
  report: {
    id: number;
    periodFrom: string;
    periodTo: string;
    status: "running" | "done" | "failed";
    habitScore: number | null;
    scoreParts: ScoreParts | null;
    headline: string | null;
    createdAt: string;
  };
  items: ReportItemView[];
  /** 실시간 값이라 저장하지 않고 열 때마다 계산합니다. 못 받으면 null. */
  pnl: PnlSummary | null;
};
