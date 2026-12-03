import "server-only";
import { addDays, compact, daysBetween, fromDigits } from "@/lib/report/dates";
import {
  decodeDocument,
  disclosureKind,
  extractFields,
  isDividendDecisionTitle,
  unzip,
  type Correction,
  type DisclosureKind,
  type DocumentFields,
} from "@/lib/report/disclosure";

/**
 * 근거 확인 에이전트의 도구 셋(설계서 5.3 · 13.2)입니다.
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
  /**
   * 인용 대조용 글 묶음(13.2). LLM 의 quote 가 이 가운데 하나 안에 문자 그대로 있어야
   * 증거로 남습니다. 목록은 제목 · 날짜, 재무는 제목 · 숫자 문장, 본문은 본문 전체 · 뽑은 항목.
   */
  corpus: string[];
  /** 코드가 본문에서 읽은 보통주 1주당 배당금(무배당 0). 배당 판정 검사(13.1)가 봅니다. */
  dividendPerShare?: number | null;
  /** 재무 출처(`fin:...`)의 전년 같은 기간 대비 증감률(코드 계산). 판정 방향 검사가 봅니다. */
  yoyPct?: number | null;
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

// ─── 공시 본문 읽기(13.2) ────────────────────────────────────────────

export type DocFetch = { ok: true; html: string } | { ok: false; error: string };

/**
 * 한 번의 실행(주문 하나) 동안 공시 본문을 받아 두는 곳입니다.
 *
 * 같은 공시를 get_dividend 와 read_disclosure 가 둘 다 열어도 DART 에는 한 번만 묻고,
 * `fetched()` 가 실제로 받은 본문 수(평가의 read_calls)를 셉니다.
 */
export type DocReader = {
  fetch(rceptNo: string): Promise<DocFetch>;
  fetched(): number;
};

/** DART document.xml(zip) 한 건을 받아 본문 HTML 을 꺼냅니다. throw 안 함. */
export async function fetchDocumentHtml(rceptNo: string): Promise<DocFetch> {
  try {
    const url = new URL(`${DART_BASE}/document.xml`);
    url.searchParams.set("crtfc_key", dartKey());
    url.searchParams.set("rcept_no", rceptNo);
    const res = await fetch(url, { signal: AbortSignal.timeout(DART_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, error: `DART HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    const entries = unzip(buf);
    if (!entries || entries.length === 0) {
      // DART 는 오류(키 · 없는 접수번호 등)를 zip 이 아닌 글로 줍니다. 상태 코드만 남깁니다.
      const status = /<status>(\d+)<\/status>/.exec(buf.toString("utf-8"))?.[1] ?? "?";
      return { ok: false, error: `DART 본문 없음(status ${status})` };
    }
    // 본문은 `<접수번호>.xml`, 그 밖은 첨부입니다.
    const main = entries.find((e) => e.name.startsWith(rceptNo)) ?? entries[0];
    return { ok: true, html: decodeDocument(main.data) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function createDocReader(fetcher: (rceptNo: string) => Promise<DocFetch> = fetchDocumentHtml): DocReader {
  const cache = new Map<string, Promise<DocFetch>>();
  return {
    fetch(rceptNo) {
      let p = cache.get(rceptNo);
      if (!p) {
        p = fetcher(rceptNo);
        cache.set(rceptNo, p);
      }
      return p;
    },
    fetched: () => cache.size,
  };
}

export type ReadDisclosureResult = {
  tool: "read_disclosure";
  ok: boolean;
  source_id: string;
  title: string;
  date: string;
  url: string;
  kind: DisclosureKind;
  corrected: boolean;
  /** 코드가 뽑은 항목(13.2 표) */
  fields: Record<string, string | number | null>;
  /** 정정 공시의 정정항목 / 정정전 / 정정후 */
  corrections: Correction[];
  /** "그 밖" 공시만: 본문 앞쪽 2,000자 */
  excerpt?: string;
  error?: string;
  /** 아래 `_` 로 시작하는 칸은 LLM 에게 보내지 않습니다(forLlm) — 인용 대조 · 검사용 */
  _fullText?: string;
  _dividendPerShare?: number | null;
  _dividendKindRaw?: string | null;
};

/**
 * 도구 4. 공시 하나의 본문을 열어 코드가 항목을 뽑아 돌려줍니다.
 *
 * 🔴 어느 공시를 열 수 있는지(이번 실행 목록 · 구간 안)는 호출부(에이전트)가 먼저 거릅니다.
 * 여기서는 받은 공시 정보(접수번호 · 제목 · 날짜)를 그대로 믿습니다.
 */
export async function readDisclosure(item: DisclosureItem, reader: DocReader): Promise<ReadDisclosureResult> {
  const base = {
    tool: "read_disclosure" as const,
    source_id: item.source_id,
    title: item.title,
    date: item.date,
    url: item.url,
    kind: disclosureKind(item.title),
  };
  const doc = await reader.fetch(item.source_id);
  if (!doc.ok) return { ...base, ok: false, corrected: false, fields: {}, corrections: [], error: doc.error };
  const f: DocumentFields = extractFields(doc.html, item.title);
  return {
    ...base,
    ok: true,
    kind: f.kind,
    corrected: f.corrected,
    fields: f.fields,
    corrections: f.corrections,
    ...(f.excerpt !== null ? { excerpt: f.excerpt } : {}),
    _fullText: f.fullText,
    _dividendPerShare: f.kind === "dividend_decision" ? f.dividendPerShare : undefined,
    _dividendKindRaw: f.dividendKindRaw,
  };
}

// ─── 도구 3. 배당 ────────────────────────────────────────────────────

export type DividendDecision = DisclosureItem & {
  /** 본문에서 읽은 배당 종류(결산 · 중간 · 분기). 못 읽으면 null */
  kind: string | null;
  /** 본문에서 읽은 보통주 1주당 배당금(무배당 0). 못 읽으면 null */
  perShare: number | null;
  recordDate: string | null;
  readError?: string;
};

export type DividendDecisionInWindow = DividendDecision & {
  /** 직전 같은 종류 배당결정(구간 전 · 구간 안 모두에서 찾음) */
  previous: { source_id: string; date: string; kind: string; perShare: number } | null;
  changePct: number | null;
  direction: "up" | "down" | "flat" | null;
};

export type DividendResult = {
  tool: "get_dividend";
  ok: boolean;
  since: string;
  until: string;
  /** 구간 안 배당결정 공시(본문에서 금액을 읽음) */
  decisionsInWindow: DividendDecisionInWindow[];
  /** 구간 전 약 1년 안 배당결정 공시(배당을 정하는 때 · 직전 금액을 보려는 것) */
  earlierDecisions: DividendDecision[];
  error?: string;
  /** 인용 대조용 본문(접수번호 → 본문 글). LLM 에게 보내지 않습니다. */
  _texts?: Record<string, string>;
};

/** 구간 전 몇 일까지 지난 배당결정을 볼지(결산 배당이 1년에 한 번이라 1년 + 여유) */
const DIVIDEND_LOOKBACK_DAYS = 400;
/** 한 번에 여는 배당결정 본문 수 상한(분기배당 회사도 구간 안 + 1년치가 들어가게) */
const DIVIDEND_MAX_BODIES = 10;

/** 배당 종류 글을 결산 · 중간 · 분기로 맞춥니다(같은 종류끼리만 비교, 5.2.1). */
export function dividendKind(raw: string): string {
  if (raw.includes("분기")) return "분기";
  if (raw.includes("중간")) return "중간";
  if (raw.includes("결산") || raw.includes("기말")) return "결산";
  return raw.trim() || "기타";
}

/**
 * 도구 3. 구간 안 배당결정 공시와 그 주당 배당금, 직전 같은 종류 배당과의 비교.
 *
 * 🔴 주당 배당금은 KIS 가 아니라 **배당결정 공시 본문**에서 읽습니다(13.2). 1차 채점에서
 * KIS 키 문제로 금액이 비어 배당 8건 중 5건이 "아직 모름" 이 된 것을 없애려는 것입니다.
 * 직전 같은 종류 배당도 구간 전 약 1년의 배당결정 본문에서 읽습니다. 증감률은 코드 계산.
 * "(자회사의 주요경영사항)" 배당결정은 자회사 것이라 뺍니다.
 */
export async function getDividend(
  corpCode: string,
  since: string,
  until: string,
  reader: DocReader,
): Promise<DividendResult> {
  const base = { tool: "get_dividend" as const, since, until };
  const list = await fetchDartList(corpCode, addDays(since, -DIVIDEND_LOOKBACK_DAYS), until, "I");
  if (!list.ok) return { ...base, ok: false, decisionsInWindow: [], earlierDecisions: [], error: list.error };

  const all = list.items.filter((d) => isDividendDecisionTitle(d.title));
  // 구간 안은 모두, 구간 전은 최근 것부터 상한까지 엽니다.
  const inWin = all.filter((d) => d.date >= since);
  const before = all.filter((d) => d.date < since).slice(-Math.max(0, DIVIDEND_MAX_BODIES - inWin.length));
  const texts: Record<string, string> = {};

  const read = async (d: DisclosureItem): Promise<DividendDecision> => {
    const r = await readDisclosure(d, reader);
    if (!r.ok) return { ...d, kind: null, perShare: null, recordDate: null, readError: r.error };
    if (r._fullText) texts[d.source_id] = r._fullText;
    return {
      ...d,
      kind: r._dividendKindRaw ? dividendKind(r._dividendKindRaw) : null,
      perShare: r._dividendPerShare ?? null,
      recordDate: typeof r.fields["배당기준일"] === "string" ? (r.fields["배당기준일"] as string) : null,
    };
  };
  const earlier = await Promise.all(before.map(read));
  const current = await Promise.all(inWin.map(read));

  const known = [...earlier, ...current].filter((d) => d.kind !== null && d.perShare !== null);
  const decisionsInWindow: DividendDecisionInWindow[] = current.map((d) => {
    const prev =
      d.kind === null
        ? undefined
        : known
            .filter((k) => k.kind === d.kind && k.source_id !== d.source_id && k.date < d.date)
            .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))[0];
    const change = yoy(d.perShare, prev?.perShare ?? null);
    return {
      ...d,
      previous: prev ? { source_id: prev.source_id, date: prev.date, kind: prev.kind!, perShare: prev.perShare! } : null,
      changePct: change.yoyPct,
      direction: change.direction,
    };
  });

  return { ...base, ok: true, decisionsInWindow, earlierDecisions: earlier, _texts: texts };
}

// ─── 출처 모으기 ─────────────────────────────────────────────────────

export type ToolResult = DisclosuresResult | FinancialsResult | DividendResult | ReadDisclosureResult;

const won = (n: number) => `${n.toLocaleString("ko-KR")}원`;
const pct = (p: number | null) => (p === null ? "증감률 계산 불가" : `${p > 0 ? "+" : ""}${p.toFixed(1)}%`);

const fieldLines = (fields: Record<string, string | number | null>) =>
  Object.entries(fields)
    .filter(([, v]) => v !== null && v !== "")
    .map(([k, v]) => `${k}: ${v}`);

const dividendFact = (perShare: number | null, kind: string | null) =>
  perShare === null ? undefined : `주당 ${won(perShare)}${kind ? `(${kind})` : ""}`;

/**
 * 도구 결과에서 판정의 출처로 쓸 수 있는 id 와 인용 대조용 글을 모읍니다.
 * 검사(5.4 · 13.1 · 13.2)는 LLM 이 든 `source_id` 가 여기 있는지, quote 가 그 글 안에 있는지 봅니다.
 */
export function sourcesOf(result: ToolResult): SourceInfo[] {
  if (result.tool === "list_disclosures") {
    return result.items.map((d) => ({
      source_id: d.source_id,
      url: d.url,
      title: d.title,
      date: d.date,
      // LLM 이 본 JSON 꼴 그대로 옮겨도 맞도록 그 글도 넣습니다.
      corpus: [d.title, d.date, JSON.stringify({ source_id: d.source_id, title: d.title, date: d.date })],
    }));
  }
  if (result.tool === "get_financials") {
    if (!result.report) return [];
    const r = result.report;
    const out: SourceInfo[] = [
      { source_id: r.source_id, url: r.url, title: r.title, date: r.date, corpus: [r.title, r.date, r.period] },
    ];
    for (const l of result.lines) {
      const fact =
        l.current !== null && l.previous !== null
          ? `${l.account}(${l.basis}) ${won(l.current)} — 전년 같은 기간 ${won(l.previous)} 대비 ${pct(l.yoyPct)}`
          : `${l.account}(${l.basis}) 값이 비어 비교하지 못했습니다.`;
      const title = `${r.title} ${l.account}(${l.basis}, ${r.fsDiv})`;
      out.push({
        source_id: l.source_id,
        url: r.url,
        title,
        date: r.date,
        fact,
        // LLM 이 본 꼴(JSON 의 날 숫자)로 옮겨도 맞도록 그 글도 넣습니다.
        corpus: [title, fact, JSON.stringify(l)],
        yoyPct: l.current !== null && l.previous !== null ? l.yoyPct : null,
      });
    }
    return out;
  }
  if (result.tool === "read_disclosure") {
    if (!result.ok) return [];
    const isDividend = result.kind === "dividend_decision";
    return [
      {
        source_id: result.source_id,
        url: result.url,
        title: result.title,
        date: result.date,
        fact: isDividend ? dividendFact(result._dividendPerShare ?? null, result._dividendKindRaw ?? null) : undefined,
        corpus: [
          result.title,
          result.date,
          result._fullText ?? "",
          ...fieldLines(result.fields),
          JSON.stringify(forLlmValue(result)),
          ...result.corrections.map((c) => `${c.item}: ${c.before} → ${c.after}`),
        ],
        ...(isDividend ? { dividendPerShare: result._dividendPerShare ?? null } : {}),
      },
    ];
  }
  const texts = result._texts ?? {};
  const decisionSource = (d: DividendDecision, extraFact?: string): SourceInfo => ({
    source_id: d.source_id,
    url: d.url,
    title: d.title,
    date: d.date,
    fact: extraFact ?? dividendFact(d.perShare, d.kind),
    corpus: [d.title, d.date, texts[d.source_id] ?? "", JSON.stringify(forLlmValue(d))],
    dividendPerShare: d.perShare,
  });
  const out: SourceInfo[] = [];
  for (const d of result.decisionsInWindow) {
    const fact =
      d.perShare === null
        ? undefined
        : d.previous
          ? `주당 ${won(d.perShare)}(${d.kind}) — 직전 같은 종류 ${won(d.previous.perShare)} 대비 ${pct(d.changePct)}`
          : `주당 ${won(d.perShare)}(${d.kind}) — 직전 같은 종류 배당결정 없음`;
    out.push(decisionSource(d, fact));
  }
  for (const d of result.earlierDecisions) out.push(decisionSource(d));
  return out;
}

const forLlmValue = (v: unknown) =>
  JSON.parse(JSON.stringify(v, (k, val) => (k === "url" || k.startsWith("_") ? undefined : val))) as unknown;

/** LLM 에게 넘길 때는 url 과 `_` 로 시작하는 내부 칸(본문 전체 등)을 뺍니다. */
export function forLlm(result: ToolResult): Record<string, unknown> {
  return forLlmValue(result) as Record<string, unknown>;
}
