import "server-only";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import {
  generateWithTools,
  REPORT_SAFETY_LINE,
  SAFETY_RULES,
  type FunctionCall,
  type FunctionDeclaration,
  type GeminiContent,
  type GeminiPart,
} from "@/lib/gemini";
import { reasonLabel } from "@/lib/rationale";
import { checkWindow, type CheckWindow } from "@/lib/report/dates";
import { criterionFor, CRITERIA_TABLE, type Criterion, type ToolName, type Verdict } from "@/lib/report/criteria";
import { disclosureKind, quoteFound } from "@/lib/report/disclosure";
import {
  createDocReader,
  forLlm,
  getDividend,
  getFinancials,
  listDisclosures,
  readDisclosure,
  sourcesOf,
  type DisclosureItem,
  type DocReader,
  type SourceInfo,
  type ToolResult,
} from "@/lib/report/tools";

/**
 * 근거 확인 에이전트(설계서 5.4 · 5.5 · 13절) — 주문 하나 = 그래프 실행 하나.
 *
 *   openTools(코드) → llm(Gemini 함수 호출) ⇄ tools(코드) → verify(코드) → END
 *
 * 🔴 LLM 이 하는 일은 "도구를 고르고, 열 공시를 고르고, 결과를 읽고, 판정 JSON 을 쓰는 것"
 * 뿐입니다. 어떤 도구를 열지(openTools), 호출을 몇 번까지 허락할지, 어느 공시를 열 수 있는지,
 * 판정의 출처와 인용이 진짜인지(verify), 화면에 쓸 숫자는 모두 코드가 정합니다. 그래프
 * 실행 하나가 라우트 호출 하나 안에서 끝나므로 체크포인터는 두지 않습니다.
 */

/** 도구 호출 최대 횟수(5.4). read_disclosure 한 번도 한 번입니다(13.2). */
export const MAX_TOOL_CALLS = 4;
/** LLM 호출 상한. 도구 4번 + 답 1번 + 여유 1번 — 고리가 끝나지 않는 경우를 막습니다. */
const MAX_LLM_CALLS = 6;
/** 기준선이 코드 규칙으로 여는 본문 수(13.4) */
export const BASELINE_MAX_READS = 4;
const SUMMARY_MAX = 300;
const QUOTE_MAX = 200;

export type CheckInput = {
  stockCode: string;
  stockName: string;
  /** DART 고유번호. 우선주처럼 매핑이 없으면 null 입니다. */
  corpCode: string | null;
  /** 매수일(한국 날짜 YYYY-MM-DD) */
  orderDate: string;
  /** 기준일. 운영은 오늘, 평가는 주문마다 정해 둔 날 */
  asOf: string;
  reasonType: string | null;
  reasonMemo: string | null;
  side?: "buy" | "sell";
};

export type EvidenceItem = {
  source_id: string;
  url: string;
  title: string;
  /** LLM 이 출처에서 옮긴 글(출처 글과 대조해 맞는 것만 남음) */
  quote: string;
  /** 코드가 도구 결과로 만든 숫자 문장(화면은 이 값을 씀) */
  fact: string | null;
};

export type CheckResult = {
  verdict: Verdict | null;
  summary: string;
  evidence: EvidenceItem[];
  toolCalls: number;
  llmCalls: number;
  /** 실제로 받은 공시 본문 수(read_disclosure · get_dividend · 기준선 읽기 모두) */
  readCalls: number;
  ms: number;
  /** 도구 결과에 없는 source_id 를 든 수(5.4 검사에 걸린 수) */
  fabricated: number;
  /** 출처 글에 문자 그대로 없어 버린 인용 수(13.2) */
  droppedQuotes: number;
  /** failed: LLM 호출 · 답 읽기가 실패해 다시 확인할 수 있음 */
  status: "done" | "failed";
  error?: string;
  toolsUsed: ToolName[];
  window: CheckWindow | null;
};

export type ToolContext = CheckWindow & { corpCode: string; stockCode: string };

/** 도구 하나를 실행할 때 필요한 것. `item` 은 read_disclosure 가 열 공시(코드가 허락한 것). */
export type ToolEnv = { ctx: ToolContext; reader: DocReader; item?: DisclosureItem };

export type AgentDeps = {
  llm: typeof generateWithTools;
  runTool: (name: ToolName, env: ToolEnv) => Promise<ToolResult>;
  /** 실행 하나마다 새 본문 보관소(같은 공시를 두 번 받지 않고, 받은 수를 셈) */
  createReader: () => DocReader;
};

/** 실제 도구 실행. 확인 구간은 코드가 정해 넘기므로 LLM 은 날짜를 고르지 않습니다. */
export function runTool(name: ToolName, env: ToolEnv): Promise<ToolResult> {
  const { ctx, reader } = env;
  if (name === "list_disclosures") return listDisclosures(ctx.corpCode, ctx.since, ctx.until);
  if (name === "get_financials") return getFinancials(ctx.corpCode, ctx.since, ctx.until);
  if (name === "get_dividend") return getDividend(ctx.corpCode, ctx.since, ctx.until, reader);
  return readDisclosure(env.item!, reader);
}

const DEFAULT_DEPS: AgentDeps = { llm: generateWithTools, runTool, createReader: () => createDocReader() };

// 🔴 read_disclosure 말고는 도구에 인자를 두지 않습니다. 확인 구간을 LLM 이 고르게 하면
// 구간 밖 공시를 끌어올 수 있고, 같은 주문을 다시 돌렸을 때 답이 달라집니다.
// read_disclosure 의 인자도 접수번호 하나뿐이고, 이번 실행 목록에 있는 것만 엽니다.
export const DECLARATIONS: Record<ToolName, FunctionDeclaration> = {
  list_disclosures: {
    name: "list_disclosures",
    description:
      "확인 구간(매수일 다음 날 ~ 기준일) 안 거래소공시의 제목 · 날짜 · 접수번호(source_id)를 오래된 것부터 돌려줍니다. 잠정실적 · 배당결정 · 수주 · 계약 · 증설 공시가 여기 나옵니다.",
  },
  get_financials: {
    name: "get_financials",
    description:
      "확인 구간 안 첫 정기 실적 보고서(분기 · 반기 · 사업보고서)의 매출액 · 영업이익과 전년 같은 기간 값, 증감률을 돌려줍니다. 증감률은 코드가 계산한 값입니다.",
  },
  get_dividend: {
    name: "get_dividend",
    description:
      "확인 구간 안 배당결정 공시와 본문에서 읽은 보통주 1주당 배당금 · 배당 종류, 직전 같은 종류(결산 · 중간 · 분기) 배당과의 증감률, 구간 전 약 1년의 배당결정 공시와 그 금액을 돌려줍니다.",
  },
  read_disclosure: {
    name: "read_disclosure",
    description:
      "list_disclosures 또는 get_dividend 가 돌려준 확인 구간 안 공시 하나의 본문을 열어, 코드가 뽑은 항목을 돌려줍니다. 배당결정: 배당 종류 · 1주당 배당금 · 시가배당률 · 기준일. 공급계약 체결 · 해지 · 정정: 계약명 · 계약상대 · 계약금액 · 계약기간 · 해지 사유 · 정정 사항. 신규시설투자: 투자대상 · 투자금액 · 투자기간. 그 밖: 본문 앞쪽 2,000자.",
    parameters: {
      type: "object",
      properties: {
        rcept_no: {
          type: "string",
          description: "열 공시의 접수번호(목록 결과의 source_id, 숫자 14자리)",
        },
      },
      required: ["rcept_no"],
    },
  },
};

// ─── 프롬프트 ───────────────────────────────────────────────────────

const ANSWER_FORMAT = `## 답 형식
아래 JSON 하나로만 답하십시오. 코드 블록이나 설명 글을 붙이지 마십시오.
{"verdict": "confirmed | contradicted | unknown 중 하나", "summary": "한국어 한두 문장", "evidence": [{"source_id": "도구 결과의 source_id 를 그대로", "quote": "그 출처의 제목 · 본문 · 항목 값을 글자 그대로 옮긴 짧은 글"}]}
- confirmed · contradicted 이면 evidence 를 1개 이상 답니다. unknown 이면 비워도 됩니다.
- source_id 는 도구 결과에 나온 값만 씁니다. 도구 결과에 없는 출처를 들면 판정 전체를 버립니다.
- quote 는 그 출처의 글을 바꾸지 말고 그대로 옮기십시오. 출처 글에 그대로 없는 인용은 코드가 버립니다.
- 배당 근거를 confirmed · contradicted 로 판정하려면 주당 배당금 숫자가 있는 배당결정 공시를 증거로 드십시오.
- summary 는 "근거로 든 '실적 개선' 은 2024년 3분기 보고서에서 확인됩니다" 꼴로, 근거로 든 사실에 대해서만 씁니다. 매수가 잘됐다 · 잘못됐다고 쓰지 않습니다.`;

/**
 * 시스템 지시문. 에이전트와 기준선(평가 9절 3 · 13.4)이 판정 기준 · 금지 규칙 · 답 형식을
 * **같은 글로** 쓰고, "일하는 방법" 만 다릅니다 — 둘의 차이가 구조에서만 나오게.
 */
export function systemPrompt(mode: "agent" | "baseline"): string {
  const howTo =
    mode === "agent"
      ? `## 일하는 방법
- 확인 구간은 코드가 정해 두었습니다. list_disclosures · get_financials · get_dividend 는 인자가 없습니다.
- read_disclosure 는 접수번호(rcept_no) 하나만 받습니다. list_disclosures · get_dividend 결과에 나온 구간 안 공시만 열 수 있고, 그 밖의 번호는 거절됩니다. 제목만으로 메모의 사실(계약 상대 · 사업명 · 금액 등)과 같은 건인지 모를 때 여십시오.
- 필요한 도구만 부르십시오. 도구 호출은 read_disclosure 를 포함해 모두 ${MAX_TOOL_CALLS}번까지입니다.
- 도구를 다 본 뒤 답을 씁니다.`
      : `## 일하는 방법
- 확인 구간의 도구 결과와, 코드가 골라 연 공시 본문 항목(read_disclosure)이 아래 글에 이미 들어 있습니다. 그것만 보고 판정하십시오.`;

  return `당신은 모의투자 사용자가 주문할 때 남긴 근거가 그 뒤에 나온 공시 · 재무 숫자로 확인됐는지 대조하는 역할입니다.

${SAFETY_RULES}
${REPORT_SAFETY_LINE}

## 판정 값
- confirmed: 근거로 든 사실이 이후 공시 · 숫자로 뒷받침됨
- contradicted: 이후 공시 · 숫자가 근거와 반대
- unknown: 확인할 공시가 아직 안 나왔거나, 증거가 약함

## 판정 기준
${CRITERIA_TABLE}

${howTo}
- 판정은 도구 결과에 나온 공시 제목 · 본문 항목 · 날짜 · 숫자로만 합니다. 알고 있는 지식이나 뉴스 기사는 증거로 쓰지 않습니다.
- 증감률 같은 숫자는 직접 계산하지 말고 도구 결과의 값을 그대로 옮기십시오.
- 공시로 메모의 사실을 알 수 없으면 unknown 입니다.

${ANSWER_FORMAT}`;
}

/** 주문 한 건을 설명하는 사용자 글. 정답 · 평가용 값은 절대 넣지 않습니다. */
export function orderPrompt(input: CheckInput, window: CheckWindow, criterion: Criterion): string {
  const memo = input.reasonMemo?.trim() ? `"${input.reasonMemo.trim()}"` : "(메모 없음)";
  return `## 확인할 주문
- 종목: ${input.stockName}(${input.stockCode})
- 매수일: ${input.orderDate}
- 확인 구간: ${window.since} ~ ${window.until}
- 근거 유형: ${input.reasonType}(${reasonLabel(input.reasonType)})
- 메모: ${memo}
- 쓸 수 있는 도구: ${criterion.tools.join(", ")}`;
}

// ─── 답 읽기 · 검사 ─────────────────────────────────────────────────

export type RawAnswer = {
  verdict: string;
  summary: string;
  evidence: Array<{ source_id: string; quote: string }>;
};

/** LLM 글에서 JSON 답을 꺼냅니다. 코드 블록으로 감싸 오는 경우도 받습니다. 못 읽으면 null. */
export function parseAnswer(text: string): RawAnswer | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    if (typeof obj.verdict !== "string") return null;
    const evidence = Array.isArray(obj.evidence) ? obj.evidence : [];
    return {
      verdict: obj.verdict.trim(),
      summary: typeof obj.summary === "string" ? obj.summary.trim() : "",
      evidence: evidence
        .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
        .map((e) => ({
          source_id: String(e.source_id ?? "").trim(),
          quote: typeof e.quote === "string" ? e.quote.trim() : "",
        })),
    };
  } catch {
    return null;
  }
}

export type Verified = {
  verdict: Verdict;
  summary: string;
  evidence: EvidenceItem[];
  fabricated: number;
  droppedQuotes: number;
};

const FABRICATED_SUMMARY = "도구 결과에 없는 출처를 든 판정이라 보류했습니다.";
const NO_EVIDENCE_SUMMARY = "판정의 증거로 든 공시 · 숫자가 없어 보류했습니다.";
const QUOTE_MISMATCH_SUMMARY = "증거로 옮긴 글이 출처 공시에 그대로 없어 판정을 보류했습니다.";
const NO_DIVIDEND_AMOUNT_SUMMARY = "주당 배당금 숫자가 있는 배당결정 공시가 증거에 없어 판정을 보류했습니다.";

/**
 * 판정 뒤 코드 검사(5.4 · 13.1 · 13.2).
 *
 * 1. `evidence` 의 `source_id` 가 이번 실행의 도구 결과에 없으면 판정을 버리고 `unknown`.
 *    — LLM 이 그럴듯한 접수번호를 지어내도 화면에 "확인됨" 으로 나가지 않게.
 * 2. `quote` 가 그 출처 글(목록 제목 · 재무 숫자 문장 · 공시 본문 · 뽑은 항목)에 문자 그대로
 *    없으면 그 증거만 버립니다(공백 차이는 무시, 숫자 사이 공백은 그대로).
 * 3. `confirmed` · `contradicted` 인데 남은 증거가 0개면 `unknown`.
 * 4. 🔴 `dividend` 근거의 `confirmed` · `contradicted` 는 코드가 읽은 주당 배당금 숫자(0 포함)가
 *    있는 출처가 증거에 하나 이상 있어야 합니다. 없으면 `unknown`(1차 g13 — "배당결정 공시가
 *    있다" 만으로 확인됨을 준 고장).
 * 5. 화면 숫자(`fact`)와 링크는 LLM 글이 아니라 도구 결과(`sources`)에서 붙입니다.
 */
export function verifyAnswer(
  raw: RawAnswer | null,
  sources: Record<string, SourceInfo>,
  reasonType: string | null = null,
): Verified {
  if (!raw) {
    return { verdict: "unknown", summary: "답을 읽지 못해 판정을 보류했습니다.", evidence: [], fabricated: 0, droppedQuotes: 0 };
  }

  const known = raw.evidence.filter((e) => e.source_id && Object.hasOwn(sources, e.source_id));
  const fabricated = raw.evidence.length - known.length;
  // 🔴 재무 출처(`fin:...`)는 숫자를 코드가 계산하고 화면도 코드 값(`fact`)만 씁니다. LLM 이
  // 그 숫자를 자기 말로 옮긴 인용까지 문자 대조로 버리면 맞는 판정이 보류됩니다(2차 채점에서
  // 실적 판정이 모두 이렇게 보류됨). 그래서 재무 출처는 문자 대조 대신 **방향**을 봅니다:
  // 확인됨의 증거면 코드 증감률이 +, 어긋남의 증거면 − 여야 하고, 숫자가 없으면 버립니다.
  const finAgrees = (id: string): boolean => {
    const y = sources[id].yoyPct;
    if (typeof y !== "number") return false;
    if (raw.verdict === "confirmed") return y > 0;
    if (raw.verdict === "contradicted") return y < 0;
    return true;
  };
  const quoted = known.filter((e) =>
    e.source_id.startsWith("fin:") ? finAgrees(e.source_id) : quoteFound(e.quote, sources[e.source_id].corpus),
  );
  const droppedQuotes = known.length - quoted.length;
  const evidence: EvidenceItem[] = quoted.map((e) => {
    const s = sources[e.source_id];
    return {
      source_id: e.source_id,
      url: s.url,
      title: s.title,
      quote: e.quote.slice(0, QUOTE_MAX),
      fact: s.fact ?? null,
    };
  });

  // 에이전트가 고를 수 있는 판정은 셋뿐입니다. not_checkable 은 코드만 정합니다.
  const verdict: Verdict =
    raw.verdict === "confirmed" || raw.verdict === "contradicted" ? raw.verdict : "unknown";
  const summary = raw.summary.slice(0, SUMMARY_MAX);
  const hold = (s: string): Verified => ({ verdict: "unknown", summary: s, evidence, fabricated, droppedQuotes });

  if (fabricated > 0) return hold(FABRICATED_SUMMARY);
  if (verdict !== "unknown" && evidence.length === 0) {
    return hold(droppedQuotes > 0 ? QUOTE_MISMATCH_SUMMARY : NO_EVIDENCE_SUMMARY);
  }
  if (
    verdict !== "unknown" &&
    reasonType === "dividend" &&
    !evidence.some((e) => typeof sources[e.source_id].dividendPerShare === "number")
  ) {
    return hold(NO_DIVIDEND_AMOUNT_SUMMARY);
  }
  return {
    verdict,
    summary: summary || "근거로 든 사실을 확인할 공시가 아직 없습니다.",
    evidence,
    fabricated: 0,
    droppedQuotes,
  };
}

// ─── 시작 전 판단(코드) ─────────────────────────────────────────────

type Opening =
  | { kind: "fixed"; result: Omit<CheckResult, "ms"> }
  | { kind: "run"; criterion: Criterion; window: CheckWindow; ctx: ToolContext };

/** 에이전트를 부를지, 어떤 도구를 열지 코드가 정합니다. 부르지 않으면 LLM 호출 0. */
function open(input: CheckInput): Opening {
  const criterion = criterionFor(input.reasonType, input.side ?? "buy");
  const window = checkWindow(input.orderDate, input.asOf);
  const fixed = (verdict: Verdict | null, summary: string): Opening => ({
    kind: "fixed",
    result: {
      verdict,
      summary,
      evidence: [],
      toolCalls: 0,
      llmCalls: 0,
      readCalls: 0,
      fabricated: 0,
      droppedQuotes: 0,
      status: "done",
      toolsUsed: [],
      window,
    },
  });

  if (!criterion.runAgent) return fixed(criterion.fixedVerdict, criterion.fixedSummary);
  if (!window) return fixed("unknown", "매수 다음 날부터 확인합니다. 아직 확인 구간이 없습니다.");
  if (!input.corpCode) return fixed("unknown", "이 종목은 DART 회사 코드가 없어 공시로 확인할 수 없습니다.");
  return {
    kind: "run",
    criterion,
    window,
    ctx: { ...window, corpCode: input.corpCode, stockCode: input.stockCode },
  };
}

/**
 * 출처를 모읍니다. 같은 접수번호가 목록 · 배당 · 본문 여러 도구에서 오면 하나로 합칩니다
 * (인용 대조 글은 모두 합치고, 금액 · 숫자 문장은 있는 쪽을 씀).
 */
function mergeSources(target: Record<string, SourceInfo>, list: SourceInfo[]) {
  for (const src of list) {
    const prev = target[src.source_id];
    target[src.source_id] = prev
      ? {
          ...prev,
          ...src,
          corpus: [...prev.corpus, ...src.corpus],
          fact: src.fact ?? prev.fact,
          dividendPerShare: src.dividendPerShare ?? prev.dividendPerShare,
        }
      : src;
  }
}

/** 도구 결과 가운데 read_disclosure 로 열어도 되는 공시(이번 실행 목록 · 구간 안) */
function openableOf(result: ToolResult): DisclosureItem[] {
  if (result.tool === "list_disclosures") return result.items;
  if (result.tool === "get_dividend") {
    return result.decisionsInWindow.map(({ source_id, title, date, url }) => ({ source_id, title, date, url }));
  }
  return [];
}

// ─── 그래프 ─────────────────────────────────────────────────────────

const AgentState = Annotation.Root({
  input: Annotation<CheckInput>(),
  window: Annotation<CheckWindow | null>(),
  ctx: Annotation<ToolContext | null>(),
  criterion: Annotation<Criterion | null>(),
  contents: Annotation<GeminiContent[]>(),
  pending: Annotation<FunctionCall[]>(),
  /** 도구 결과(같은 도구 · 같은 공시를 다시 부르면 이것을 돌려줌). read_disclosure 는 접수번호별 */
  results: Annotation<Record<string, ToolResult>>(),
  sources: Annotation<Record<string, SourceInfo>>(),
  /** read_disclosure 로 열 수 있는 공시(접수번호 → 목록 항목) */
  openable: Annotation<Record<string, DisclosureItem>>(),
  toolCalls: Annotation<number>(),
  llmCalls: Annotation<number>(),
  toolsUsed: Annotation<ToolName[]>(),
  answerText: Annotation<string | null>(),
  llmError: Annotation<string | null>(),
  result: Annotation<Omit<CheckResult, "ms"> | null>(),
});

type S = typeof AgentState.State;

function buildGraph(deps: AgentDeps, reader: DocReader) {
  const openTools = async (s: S): Promise<Partial<S>> => {
    const o = open(s.input);
    if (o.kind === "fixed") return { result: o.result, window: o.result.window };
    return {
      criterion: o.criterion,
      window: o.window,
      ctx: o.ctx,
      contents: [{ role: "user", parts: [{ text: orderPrompt(s.input, o.window, o.criterion) }] }],
    };
  };

  const llm = async (s: S): Promise<Partial<S>> => {
    // 🔴 한도에 닿으면 도구를 닫고(mode NONE) 지금까지의 증거로 답하게 합니다.
    const force = s.toolCalls >= MAX_TOOL_CALLS;
    const r = await deps.llm(
      s.contents,
      s.criterion!.tools.map((t) => DECLARATIONS[t]),
      "report_check",
      { mode: force ? "NONE" : "AUTO", systemInstruction: systemPrompt("agent") },
    );
    const llmCalls = s.llmCalls + 1;
    if (!r.ok) return { llmCalls, llmError: r.reason };
    if (r.kind === "calls") {
      if (force) return { llmCalls, llmError: "도구 호출 한도 뒤에도 도구를 불렀습니다." };
      return { llmCalls, contents: [...s.contents, r.modelContent], pending: r.calls };
    }
    return { llmCalls, contents: [...s.contents, r.modelContent], pending: [], answerText: r.text };
  };

  const tools = async (s: S): Promise<Partial<S>> => {
    const results = { ...s.results };
    const sources = { ...s.sources };
    const openable = { ...s.openable };
    const toolsUsed = [...s.toolsUsed];
    let toolCalls = s.toolCalls;
    const parts: GeminiPart[] = [];

    for (const call of s.pending) {
      const name = call.name as ToolName;
      let response: Record<string, unknown>;
      const rceptNo = name === "read_disclosure" ? String(call.args.rcept_no ?? "").trim() : "";
      if (!s.criterion!.tools.includes(name)) {
        response = { error: "이 근거 유형에서는 열리지 않은 도구입니다." };
      } else if (name === "read_disclosure" && !Object.hasOwn(openable, rceptNo)) {
        // 🔴 목록에 없는 접수번호 · 구간 밖 공시는 열지 않습니다(13.2). 호출 수에도 넣지 않습니다.
        response = {
          error: "list_disclosures · get_dividend 결과에 나온 확인 구간 안 접수번호만 열 수 있습니다.",
        };
      } else if (toolCalls >= MAX_TOOL_CALLS) {
        response = { error: `도구 호출 한도(${MAX_TOOL_CALLS}번)에 닿았습니다. 지금까지의 결과로 답하십시오.` };
      } else {
        toolCalls++;
        // 같은 도구(같은 공시)를 다시 부르면 같은 결과를 돌려줍니다. 호출 수는 셉니다.
        const key = name === "read_disclosure" ? `read_disclosure:${rceptNo}` : name;
        const res =
          results[key] ?? (await deps.runTool(name, { ctx: s.ctx!, reader, item: openable[rceptNo] }));
        results[key] = res;
        toolsUsed.push(name);
        mergeSources(sources, sourcesOf(res));
        for (const d of openableOf(res)) openable[d.source_id] = d;
        response = forLlm(res);
      }
      parts.push({ functionResponse: { ...(call.id ? { id: call.id } : {}), name: call.name, response } });
    }

    return {
      contents: [...s.contents, { role: "user", parts }],
      pending: [],
      results,
      sources,
      openable,
      toolsUsed,
      toolCalls,
    };
  };

  const verify = async (s: S): Promise<Partial<S>> => {
    const raw = s.answerText ? parseAnswer(s.answerText) : null;
    const v = verifyAnswer(raw, s.sources, s.input.reasonType);
    const failed = s.llmError !== null || raw === null;
    return {
      result: {
        verdict: v.verdict,
        summary: s.llmError ? "확인을 마치지 못했습니다. [다시 확인] 을 눌러 주십시오." : v.summary,
        evidence: v.evidence,
        toolCalls: s.toolCalls,
        llmCalls: s.llmCalls,
        readCalls: reader.fetched(),
        fabricated: v.fabricated,
        droppedQuotes: v.droppedQuotes,
        status: failed ? "failed" : "done",
        error: s.llmError ?? (raw === null ? "답 JSON 을 읽지 못함" : undefined),
        toolsUsed: s.toolsUsed,
        window: s.window,
      },
    };
  };

  const afterLlm = (s: S) => {
    if (s.llmError !== null || s.answerText !== null) return "verify";
    if (s.pending.length > 0 && s.llmCalls < MAX_LLM_CALLS) return "tools";
    return "verify";
  };

  return new StateGraph(AgentState)
    .addNode("openTools", openTools)
    .addNode("llm", llm)
    .addNode("tools", tools)
    .addNode("verify", verify)
    .addEdge(START, "openTools")
    .addConditionalEdges("openTools", (s: S) => (s.result ? END : "llm"), ["llm", END])
    .addConditionalEdges("llm", afterLlm, ["tools", "verify"])
    .addEdge("tools", "llm")
    .addEdge("verify", END)
    .compile();
}

const failedResult = (input: CheckInput, err: unknown, started: number): CheckResult => ({
  verdict: "unknown",
  summary: "확인을 마치지 못했습니다. [다시 확인] 을 눌러 주십시오.",
  evidence: [],
  toolCalls: 0,
  llmCalls: 0,
  readCalls: 0,
  fabricated: 0,
  droppedQuotes: 0,
  status: "failed",
  error: err instanceof Error ? err.message : String(err),
  toolsUsed: [],
  window: checkWindow(input.orderDate, input.asOf),
  ms: Date.now() - started,
});

/**
 * 주문 하나의 근거를 확인합니다. **throw하지 않습니다**(도구 · LLM 이 이미 안 던지고,
 * 그래프 자체 오류도 여기서 `failed` 로 바꿉니다).
 *
 * `deps` 는 시험에서 가짜 LLM · 도구를 넣으려고 둡니다.
 */
export async function checkOrder(input: CheckInput, deps: AgentDeps = DEFAULT_DEPS): Promise<CheckResult> {
  const started = Date.now();
  try {
    const graph = buildGraph(deps, deps.createReader());
    const final = await graph.invoke(
      {
        input,
        window: null,
        ctx: null,
        criterion: null,
        contents: [],
        pending: [],
        results: {},
        sources: {},
        openable: {},
        toolCalls: 0,
        llmCalls: 0,
        toolsUsed: [],
        answerText: null,
        llmError: null,
        result: null,
      },
      { recursionLimit: 30 },
    );
    return { ...final.result!, ms: Date.now() - started };
  } catch (err) {
    return failedResult(input, err, started);
  }
}

/** 기준선이 코드 규칙으로 여는 공시 종류(13.4): 배당결정 · 공급계약(체결 · 해지 · 정정) · 시설투자 */
const BASELINE_READ_KINDS = new Set(["dividend_decision", "supply_contract", "facility_investment"]);

/**
 * 평가 기준선(설계서 9절 3 · 13.4): 에이전트 없이 열린 도구를 코드가 한 번씩 모두 부르고,
 * 목록에서 배당결정 · 공급계약 · 시설투자 공시를 오래된 것부터 최대 4건 열어, 모두 한 글에
 * 넣고 Gemini 를 **한 번만** 부릅니다. 판정 기준 · 금지 규칙 · 답 형식 · 검사는 에이전트와 같고,
 * 어느 공시를 열지를 LLM 이 아니라 코드 규칙이 고른다는 것만 다릅니다.
 */
export async function checkOrderBaseline(
  input: CheckInput,
  deps: AgentDeps = DEFAULT_DEPS,
): Promise<CheckResult> {
  const started = Date.now();
  const o = open(input);
  if (o.kind === "fixed") return { ...o.result, ms: Date.now() - started };

  try {
    const reader = deps.createReader();
    const sources: Record<string, SourceInfo> = {};
    const blocks: string[] = [];
    const listed: DisclosureItem[] = [];
    const add = (res: ToolResult, label: string) => {
      mergeSources(sources, sourcesOf(res));
      blocks.push(`### ${label}\n${JSON.stringify(forLlm(res))}`);
    };

    let toolCalls = 0;
    for (const name of o.criterion.tools) {
      if (name === "read_disclosure") continue;
      const res = await deps.runTool(name, { ctx: o.ctx, reader });
      toolCalls++;
      if (res.tool === "list_disclosures") listed.push(...res.items);
      add(res, name);
    }

    const toRead = listed.filter((d) => BASELINE_READ_KINDS.has(disclosureKind(d.title))).slice(0, BASELINE_MAX_READS);
    for (const item of toRead) {
      const res = await deps.runTool("read_disclosure", { ctx: o.ctx, reader, item });
      toolCalls++;
      add(res, `read_disclosure ${item.source_id}`);
    }

    const text = `${orderPrompt(input, o.window, o.criterion)}\n\n## 도구 결과\n${blocks.join("\n\n")}`;
    const r = await deps.llm([{ role: "user", parts: [{ text }] }], [], "report_baseline", {
      systemInstruction: systemPrompt("baseline"),
    });
    const answerText = r.ok && r.kind === "text" ? r.text : null;
    const raw = answerText ? parseAnswer(answerText) : null;
    const v = verifyAnswer(raw, sources, input.reasonType);
    const failed = !r.ok || raw === null;
    return {
      verdict: v.verdict,
      summary: v.summary,
      evidence: v.evidence,
      toolCalls,
      llmCalls: 1,
      readCalls: reader.fetched(),
      fabricated: v.fabricated,
      droppedQuotes: v.droppedQuotes,
      status: failed ? "failed" : "done",
      error: !r.ok ? r.reason : raw === null ? "답 JSON 을 읽지 못함" : undefined,
      toolsUsed: [...o.criterion.tools.filter((t) => t !== "read_disclosure"), ...toRead.map(() => "read_disclosure" as const)],
      window: o.window,
      ms: Date.now() - started,
    };
  } catch (err) {
    return failedResult(input, err, started);
  }
}
