import "server-only";
import { addDays, compact, daysBetween, fromDigits } from "@/lib/report/dates";

/**
 * 근거 확인 에이전트의 도구 셋(설계서 5.3)입니다.
 *
 * 🔴 모든 도구가 확인 구간(since = 매수일 다음 날, until = 기준일)을 인자로 받습니다.
 * "오늘 기준 최근 N일" 로 물으면 같은 주문을 다른 날 평가할 때 답이 바뀌어,
 * 정답 세트와의 일치를 다시 잴 수 없습니다.
 *
 * 🔴 절대 throw하지 않습니다. 실패는 `ok: false` + `error` 로 돌려주고, 에이전트는
 * 그 결과를 보고 `unknown` 으로 판정합니다(AI · 부가 기능이 화면을 깨지 않는다는
 * 기존 원칙 — lib/gemini.ts · lib/dart.ts 와 같음).
 *
 * 숫자(증감률 등)는 모두 여기서 코드로 계산합니다. LLM 은 계산하지 않고 인용만 합니다.
 */

const DART_BASE = "https://opendart.fss.or.kr/api";
const DART_TIMEOUT_MS = 5000;
/** list.json 한 쪽 최대 100건. 5쪽(500건)이면 한 회사 1년치 거래소공시를 넉넉히 덮습니다. */
const DART_MAX_PAGES = 5;
/** LLM 에게 넘기는 공시 수 상한(오래된 것부터). 넘으면 truncated 로 알립니다. */
const MAX_DISCLOSURES = 100;

const viewerUrl = (rceptNo: string) => `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${rceptNo}`;

// 🔴 키는 모듈을 불러올 때가 아니라 부를 때 읽습니다. 평가 스크립트가 .env.local 을
// 읽기 전에 이 모듈이 먼저 불려도 키가 비지 않게 하려는 것입니다.
const dartKey = () => process.env.DART_API_KEY ?? "";

/** 출처 한 건. `source_id` 가 이번 실행의 도구 결과에 있어야 판정에 쓸 수 있습니다(5.4). */
export type SourceInfo = {
  source_id: string;
  url: string;
  title: string;
  date?: string;
  /** 화면에 그대로 보여 줄 코드 계산 숫자(LLM 글에서 가져오지 않음) */
  fact?: string;
};

export type DisclosureItem = { source_id: string; title: string; date: string; url: string };

export type DisclosuresResult = {
  tool: "list_disclosures";
  ok: boolean;
  since: string;
  until: string;
  items: DisclosureItem[];
  truncated: boolean;
  error?: string;
};

type DartListResponse = {
  status: string;
  message: string;
  total_page?: number;
  list?: Array<{ report_nm: string; rcept_dt: string; rcept_no: string }>;
};

type ListFetch = { ok: true; items: DisclosureItem[] } | { ok: false; error: string };

/**
 * DART 공시검색(list.json)을 기간으로 묻고 여러 쪽을 이어 받습니다.
 * `pblntfTy` I = 거래소공시(잠정실적 · 배당결정 · 수주 등), A = 정기공시(분기 · 반기 · 사업보고서).
 */
async function fetchDartList(
  corpCode: string,
  bgn: string,
  end: string,
  pblntfTy: "I" | "A",
): Promise<ListFetch> {
  const items: DisclosureItem[] = [];
  try {
    for (let page = 1; page <= DART_MAX_PAGES; page++) {
      const url = new URL(`${DART_BASE}/list.json`);
      url.searchParams.set("crtfc_key", dartKey());
      url.searchParams.set("corp_code", corpCode);
      url.searchParams.set("bgn_de", compact(bgn));
      url.searchParams.set("end_de", compact(end));
      url.searchParams.set("pblntf_ty", pblntfTy);
      url.searchParams.set("page_no", String(page));
      url.searchParams.set("page_count", "100");

      const res = await fetch(url, { signal: AbortSignal.timeout(DART_TIMEOUT_MS) });
      if (!res.ok) return { ok: false, error: `DART HTTP ${res.status}` };
      const data = (await res.json()) as DartListResponse;
      // "013" 은 "조회된 데이터가 없습니다" — 실패가 아니라 공시가 없는 것입니다.
      if (data.status === "013") break;
      if (data.status !== "000") return { ok: false, error: `DART ${data.status} ${data.message}` };

      for (const d of data.list ?? []) {
        items.push({
          source_id: d.rcept_no,
          title: d.report_nm.trim(),
          date: fromDigits(d.rcept_dt),
          url: viewerUrl(d.rcept_no),
        });
      }
      if (!data.total_page || page >= data.total_page) break;
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  // 🔴 DART 가 bgn_de · end_de 를 지키더라도 코드에서 한 번 더 거릅니다. 구간 밖
  // 공시가 한 건이라도 섞이면 "매수 전 공시로 근거를 확인" 하는 판정이 나옵니다.
  const inRange = items.filter((d) => d.date && d.date >= bgn && d.date <= end);
  inRange.sort((a, b) => (a.date === b.date ? a.source_id.localeCompare(b.source_id) : a.date < b.date ? -1 : 1));
  return { ok: true, items: inRange };
}

/** 도구 1. 확인 구간 안 거래소공시 제목 · 날짜 · 접수번호(오래된 것부터). */
export async function listDisclosures(
  corpCode: string,
  since: string,
  until: string,
): Promise<DisclosuresResult> {
  const r = await fetchDartList(corpCode, since, until, "I");
  if (!r.ok) return { tool: "list_disclosures", ok: false, since, until, items: [], truncated: false, error: r.error };
  return {
    tool: "list_disclosures",
    ok: true,
    since,
    until,
    items: r.items.slice(0, MAX_DISCLOSURES),
    truncated: r.items.length > MAX_DISCLOSURES,
  };
}

/**
 * 지난 확인 뒤로 새 공시가 있었나(설계서 8.2 "다시 쓰기").
 * 없으면 지난 판정을 그대로 써 LLM 호출을 0 으로 둡니다. 실적 근거는 정기보고서(A)도 봅니다.
 * 물어보지 못하면 null — 호출부는 "다시 확인" 쪽으로 둡니다.
 */
export async function hasNewDisclosures(
  corpCode: string,
  since: string,
  until: string,
  includePeriodic: boolean,
): Promise<boolean | null> {
  if (since > until) return false;
  const kinds: Array<"I" | "A"> = includePeriodic ? ["I", "A"] : ["I"];
  for (const ty of kinds) {
    const r = await fetchDartList(corpCode, since, until, ty);
    if (!r.ok) return null;
    if (r.items.length > 0) return true;
  }
  return false;
}

// ─── 도구 2. 재무 숫자 ───────────────────────────────────────────────

export type FinancialLine = {
  source_id: string;
  account: "매출액" | "영업이익";
  /** "분기"(그 분기 3개월 · 사업보고서는 1년) 또는 "누적"(연초부터) */
  basis: "당기" | "누적";
  currentPeriod: string;
  previousPeriod: string;
  current: number | null;
  previous: number | null;
  /** (당기 − 전년 같은 기간) / |전년 같은 기간| × 100, 소수 첫째 자리 */
  yoyPct: number | null;
  direction: "up" | "down" | "flat" | null;
};

export type FinancialsResult = {
  tool: "get_financials";
  ok: boolean;
  since: string;
  until: string;
  report: {
    source_id: string;
    title: string;
    date: string;
    url: string;
    period: string;
    fsDiv: "연결" | "별도";
  } | null;
  lines: FinancialLine[];
  note?: string;
  error?: string;
};

type AcntRow = {
  fs_div?: string;
  sj_div?: string;
  account_nm?: string;
  thstrm_dt?: string;
  thstrm_amount?: string;
  thstrm_add_amount?: string;
  frmtrm_dt?: string;
  frmtrm_amount?: string;
  frmtrm_add_amount?: string;
};

type AcntResponse = { status: string; message: string; list?: AcntRow[] };

const REPORT_TITLE = /(사업보고서|반기보고서|분기보고서)\s*\((\d{4})\.(\d{2})\)/;

/**
 * 정기보고서 제목 → DART 보고서 코드.
 * 🔴 분기보고서의 1분기 · 3분기는 제목의 결산월로 가립니다(12월 결산 가정:
 * 03 → 1분기, 09 → 3분기). 12월 결산이 아닌 회사는 코드가 어긋날 수 있습니다.
 */
function reportCode(kind: string, month: number): { code: string; label: string } {
  if (kind === "사업보고서") return { code: "11011", label: "FY" };
  if (kind === "반기보고서") return { code: "11012", label: "H1" };
  return month <= 5 ? { code: "11013", label: "Q1" } : { code: "11014", label: "Q3" };
}

const toAmount = (v: string | undefined): number | null => {
  if (v === undefined) return null;
  const s = v.replace(/,/g, "").trim();
  if (!s || s === "-") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

/** 증감률은 코드가 계산합니다. 전년이 음수(적자)여도 방향이 맞게 절댓값으로 나눕니다. */
export function yoy(current: number | null, previous: number | null): Pick<FinancialLine, "yoyPct" | "direction"> {
  if (current === null || previous === null) return { yoyPct: null, direction: null };
  const direction = current > previous ? "up" : current < previous ? "down" : "flat";
  if (previous === 0) return { yoyPct: null, direction };
  return { yoyPct: Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10, direction };
}

const isRevenue = (nm: string) => /^(매출액|수익\(매출액\)|영업수익|매출)$/.test(nm.replace(/\s/g, ""));
const isOperatingIncome = (nm: string) => nm.replace(/\s/g, "").startsWith("영업이익");

async function fetchAccounts(corpCode: string, bsnsYear: string, reprtCode: string): Promise<AcntRow[] | string> {
  try {
    const url = new URL(`${DART_BASE}/fnlttSinglAcnt.json`);
    url.searchParams.set("crtfc_key", dartKey());
    url.searchParams.set("corp_code", corpCode);
    url.searchParams.set("bsns_year", bsnsYear);
    url.searchParams.set("reprt_code", reprtCode);
    const res = await fetch(url, { signal: AbortSignal.timeout(DART_TIMEOUT_MS) });
    if (!res.ok) return `DART HTTP ${res.status}`;
    const data = (await res.json()) as AcntResponse;
    if (data.status === "013") return [];
    if (data.status !== "000") return `DART ${data.status} ${data.message}`;
    return data.list ?? [];
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** 연결(CFS)이 있으면 연결, 없으면 별도(OFS) 손익 행만 남깁니다. */
function pickStatement(rows: AcntRow[]): { fsDiv: "연결" | "별도"; rows: AcntRow[] } {
  const income = rows.filter((r) => r.sj_div === "IS" || r.sj_div === "CIS");
  const cfs = income.filter((r) => r.fs_div === "CFS");
  return cfs.length > 0 ? { fsDiv: "연결", rows: cfs } : { fsDiv: "별도", rows: income.filter((r) => r.fs_div === "OFS") };
}

/**
 * 도구 2. 구간 안 **첫** 정기보고서의 매출액 · 영업이익과 전년 같은 기간 값, 증감률.
 *
 * 전년 값은 같은 응답의 전기(frmtrm) 칸을 쓰고, 비어 있으면 1년 전 같은 보고서를
 * 한 번 더 물어 당기 값을 씁니다. 잠정실적 공시의 숫자는 공시 본문에만 있어
 * 여기서는 다루지 않습니다(설계서 11절 — 첫 판은 제목 · 재무 숫자까지).
 */
export async function getFinancials(corpCode: string, since: string, until: string): Promise<FinancialsResult> {
  const base = { tool: "get_financials" as const, since, until };
  const list = await fetchDartList(corpCode, since, until, "A");
  if (!list.ok) return { ...base, ok: false, report: null, lines: [], error: list.error };

  const first = list.items.find((d) => {
    if (d.title.includes("정정")) return false; // 지난 보고서 정정은 새 실적이 아닙니다.
    const m = REPORT_TITLE.exec(d.title);
    if (!m) return false;
    // 결산월 말일에서 150일 넘게 지나 낸 보고서는 늦게 낸 지난 실적으로 봅니다.
    const periodEnd = new Date(Date.UTC(Number(m[2]), Number(m[3]), 0)).toISOString().slice(0, 10);
    return daysBetween(periodEnd, d.date) <= 150;
  });
  if (!first) {
    return {
      ...base,
      ok: true,
      report: null,
      lines: [],
      note: "구간 안에 정기 실적 보고서(분기 · 반기 · 사업보고서)가 아직 없습니다.",
    };
  }

  const m = REPORT_TITLE.exec(first.title)!;
  const year = m[2];
  const { code, label } = reportCode(m[1], Number(m[3]));
  const rows = await fetchAccounts(corpCode, year, code);
  if (typeof rows === "string") return { ...base, ok: false, report: null, lines: [], error: rows };

  const { fsDiv, rows: stmt } = pickStatement(rows);
  const rev = stmt.find((r) => isRevenue(r.account_nm ?? ""));
  const op = stmt.find((r) => isOperatingIncome(r.account_nm ?? ""));

  // 전기 칸이 비었을 때만 1년 전 같은 보고서를 한 번 더 묻습니다.
  let prevStmt: AcntRow[] | null = null;
  const needPrev = [rev, op].some((r) => r && toAmount(r.thstrm_amount) !== null && toAmount(r.frmtrm_amount) === null);
  if (needPrev) {
    const prevRows = await fetchAccounts(corpCode, String(Number(year) - 1), code);
    if (typeof prevRows !== "string") prevStmt = pickStatement(prevRows).rows;
  }

  const key = (account: FinancialLine["account"]) => (account === "매출액" ? "revenue" : "operating_income");
  const lines: FinancialLine[] = [];
  for (const [account, row, match] of [
    ["매출액", rev, isRevenue],
    ["영업이익", op, isOperatingIncome],
  ] as const) {
    if (!row) continue;
    const prevRow = prevStmt?.find((r) => match(r.account_nm ?? ""));
    const current = toAmount(row.thstrm_amount);
    const previous = toAmount(row.frmtrm_amount) ?? toAmount(prevRow?.thstrm_amount);
    lines.push({
      source_id: `fin:${year}${label}:${key(account)}`,
      account,
      basis: "당기",
      currentPeriod: row.thstrm_dt ?? `${year} ${label}`,
      previousPeriod: row.frmtrm_dt ?? prevRow?.thstrm_dt ?? `${Number(year) - 1} ${label}`,
      current,
      previous,
      ...yoy(current, previous),
    });
    // 분기 · 반기 보고서에는 연초부터의 누적 칸이 따로 있습니다.
    const cumCur = toAmount(row.thstrm_add_amount);
    const cumPrev = toAmount(row.frmtrm_add_amount);
    if (cumCur !== null && cumPrev !== null && code !== "11011") {
      lines.push({
        source_id: `fin:${year}${label}:${key(account)}_cum`,
        account,
        basis: "누적",
        currentPeriod: `${year}년 누적`,
        previousPeriod: `${Number(year) - 1}년 누적`,
        current: cumCur,
        previous: cumPrev,
        ...yoy(cumCur, cumPrev),
      });
    }
  }

  return {
    ...base,
    ok: true,
    report: {
      source_id: first.source_id,
      title: first.title,
      date: first.date,
      url: first.url,
      period: `${year} ${label}`,
      fsDiv,
    },
    lines,
    note: lines.length === 0 ? "보고서는 있지만 매출액 · 영업이익 항목을 찾지 못했습니다." : undefined,
  };
}

// ─── 도구 3. 배당 ────────────────────────────────────────────────────

/** lib/kis.ts `getDividendsBetween` 과 같은 꼴(날짜는 "YYYY.MM.DD"). */
export type DividendRow = { recordDate: string; payDate: string; kind: string; perShare: number };
export type DividendAmountsFetcher = (stockCode: string, fromYmd: string, toYmd: string) => Promise<DividendRow[]>;

export type DividendDecision = DisclosureItem & {
  /** KIS 배당 일정에서 이 결정에 맞춘 값(못 맞추면 null) */
  perShare: number | null;
  kind: string | null;
  recordDate: string | null;
  previous: { source_id: string; recordDate: string; kind: string; perShare: number } | null;
  changePct: number | null;
  direction: "up" | "down" | "flat" | null;
};

export type DividendResult = {
  tool: "get_dividend";
  ok: boolean;
  since: string;
  until: string;
  /** 구간 안 배당결정 공시 */
  decisionsInWindow: DividendDecision[];
  /** 구간 전 약 1년 안 배당결정 공시(배당을 정하는 때가 언제였는지 보려는 것) */
  earlierDecisions: DisclosureItem[];
  /** 구간 전 배당 내역(기준일 최신순, 최대 4건) */
  history: Array<{ source_id: string; recordDate: string; kind: string; perShare: number }>;
  amountsError?: string;
  error?: string;
};

/** 구간 전 몇 일까지 지난 배당결정을 볼지(결산 배당이 1년에 한 번이라 1년 + 여유) */
const DIVIDEND_LOOKBACK_DAYS = 400;
/** 배당결정 공시일과 KIS 배당기준일을 같은 배당으로 묶는 최대 거리 */
const DIVIDEND_MATCH_DAYS = 75;

const isDividendDecision = (title: string) =>
  title.includes("배당") && title.includes("결정") && !title.includes("기준일") && !title.includes("주주명부");

/** KIS 배당종류 글을 결산 · 중간 · 분기로 맞춥니다(같은 종류끼리만 비교, 5.2.1). */
export function dividendKind(raw: string): string {
  if (raw.includes("분기")) return "분기";
  if (raw.includes("중간")) return "중간";
  if (raw.includes("결산") || raw.includes("기말")) return "결산";
  return raw.trim() || "기타";
}

const defaultAmounts: DividendAmountsFetcher = async (code, from, to) => {
  const { getDividendsBetween } = await import("@/lib/kis");
  return getDividendsBetween(code, from, to);
};

/**
 * 도구 3. 구간 안 배당결정 공시와 그 주당 배당금, 직전 같은 종류 배당과의 비교.
 *
 * 공시(접수번호 · 날짜)는 DART, 주당 배당금은 기존 배당 탭과 같은 KIS 배당 일정
 * (`getDividendsBetween`)에서 가져와 공시일과 가장 가까운 기준일로 묶습니다.
 *
 * 🔴 기준일이 구간 뒤인 배당은 "구간 안 결정 공시" 에 묶였을 때만 보여 줍니다.
 * 그냥 다 보여 주면 기준일 뒤에 나온 미래 사실이 판정에 새어 듭니다.
 */
export async function getDividend(
  corpCode: string,
  since: string,
  until: string,
  options: { stockCode?: string; fetchAmounts?: DividendAmountsFetcher } = {},
): Promise<DividendResult> {
  const base = { tool: "get_dividend" as const, since, until };
  const lookFrom = addDays(since, -DIVIDEND_LOOKBACK_DAYS);
  const list = await fetchDartList(corpCode, lookFrom, until, "I");
  if (!list.ok) {
    return { ...base, ok: false, decisionsInWindow: [], earlierDecisions: [], history: [], error: list.error };
  }
  const decisions = list.items.filter((d) => isDividendDecision(d.title));
  const inWindow = decisions.filter((d) => d.date >= since);
  const earlier = decisions.filter((d) => d.date < since);

  let rows: Array<DividendRow & { ymd: string; kindN: string }> = [];
  let amountsError: string | undefined;
  if (options.stockCode) {
    try {
      const fetched = await (options.fetchAmounts ?? defaultAmounts)(
        options.stockCode,
        compact(addDays(lookFrom, -30)),
        compact(addDays(until, DIVIDEND_MATCH_DAYS)),
      );
      rows = fetched
        .map((r) => ({ ...r, ymd: fromDigits(r.recordDate), kindN: dividendKind(r.kind) }))
        .filter((r) => r.ymd && r.perShare > 0);
    } catch (err) {
      amountsError = err instanceof Error ? err.message : String(err);
    }
  } else {
    amountsError = "종목코드가 없어 주당 배당금을 가져오지 못했습니다.";
  }

  const rowId = (r: { ymd: string; kindN: string }) => `div:${r.ymd}:${r.kindN}`;
  const used = new Set<string>();
  const decisionsInWindow: DividendDecision[] = inWindow.map((d) => {
    const candidates = rows
      .filter((r) => !used.has(rowId(r)) && Math.abs(daysBetween(d.date, r.ymd)) <= DIVIDEND_MATCH_DAYS)
      .sort((a, b) => Math.abs(daysBetween(d.date, a.ymd)) - Math.abs(daysBetween(d.date, b.ymd)));
    const hit = candidates[0];
    if (!hit) {
      return { ...d, perShare: null, kind: null, recordDate: null, previous: null, changePct: null, direction: null };
    }
    used.add(rowId(hit));
    const prev = rows
      .filter((r) => r.kindN === hit.kindN && r.ymd < hit.ymd)
      .sort((a, b) => (a.ymd < b.ymd ? 1 : -1))[0];
    const change = yoy(hit.perShare, prev?.perShare ?? null);
    return {
      ...d,
      perShare: hit.perShare,
      kind: hit.kindN,
      recordDate: hit.ymd,
      previous: prev ? { source_id: rowId(prev), recordDate: prev.ymd, kind: prev.kindN, perShare: prev.perShare } : null,
      changePct: change.yoyPct,
      direction: change.direction,
    };
  });

  // 직전 비교 대상으로 쓰인 행은 구간 뒤 기준일이어도 결정 공시가 구간 안이므로 괜찮습니다.
  const history = rows
    .filter((r) => r.ymd < since && !used.has(rowId(r)))
    .sort((a, b) => (a.ymd < b.ymd ? 1 : -1))
    .slice(0, 4)
    .map((r) => ({ source_id: rowId(r), recordDate: r.ymd, kind: r.kindN, perShare: r.perShare }));

  return { ...base, ok: true, decisionsInWindow, earlierDecisions: earlier, history, amountsError };
}

// ─── 출처 모으기 ─────────────────────────────────────────────────────

export type ToolResult = DisclosuresResult | FinancialsResult | DividendResult;

const won = (n: number) => `${n.toLocaleString("ko-KR")}원`;
const pct = (p: number | null) => (p === null ? "증감률 계산 불가" : `${p > 0 ? "+" : ""}${p.toFixed(1)}%`);

/**
 * 도구 결과에서 판정의 출처로 쓸 수 있는 id 를 모읍니다.
 * 검사(5.4)는 LLM 이 든 `source_id` 가 여기 있는지만 봅니다.
 */
export function sourcesOf(result: ToolResult): SourceInfo[] {
  if (result.tool === "list_disclosures") {
    return result.items.map((d) => ({ source_id: d.source_id, url: d.url, title: d.title, date: d.date }));
  }
  if (result.tool === "get_financials") {
    if (!result.report) return [];
    const r = result.report;
    const out: SourceInfo[] = [{ source_id: r.source_id, url: r.url, title: r.title, date: r.date }];
    for (const l of result.lines) {
      out.push({
        source_id: l.source_id,
        url: r.url,
        title: `${r.title} ${l.account}(${l.basis}, ${r.fsDiv})`,
        date: r.date,
        fact:
          l.current !== null && l.previous !== null
            ? `${l.account}(${l.basis}) ${won(l.current)} — 전년 같은 기간 ${won(l.previous)} 대비 ${pct(l.yoyPct)}`
            : `${l.account}(${l.basis}) 값이 비어 비교하지 못했습니다.`,
      });
    }
    return out;
  }
  const out: SourceInfo[] = [];
  for (const d of result.decisionsInWindow) {
    out.push({
      source_id: d.source_id,
      url: d.url,
      title: d.title,
      date: d.date,
      fact:
        d.perShare === null
          ? undefined
          : d.previous
            ? `주당 ${won(d.perShare)}(${d.kind}) — 직전 같은 종류 ${won(d.previous.perShare)} 대비 ${pct(d.changePct)}`
            : `주당 ${won(d.perShare)}(${d.kind}) — 직전 같은 종류 배당 없음`,
    });
    if (d.previous) {
      out.push({
        source_id: d.previous.source_id,
        url: d.url,
        title: `직전 ${d.previous.kind} 배당(기준일 ${d.previous.recordDate})`,
        date: d.previous.recordDate,
        fact: `주당 ${won(d.previous.perShare)}`,
      });
    }
  }
  for (const d of result.earlierDecisions) {
    out.push({ source_id: d.source_id, url: d.url, title: d.title, date: d.date });
  }
  for (const h of result.history) {
    out.push({
      source_id: h.source_id,
      url: "",
      title: `${h.kind} 배당(기준일 ${h.recordDate})`,
      date: h.recordDate,
      fact: `주당 ${won(h.perShare)}`,
    });
  }
  return out;
}

/** LLM 에게 넘길 때는 url 을 뺍니다(판정에 쓸모없고 토큰만 늘어남). */
export function forLlm(result: ToolResult): Record<string, unknown> {
  return JSON.parse(JSON.stringify(result, (k, v) => (k === "url" ? undefined : v))) as Record<string, unknown>;
}
