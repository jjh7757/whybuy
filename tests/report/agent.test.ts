import { describe, expect, it, vi } from "vitest";
import type { GeminiContent, GeminiToolsResult } from "@/lib/gemini";
import {
  checkOrder,
  checkOrderBaseline,
  MAX_TOOL_CALLS,
  parseAnswer,
  systemPrompt,
  verifyAnswer,
  type AgentDeps,
  type CheckInput,
} from "@/lib/report/agent";
import { criterionFor } from "@/lib/report/criteria";
import { checkWindow } from "@/lib/report/dates";
import { createDocReader, type SourceInfo, type ToolResult } from "@/lib/report/tools";

const ORDER: CheckInput = {
  stockCode: "005930",
  stockName: "삼성전자",
  corpCode: "00126380",
  orderDate: "2024-08-01",
  asOf: "2024-12-31",
  reasonType: "earnings",
  reasonMemo: "3분기 영업이익이 늘 것 같음",
};

const FIN: ToolResult = {
  tool: "get_financials",
  ok: true,
  since: "2024-08-02",
  until: "2024-12-31",
  report: {
    source_id: "20241114000123",
    title: "분기보고서 (2024.09)",
    date: "2024-11-14",
    url: "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20241114000123",
    period: "2024 Q3",
    fsDiv: "연결",
  },
  lines: [
    {
      source_id: "fin:2024Q3:operating_income",
      account: "영업이익",
      basis: "당기",
      currentPeriod: "2024.07.01 ~ 2024.09.30",
      previousPeriod: "2023.07.01 ~ 2023.09.30",
      current: 9_100,
      previous: 2_400,
      yoyPct: 279.2,
      direction: "up",
    },
  ],
};

const text = (t: string): GeminiToolsResult => ({
  ok: true,
  kind: "text",
  text: t,
  modelContent: { role: "model", parts: [{ text: t }] },
});

const call = (name: string): GeminiToolsResult => ({
  ok: true,
  kind: "calls",
  calls: [{ name, args: {} }],
  modelContent: { role: "model", parts: [{ functionCall: { name, args: {} } }] },
});

function deps(
  script: GeminiToolsResult[],
  tool: (name: string) => ToolResult = () => FIN,
): AgentDeps & { llm: ReturnType<typeof vi.fn>; runTool: ReturnType<typeof vi.fn> } {
  const queue = [...script];
  return {
    llm: vi.fn(async () => queue.shift() ?? text('{"verdict":"unknown","summary":"끝","evidence":[]}')),
    runTool: vi.fn(async (name: string) => tool(name)),
    // 본문은 받지 않습니다(가짜 도구가 결과를 바로 줌).
    createReader: () => createDocReader(async () => ({ ok: false, error: "시험에서는 받지 않음" })),
  };
}

const callWith = (name: string, args: Record<string, unknown>): GeminiToolsResult => ({
  ok: true,
  kind: "calls",
  calls: [{ name, args }],
  modelContent: { role: "model", parts: [{ functionCall: { name, args } }] },
});

describe("criterionFor", () => {
  it("gut · undervalued 는 에이전트를 부르지 않고 not_checkable", () => {
    expect(criterionFor("gut")).toMatchObject({ runAgent: false, fixedVerdict: "not_checkable", tools: [] });
    expect(criterionFor("undervalued")).toMatchObject({
      runAgent: false,
      fixedVerdict: "not_checkable",
      showRatios: true,
    });
  });

  it("매도 근거는 판정하지 않는다(verdict null)", () => {
    for (const t of ["stop_loss", "take_profit", "target_reached", "changed_mind", "gut"]) {
      expect(criterionFor(t, "sell")).toMatchObject({ runAgent: false, fixedVerdict: null });
    }
  });

  it("유형별로 열 도구가 정해져 있다(뉴스 도구 없음)", () => {
    expect(criterionFor("earnings").tools).toEqual(["get_financials", "list_disclosures", "read_disclosure"]);
    expect(criterionFor("dividend").tools).toEqual(["get_dividend", "list_disclosures", "read_disclosure"]);
    expect(criterionFor("industry").tools).toEqual(["list_disclosures", "read_disclosure"]);
    expect(criterionFor("news").tools).toEqual(["list_disclosures", "read_disclosure"]);
  });
});

describe("checkWindow", () => {
  it("매수일 다음 날 ~ 기준일, 당일이면 null", () => {
    expect(checkWindow("2024-08-01", "2024-12-31")).toEqual({ since: "2024-08-02", until: "2024-12-31" });
    expect(checkWindow("2024-12-31", "2024-12-31")).toBeNull();
    expect(checkWindow("2024-02-28", "2024-03-01")).toEqual({ since: "2024-02-29", until: "2024-03-01" });
  });
});

describe("parseAnswer", () => {
  it("코드 블록으로 감싼 JSON 도 읽는다", () => {
    const r = parseAnswer('```json\n{"verdict":"confirmed","summary":"확인","evidence":[{"source_id":"1","quote":"q"}]}\n```');
    expect(r).toEqual({ verdict: "confirmed", summary: "확인", evidence: [{ source_id: "1", quote: "q" }] });
  });
  it("JSON 이 아니면 null", () => {
    expect(parseAnswer("확인됐습니다")).toBeNull();
  });
});

describe("verifyAnswer", () => {
  const sources: Record<string, SourceInfo> = {
    "20241114000123": {
      source_id: "20241114000123",
      url: "u",
      title: "분기보고서 (2024.09)",
      corpus: ["분기보고서 (2024.09)", "2024-11-14"],
    },
    "fin:2024Q3:operating_income": {
      source_id: "fin:2024Q3:operating_income",
      url: "u",
      title: "영업이익",
      fact: "영업이익(당기) 9,100원 — 전년 같은 기간 2,400원 대비 +279.2%",
      corpus: ["영업이익", "영업이익(당기) 9,100원 — 전년 같은 기간 2,400원 대비 +279.2%"],
      yoyPct: 279.2,
    },
    // 목록에서만 본 배당결정(금액 없음)과 본문에서 금액을 읽은 배당결정
    "20240130000001": {
      source_id: "20240130000001",
      url: "u",
      title: "현금ㆍ현물배당결정",
      corpus: ["현금ㆍ현물배당결정", "2024-01-30"],
    },
    "20240130000002": {
      source_id: "20240130000002",
      url: "u",
      title: "현금ㆍ현물배당결정",
      fact: "주당 0원(결산)",
      corpus: ["현금ㆍ현물배당결정", "3. 1주당 배당금(원) / 보통주식 / -"],
      dividendPerShare: 0,
    },
  };

  it("재무 출처(fin:)는 숫자를 자기 말로 옮긴 인용도 버리지 않는다 — 화면은 코드 값을 씀", () => {
    const v = verifyAnswer(
      {
        verdict: "confirmed",
        summary: "확인됩니다",
        evidence: [{ source_id: "fin:2024Q3:operating_income", quote: "영업이익 9,100원으로 전년 대비 279% 증가" }],
      },
      sources,
      "earnings",
    );
    expect(v.verdict).toBe("confirmed");
    expect(v.droppedQuotes).toBe(0);
    expect(v.evidence[0].fact).toBe(sources["fin:2024Q3:operating_income"].fact);
  });

  it("공시 출처는 원문에 없는 인용을 여전히 버린다", () => {
    const v = verifyAnswer(
      {
        verdict: "confirmed",
        summary: "확인됩니다",
        evidence: [{ source_id: "20241114000123", quote: "영업이익이 크게 늘었다" }],
      },
      sources,
      "earnings",
    );
    expect(v.verdict).toBe("unknown");
    expect(v.droppedQuotes).toBe(1);
  });

  it("도구 결과에 없는 source_id 를 들면 unknown 으로 바꾼다", () => {
    const v = verifyAnswer(
      {
        verdict: "confirmed",
        summary: "확인됩니다",
        evidence: [
          { source_id: "20241114000123", quote: "분기보고서" },
          { source_id: "20990101999999", quote: "지어낸 공시" },
        ],
      },
      sources,
    );
    expect(v.verdict).toBe("unknown");
    expect(v.fabricated).toBe(1);
    expect(v.evidence.map((e) => e.source_id)).toEqual(["20241114000123"]);
  });

  it("confirmed · contradicted 인데 증거가 0개면 unknown", () => {
    for (const verdict of ["confirmed", "contradicted"]) {
      const v = verifyAnswer({ verdict, summary: "s", evidence: [] }, sources);
      expect(v.verdict).toBe("unknown");
      expect(v.fabricated).toBe(0);
    }
  });

  it("화면 숫자(fact)는 LLM 글이 아니라 도구 결과에서 붙인다", () => {
    const v = verifyAnswer(
      {
        verdict: "confirmed",
        summary: "확인",
        evidence: [{ source_id: "fin:2024Q3:operating_income", quote: "전년 같은 기간 2,400원 대비 +279.2%" }],
      },
      sources,
    );
    expect(v.verdict).toBe("confirmed");
    expect(v.evidence[0].fact).toContain("+279.2%");
    expect(v.evidence[0].url).toBe("u");
  });

  it("출처 글에 그대로 없는 인용은 버리고, 남은 증거가 없으면 unknown", () => {
    const v = verifyAnswer(
      {
        verdict: "confirmed",
        summary: "확인",
        evidence: [{ source_id: "20240130000001", quote: "배당을 크게 늘렸다" }],
      },
      sources,
    );
    expect(v.droppedQuotes).toBe(1);
    expect(v.evidence).toHaveLength(0);
    expect(v.verdict).toBe("unknown");
  });

  it("공백 차이는 무시하고 인용을 맞춘다(일부만 버리면 판정은 남음)", () => {
    const v = verifyAnswer(
      {
        verdict: "confirmed",
        summary: "확인",
        evidence: [
          { source_id: "20241114000123", quote: "분기보고서(2024.09)" },
          { source_id: "20240130000001", quote: "없는 글" },
        ],
      },
      sources,
    );
    expect(v.verdict).toBe("confirmed");
    expect(v.droppedQuotes).toBe(1);
    expect(v.evidence.map((e) => e.source_id)).toEqual(["20241114000123"]);
  });

  it("재무 출처의 증감 방향이 판정과 반대면 그 증거를 버린다", () => {
    const v = verifyAnswer(
      {
        verdict: "contradicted",
        summary: "줄었습니다",
        evidence: [{ source_id: "fin:2024Q3:operating_income", quote: "영업이익 감소" }],
      },
      sources,
      "earnings",
    );
    expect(v.verdict).toBe("unknown");
    expect(v.droppedQuotes).toBe(1);
  });

  it("배당 근거의 confirmed · contradicted 는 주당 배당금(0 포함)을 읽은 출처가 있어야 한다(13.1)", () => {
    const listOnly = verifyAnswer(
      { verdict: "confirmed", summary: "s", evidence: [{ source_id: "20240130000001", quote: "현금ㆍ현물배당결정" }] },
      sources,
      "dividend",
    );
    expect(listOnly.verdict).toBe("unknown");
    const withAmount = verifyAnswer(
      { verdict: "contradicted", summary: "s", evidence: [{ source_id: "20240130000002", quote: "보통주식 / -" }] },
      sources,
      "dividend",
    );
    expect(withAmount.verdict).toBe("contradicted");
    // 배당이 아닌 근거에는 이 검사를 하지 않음
    const news = verifyAnswer(
      { verdict: "confirmed", summary: "s", evidence: [{ source_id: "20240130000001", quote: "현금ㆍ현물배당결정" }] },
      sources,
      "news",
    );
    expect(news.verdict).toBe("confirmed");
  });

  it("not_checkable 같은 다른 값은 unknown 으로", () => {
    expect(verifyAnswer({ verdict: "not_checkable", summary: "", evidence: [] }, sources).verdict).toBe("unknown");
    expect(verifyAnswer(null, sources).verdict).toBe("unknown");
  });
});

describe("checkOrder", () => {
  it("gut · undervalued · 매도 근거는 LLM · 도구 호출 0", async () => {
    for (const input of [
      { ...ORDER, reasonType: "gut" },
      { ...ORDER, reasonType: "undervalued" },
      { ...ORDER, reasonType: "stop_loss", side: "sell" as const },
    ]) {
      const d = deps([]);
      const r = await checkOrder(input, d);
      expect(d.llm).not.toHaveBeenCalled();
      expect(d.runTool).not.toHaveBeenCalled();
      expect(r.llmCalls).toBe(0);
      expect(r.toolCalls).toBe(0);
      expect(r.verdict).toBe(input.side === "sell" ? null : "not_checkable");
    }
  });

  it("도구를 부르고 그 결과의 출처로 판정하면 그대로 저장한다", async () => {
    const d = deps([
      call("get_financials"),
      text(
        '{"verdict":"confirmed","summary":"근거로 든 영업이익 증가는 3분기 보고서에서 확인됩니다.","evidence":[{"source_id":"fin:2024Q3:operating_income","quote":"영업이익"}]}',
      ),
    ]);
    const r = await checkOrder(ORDER, d);
    expect(r.verdict).toBe("confirmed");
    expect(r.status).toBe("done");
    expect(r.toolCalls).toBe(1);
    expect(r.llmCalls).toBe(2);
    expect(r.toolsUsed).toEqual(["get_financials"]);
    expect(r.evidence[0].url).toContain("20241114000123");
    // 도구에는 코드가 정한 확인 구간이 넘어간다
    expect(d.runTool.mock.calls[0][0]).toBe("get_financials");
    expect(d.runTool.mock.calls[0][1].ctx).toEqual({
      since: "2024-08-02",
      until: "2024-12-31",
      corpCode: "00126380",
      stockCode: "005930",
    });
    // 두 번째 LLM 호출에는 도구 결과(functionResponse)가 대화에 붙어 있다
    const contents = d.llm.mock.calls[1][0] as GeminiContent[];
    expect(contents.at(-1)?.parts[0].functionResponse?.name).toBe("get_financials");
  });

  it("지어낸 출처를 들면 unknown 이고 fabricated 로 센다", async () => {
    const d = deps([
      call("get_financials"),
      text('{"verdict":"confirmed","summary":"확인","evidence":[{"source_id":"20240000000000","quote":"?"}]}'),
    ]);
    const r = await checkOrder(ORDER, d);
    expect(r.verdict).toBe("unknown");
    expect(r.fabricated).toBe(1);
  });

  it(`도구 호출은 ${MAX_TOOL_CALLS}번까지, 넘으면 도구를 닫고(mode NONE) 답하게 한다`, async () => {
    const d = deps([
      call("list_disclosures"),
      call("list_disclosures"),
      call("get_financials"),
      call("list_disclosures"),
      text('{"verdict":"unknown","summary":"아직 실적이 없습니다.","evidence":[]}'),
    ]);
    const r = await checkOrder(ORDER, d);
    expect(r.toolCalls).toBe(MAX_TOOL_CALLS);
    expect(r.llmCalls).toBe(5);
    const lastOptions = d.llm.mock.calls[4][3] as { mode?: string };
    expect(lastOptions.mode).toBe("NONE");
    expect(r.verdict).toBe("unknown");
  });

  it("열리지 않은 도구는 실행하지 않는다", async () => {
    const d = deps([call("get_dividend"), text('{"verdict":"unknown","summary":"s","evidence":[]}')]);
    const r = await checkOrder(ORDER, d);
    expect(d.runTool).not.toHaveBeenCalled();
    expect(r.toolCalls).toBe(0);
  });

  it("read_disclosure 는 이번 실행 목록에 있는 접수번호만 연다", async () => {
    const LIST: ToolResult = {
      tool: "list_disclosures",
      ok: true,
      since: "2024-08-02",
      until: "2024-12-31",
      truncated: false,
      items: [{ source_id: "20241105000001", title: "단일판매ㆍ공급계약체결", date: "2024-11-05", url: "u1" }],
    };
    const READ: ToolResult = {
      tool: "read_disclosure",
      ok: true,
      source_id: "20241105000001",
      title: "단일판매ㆍ공급계약체결",
      date: "2024-11-05",
      url: "u1",
      kind: "supply_contract",
      corrected: false,
      fields: { 계약상대: "한화시스템 주식회사", "계약금액(원)": 3714679100 },
      corrections: [],
      _fullText: "3. 계약상대방 / 한화시스템 주식회사",
    };
    const d = deps(
      [
        callWith("read_disclosure", { rcept_no: "20241105000001" }), // 목록을 보기 전 → 거절
        call("list_disclosures"),
        callWith("read_disclosure", { rcept_no: "20990101000000" }), // 목록에 없음 → 거절
        callWith("read_disclosure", { rcept_no: "20241105000001" }),
        text(
          '{"verdict":"confirmed","summary":"근거로 든 수주는 공급계약 공시에서 확인됩니다.","evidence":[{"source_id":"20241105000001","quote":"계약상대: 한화시스템 주식회사"}]}',
        ),
      ],
      (name) => (name === "list_disclosures" ? LIST : READ),
    );
    const r = await checkOrder({ ...ORDER, reasonType: "news", reasonMemo: "한화시스템 납품 수주" }, d);
    expect(d.runTool.mock.calls.map((c) => c[0])).toEqual(["list_disclosures", "read_disclosure"]);
    expect(d.runTool.mock.calls[1][1].item).toMatchObject({ source_id: "20241105000001", title: "단일판매ㆍ공급계약체결" });
    // 거절한 두 번은 호출 수에 넣지 않음
    expect(r.toolCalls).toBe(2);
    expect(r.verdict).toBe("confirmed");
    expect(r.droppedQuotes).toBe(0);
    const refused = (d.llm.mock.calls[1][0] as GeminiContent[]).at(-1)!.parts[0].functionResponse!.response;
    expect(String(refused.error)).toContain("접수번호만");
  });

  it("LLM 이 실패하면 failed + unknown, throw 하지 않는다", async () => {
    const d = deps([{ ok: false, reason: "HTTP 500" }]);
    const r = await checkOrder(ORDER, d);
    expect(r.status).toBe("failed");
    expect(r.verdict).toBe("unknown");
  });

  it("매수 당일이거나 DART 코드가 없으면 LLM 을 부르지 않고 unknown", async () => {
    for (const input of [{ ...ORDER, asOf: ORDER.orderDate }, { ...ORDER, corpCode: null }]) {
      const d = deps([]);
      const r = await checkOrder(input, d);
      expect(d.llm).not.toHaveBeenCalled();
      expect(r.verdict).toBe("unknown");
    }
  });
});

describe("checkOrderBaseline", () => {
  it("열린 도구를 코드가 한 번씩 부르고 LLM 은 1번, 도구 선언 없이", async () => {
    const d = deps([
      text('{"verdict":"confirmed","summary":"확인","evidence":[{"source_id":"20241114000123","quote":"분기보고서"}]}'),
    ]);
    const r = await checkOrderBaseline(ORDER, d);
    expect(d.runTool).toHaveBeenCalledTimes(2);
    expect(d.llm).toHaveBeenCalledTimes(1);
    expect(d.llm.mock.calls[0][1]).toEqual([]);
    expect(r.llmCalls).toBe(1);
    expect(r.verdict).toBe("confirmed");
  });
});

describe("checkOrderBaseline 본문 읽기(13.4)", () => {
  it("목록에서 배당결정 · 공급계약 · 시설투자 공시를 오래된 것부터 최대 4건 열고 LLM 은 1번", async () => {
    const it2 = (no: string, title: string) => ({ source_id: no, title, date: `2024-${no.slice(4, 6)}-01`, url: "u" });
    const LIST: ToolResult = {
      tool: "list_disclosures",
      ok: true,
      since: "2024-08-02",
      until: "2024-12-31",
      truncated: false,
      items: [
        it2("20240901000001", "기업설명회(IR)개최"),
        it2("20240901000002", "단일판매ㆍ공급계약체결"),
        it2("20240901000003", "신규시설투자등"),
        it2("20241001000004", "[기재정정]단일판매ㆍ공급계약체결"),
        it2("20241001000005", "단일판매ㆍ공급계약해지"),
        it2("20241101000006", "현금ㆍ현물배당결정"),
      ],
    };
    const d = deps([text('{"verdict":"unknown","summary":"s","evidence":[]}')], (name) =>
      name === "list_disclosures" ? LIST : FIN,
    );
    const r = await checkOrderBaseline({ ...ORDER, reasonType: "industry" }, d);
    const reads = d.runTool.mock.calls.filter((c) => c[0] === "read_disclosure").map((c) => c[1].item.source_id);
    expect(reads).toEqual(["20240901000002", "20240901000003", "20241001000004", "20241001000005"]);
    expect(d.llm).toHaveBeenCalledTimes(1);
    expect(r.toolCalls).toBe(5);
  });
});

describe("systemPrompt", () => {
  it("판정 기준표 · 금지 규칙 · 이 기능용 한 줄이 들어간다", () => {
    expect(systemPrompt("agent")).toContain("read_disclosure 는 접수번호(rcept_no) 하나만 받습니다");
    for (const mode of ["agent", "baseline"] as const) {
      const p = systemPrompt(mode);
      expect(p).toContain("특정 종목의 매수·매도를 권유하지 마십시오");
      expect(p).toContain("매수 · 매도 결정이 옳았는지는 말하지 마십시오");
      expect(p).toContain("구간 안 첫 실적");
      expect(p).toContain("애매하면 unknown");
      expect(p).toContain("그대로 없는 인용은 코드가 버립니다");
    }
  });
});
