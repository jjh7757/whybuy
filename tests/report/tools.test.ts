import { afterEach, describe, expect, it, vi } from "vitest";
import { getDividend, getFinancials, hasNewDisclosures, listDisclosures, sourcesOf, yoy } from "@/lib/report/tools";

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

describe("getDividend", () => {
  const dart = () =>
    mockFetch(() => ({
      status: "000",
      message: "",
      total_page: 1,
      list: [
        item("20230131", "현금ㆍ현물배당결정", "20230131000001"), // 구간 전
        item("20231215", "현금ㆍ현물배당을위한주주명부폐쇄(기준일)결정"), // 배당결정 아님
        item("20240130", "현금ㆍ현물배당결정", "20240130000002"), // 구간 안
        item("20240305", "단일판매ㆍ공급계약체결"),
      ],
    }));

  it("구간 안 결정 공시에 주당 배당금을 묶고 직전 같은 종류와 비교한다", async () => {
    dart();
    const fetchAmounts = vi.fn(async () => [
      { recordDate: "2023.12.31", payDate: "2024.04.19", kind: "결산배당", perShare: 361 },
      { recordDate: "2023.09.30", payDate: "2023.11.20", kind: "분기배당", perShare: 361 },
      { recordDate: "2022.12.31", payDate: "2023.04.14", kind: "결산배당", perShare: 300 },
      // 기준일 뒤 · 구간 안 결정 공시와 안 묶이는 배당은 보여 주지 않음(미래 사실)
      { recordDate: "2024.06.30", payDate: "2024.08.20", kind: "분기배당", perShare: 400 },
    ]);
    const r = await getDividend("00126380", "2024-01-02", "2024-03-31", { stockCode: "005930", fetchAmounts });
    expect(r.ok).toBe(true);
    expect(r.decisionsInWindow).toHaveLength(1);
    const d = r.decisionsInWindow[0];
    expect(d).toMatchObject({ source_id: "20240130000002", perShare: 361, kind: "결산", recordDate: "2023-12-31" });
    expect(d.previous).toMatchObject({ recordDate: "2022-12-31", perShare: 300 });
    expect(d.changePct).toBeCloseTo(20.3, 1);
    expect(r.earlierDecisions.map((e) => e.source_id)).toEqual(["20230131000001"]);
    const ids = sourcesOf(r).map((s) => s.source_id);
    expect(ids).not.toContain("div:2024-06-30:분기");
    // KIS 기간 인자는 YYYYMMDD
    const [, from, to] = fetchAmounts.mock.calls[0] as unknown as [string, string, string];
    expect(from).toMatch(/^\d{8}$/);
    expect(to).toMatch(/^\d{8}$/);
  });

  it("주당 배당금을 못 받아도 공시 목록은 돌려준다(throw 없음)", async () => {
    dart();
    const r = await getDividend("00126380", "2024-01-02", "2024-03-31", {
      stockCode: "005930",
      fetchAmounts: async () => {
        throw new Error("KIS 호출 실패");
      },
    });
    expect(r.ok).toBe(true);
    expect(r.amountsError).toContain("KIS");
    expect(r.decisionsInWindow[0]).toMatchObject({ source_id: "20240130000002", perShare: null });
  });
});
