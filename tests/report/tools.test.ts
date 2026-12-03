import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  createDocReader,
  getDividend,
  getFinancials,
  hasNewDisclosures,
  listDisclosures,
  readDisclosure,
  sourcesOf,
  yoy,
} from "@/lib/report/tools";

/** 실제 DART document.xml 응답(zip). 키 없이 돌도록 저장해 둔 것입니다(URL · 키는 저장하지 않음). */
const FIXTURES = path.resolve(__dirname, "../fixtures/dart");
const docResponse = (url: URL) => {
  const file = path.join(FIXTURES, `${url.searchParams.get("rcept_no")}.zip`);
  if (!fs.existsSync(file)) {
    return new Response("<result><status>014</status><message>파일이 존재하지 않습니다.</message></result>", {
      status: 200,
    });
  }
  return new Response(fs.readFileSync(file), { status: 200 });
};

type Handler = (url: URL) => unknown;

/** DART 를 부르지 않고 주소별로 가짜 응답을 돌려주는 fetch */
function mockFetch(handler: Handler) {
  const fn = vi.fn(async (input: string | URL) => {
    const url = new URL(String(input));
    const body = handler(url);
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const item = (rcept_dt: string, report_nm: string, rcept_no = `${rcept_dt}000001`) => ({ rcept_dt, report_nm, rcept_no });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("listDisclosures", () => {
  it("bgn_de · end_de 로 구간을 묻고, 응답에 섞인 구간 밖 공시는 코드가 한 번 더 거른다", async () => {
    const fetch = mockFetch(() => ({
      status: "000",
      message: "정상",
      total_page: 1,
      list: [
        item("20241231", "기업설명회(IR)개최"),
        item("20241105", "단일판매ㆍ공급계약체결"),
        item("20240801", "매수 당일 공시 — 구간 밖"),
        item("20250102", "기준일 뒤 공시 — 구간 밖"),
      ],
    }));
    const r = await listDisclosures("00126380", "2024-08-02", "2024-12-31");
    const url = new URL(String(fetch.mock.calls[0][0]));
    expect(url.searchParams.get("bgn_de")).toBe("20240802");
    expect(url.searchParams.get("end_de")).toBe("20241231");
    expect(url.searchParams.get("pblntf_ty")).toBe("I");
    expect(r.ok).toBe(true);
    // 오래된 것부터, 구간 안 두 건만
    expect(r.items.map((d) => d.date)).toEqual(["2024-11-05", "2024-12-31"]);
    expect(r.items[0].url).toContain("rcpNo=20241105000001");
  });

  it("여러 쪽을 이어 받는다", async () => {
    mockFetch((url) => {
      const page = url.searchParams.get("page_no");
      return {
        status: "000",
        message: "정상",
        total_page: 2,
        list: page === "1" ? [item("20240901", "가")] : [item("20241001", "나")],
      };
    });
    const r = await listDisclosures("x", "2024-08-02", "2024-12-31");
    expect(r.items.map((d) => d.title)).toEqual(["가", "나"]);
  });

  it("013(데이터 없음)은 빈 성공, HTTP 오류 · 네트워크 오류는 throw 없이 ok:false", async () => {
    mockFetch(() => ({ status: "013", message: "조회된 데이터가 없습니다." }));
    expect(await listDisclosures("x", "2024-08-02", "2024-12-31")).toMatchObject({ ok: true, items: [] });

    mockFetch(() => new Response("err", { status: 500 }));
    expect(await listDisclosures("x", "2024-08-02", "2024-12-31")).toMatchObject({ ok: false, items: [] });

    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("timeout"))));
    const r = await listDisclosures("x", "2024-08-02", "2024-12-31");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("timeout");
  });
});

describe("hasNewDisclosures", () => {
  it("구간 안 공시가 없으면 false, 있으면 true, 못 물으면 null", async () => {
    mockFetch(() => ({ status: "013", message: "" }));
    expect(await hasNewDisclosures("x", "2024-12-01", "2024-12-31", true)).toBe(false);
    mockFetch(() => ({ status: "000", message: "", total_page: 1, list: [item("20241210", "가")] }));
    expect(await hasNewDisclosures("x", "2024-12-01", "2024-12-31", false)).toBe(true);
    mockFetch(() => new Response("err", { status: 500 }));
    expect(await hasNewDisclosures("x", "2024-12-01", "2024-12-31", false)).toBeNull();
  });
});

describe("getFinancials", () => {
  it("구간 안 첫 정기보고서(정정 · 늦게 낸 지난 보고서 제외)의 매출 · 영업이익 증감률을 코드가 계산한다", async () => {
    const fetch = mockFetch((url) => {
      if (url.pathname.endsWith("list.json")) {
        expect(url.searchParams.get("pblntf_ty")).toBe("A");
        return {
          status: "000",
          message: "",
          total_page: 1,
          list: [
            item("20240820", "[기재정정]사업보고서 (2023.12)"),
            item("20241114", "분기보고서 (2024.09)", "20241114000123"),
            item("20250310", "사업보고서 (2024.12)"),
          ],
        };
      }
      expect(url.searchParams.get("bsns_year")).toBe("2024");
      expect(url.searchParams.get("reprt_code")).toBe("11014");
      return {
        status: "000",
        message: "",
        list: [
          { fs_div: "OFS", sj_div: "IS", account_nm: "영업이익", thstrm_amount: "1", frmtrm_amount: "1" },
          {
            fs_div: "CFS",
            sj_div: "IS",
            account_nm: "매출액",
            thstrm_dt: "2024.07.01 ~ 2024.09.30",
            thstrm_amount: "79,098,700,000,000",
            frmtrm_amount: "67,404,700,000,000",
          },
          {
            fs_div: "CFS",
            sj_div: "IS",
            account_nm: "영업이익",
            thstrm_amount: "9,183,400,000,000",
            frmtrm_amount: "2,433,500,000,000",
          },
        ],
      };
    });
    const r = await getFinancials("00126380", "2024-08-02", "2024-12-31");
    expect(r.ok).toBe(true);
    expect(r.report).toMatchObject({ source_id: "20241114000123", fsDiv: "연결", period: "2024 Q3" });
    const op = r.lines.find((l) => l.source_id === "fin:2024Q3:operating_income")!;
    expect(op.direction).toBe("up");
    expect(op.yoyPct).toBeCloseTo(277.4, 1);
    const rev = r.lines.find((l) => l.account === "매출액")!;
    expect(rev.yoyPct).toBeCloseTo(17.3, 1);
    // 출처 id 는 보고서 접수번호 + 재무 항목
    expect(sourcesOf(r).map((s) => s.source_id)).toEqual(
      expect.arrayContaining(["20241114000123", "fin:2024Q3:revenue", "fin:2024Q3:operating_income"]),
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("구간 안 정기보고서가 없으면 report null + 안내(실패 아님)", async () => {
    mockFetch(() => ({ status: "013", message: "" }));
    const r = await getFinancials("x", "2024-08-02", "2024-08-30");
    expect(r).toMatchObject({ ok: true, report: null, lines: [] });
    expect(r.note).toBeTruthy();
  });
});

describe("yoy", () => {
  it("전년이 적자여도 방향이 맞다", () => {
    expect(yoy(100, -50)).toEqual({ yoyPct: 300, direction: "up" });
    expect(yoy(80, 100)).toEqual({ yoyPct: -20, direction: "down" });
    expect(yoy(null, 100)).toEqual({ yoyPct: null, direction: null });
  });
});

describe("readDisclosure", () => {
  it("document.xml(zip)을 받아 종류별 항목을 뽑고, 같은 공시는 한 번만 받는다", async () => {
    const fetch = mockFetch(docResponse);
    const reader = createDocReader();
    const item = { source_id: "20250214900533", title: "단일판매ㆍ공급계약체결(자율공시)", date: "2025-02-14", url: "u" };
    const r = await readDisclosure(item, reader);
    await readDisclosure(item, reader);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(reader.fetched()).toBe(1);
    expect(r).toMatchObject({ ok: true, kind: "supply_contract", corrected: false });
    expect(r.fields).toMatchObject({ 계약명: "TMMR 3차 양산", 계약상대: "한화시스템 주식회사", "계약금액(원)": 3714679100 });
    // 인용 대조 글에는 본문 전체와 뽑은 항목이 들어간다
    const [src] = sourcesOf(r);
    expect(src.corpus.join("\n")).toContain("한화시스템 구미사업장");
    expect(src.corpus).toContain("계약상대: 한화시스템 주식회사");
  });

  it("DART 가 zip 대신 오류 글을 주면 ok:false(throw 없음)", async () => {
    mockFetch(docResponse);
    const r = await readDisclosure({ source_id: "20000101000000", title: "x", date: "2000-01-01", url: "u" }, createDocReader());
    expect(r.ok).toBe(false);
    expect(r.error).toContain("014");
  });
});

describe("getDividend", () => {
  // 삼성전자 분기배당: 2024-07-31(구간 전) · 2024-10-31(구간 안)
  const list = () => ({
    status: "000",
    message: "",
    total_page: 1,
    list: [
      item("20240731", "현금ㆍ현물배당결정", "20240731800056"),
      item("20240901", "현금ㆍ현물배당결정(자회사의 주요경영사항)", "20240901000009"), // 자회사 배당 → 뺌
      item("20241015", "현금ㆍ현물배당을위한주주명부폐쇄(기준일)결정", "20241015000009"), // 기준일만 → 뺌
      item("20241031", "현금ㆍ현물배당결정", "20241031800046"),
      item("20241105", "단일판매ㆍ공급계약체결", "20241105000001"),
    ],
  });

  it("구간 안 배당결정의 주당 배당금 · 종류를 본문에서 읽고, 직전 같은 종류와 비교한다(KIS 없이)", async () => {
    const fetch = mockFetch((url) => (url.pathname.endsWith("list.json") ? list() : docResponse(url)));
    const reader = createDocReader();
    const r = await getDividend("00126380", "2024-08-01", "2024-12-31", reader);
    expect(r.ok).toBe(true);
    expect(r.decisionsInWindow).toHaveLength(1);
    const d = r.decisionsInWindow[0];
    expect(d).toMatchObject({ source_id: "20241031800046", perShare: 361, kind: "분기", recordDate: "2024-09-30" });
    expect(d.previous).toMatchObject({ source_id: "20240731800056", perShare: 361, kind: "분기" });
    expect(d).toMatchObject({ changePct: 0, direction: "flat" });
    expect(r.earlierDecisions.map((e) => [e.source_id, e.perShare])).toEqual([["20240731800056", 361]]);
    // 본문은 배당결정 두 건만 받음(자회사 · 기준일 공시는 열지 않음)
    const docCalls = fetch.mock.calls.filter((c) => String(c[0]).includes("document.xml"));
    expect(docCalls).toHaveLength(2);
    expect(reader.fetched()).toBe(2);
    // 출처에 금액이 붙고(13.1 검사용), 본문 글로 인용을 대조할 수 있다
    const src = sourcesOf(r).find((s) => s.source_id === "20241031800046")!;
    expect(src.dividendPerShare).toBe(361);
    expect(src.fact).toContain("주당 361원");
    expect(src.corpus.join("\n")).toContain("분기배당");
    // 구간을 넓게(1년 전부터) 묻는다
    const listUrl = new URL(String(fetch.mock.calls[0][0]));
    expect(listUrl.searchParams.get("bgn_de")).toBe("20230628");
  });

  it("본문을 못 받아도 공시는 돌려주고 금액만 null(throw 없음)", async () => {
    mockFetch((url) => (url.pathname.endsWith("list.json") ? list() : new Response("err", { status: 500 })));
    const r = await getDividend("00126380", "2024-08-01", "2024-12-31", createDocReader());
    expect(r.ok).toBe(true);
    expect(r.decisionsInWindow[0]).toMatchObject({ source_id: "20241031800046", perShare: null, previous: null });
    expect(sourcesOf(r).find((s) => s.source_id === "20241031800046")!.dividendPerShare).toBeNull();
  });
});
