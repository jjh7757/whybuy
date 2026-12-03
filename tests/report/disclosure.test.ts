import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  decodeDocument,
  disclosureKind,
  extractFields,
  isDividendDecisionTitle,
  normalizeForQuote,
  parseHtml,
  quoteFound,
  unzip,
} from "@/lib/report/disclosure";

/** 실제 DART document.xml 응답(zip)을 저장해 둔 것(키 · URL 없음). */
const FIXTURES = path.resolve(__dirname, "../fixtures/dart");
function load(rceptNo: string): string {
  const entries = unzip(fs.readFileSync(path.join(FIXTURES, `${rceptNo}.zip`)));
  expect(entries).not.toBeNull();
  const main = entries!.find((e) => e.name.startsWith(rceptNo))!;
  return decodeDocument(main.data);
}

describe("공시 종류 가르기", () => {
  it("제목으로 가른다(자회사 배당 · 기준일 공시는 배당결정이 아님)", () => {
    expect(disclosureKind("현금ㆍ현물배당결정")).toBe("dividend_decision");
    expect(disclosureKind("[기재정정]현금ㆍ현물배당결정")).toBe("dividend_decision");
    expect(isDividendDecisionTitle("현금ㆍ현물배당결정(자회사의 주요경영사항)")).toBe(false);
    expect(isDividendDecisionTitle("현금ㆍ현물배당을위한주주명부폐쇄(기준일)결정")).toBe(false);
    expect(disclosureKind("단일판매ㆍ공급계약해지")).toBe("supply_contract");
    expect(disclosureKind("[기재정정]신규시설투자등")).toBe("facility_investment");
    expect(disclosureKind("기업설명회(IR)개최")).toBe("other");
  });
});

describe("배당결정 본문", () => {
  it("결산배당(2025, 두산): 보통주 금액만 집는다(종류주식 2,050 이 아님)", () => {
    const f = extractFields(load("20250214801434"), "현금ㆍ현물배당결정");
    expect(f.kind).toBe("dividend_decision");
    expect(f.dividendPerShare).toBe(2000);
    expect(f.fields).toMatchObject({
      배당구분: "결산배당",
      "보통주 1주당 배당금(원)": 2000,
      "보통주 시가배당률(%)": "0.7",
      배당기준일: "2025-04-03",
      이사회결의일: "2025-02-14",
    });
  });

  it("분기배당(2024, 삼성전자): 종류주식 표가 뒤에 붙어도 앞 서식의 값을 쓴다", () => {
    const f = extractFields(load("20241031800046"), "현금ㆍ현물배당결정");
    expect(f.dividendKindRaw).toBe("분기배당");
    expect(f.dividendPerShare).toBe(361);
    expect(f.fields.배당기준일).toBe("2024-09-30");
  });

  it("2019년 공시는 EUC-KR 이어도 읽는다", () => {
    const html = load("20190131800034");
    expect(html).toContain("배당구분");
    const f = extractFields(html, "현금ㆍ현물배당결정");
    expect(f.dividendKindRaw).toBe("결산배당");
    expect(f.dividendPerShare).toBe(354);
    expect(f.fields.배당기준일).toBe("2018-12-31");
  });

  it("무배당(`-`)은 0, 금액 줄 자체가 없으면 null", () => {
    const row = (label: string, value: string) => `<tr><td>${label}</td><td>${value}</td></tr>`;
    const noDividend = `<table>${row("1. 배당구분", "결산배당")}<tr><td rowspan="2">3. 1주당 배당금(원)</td><td>보통주식</td><td>-</td></tr><tr><td>종류주식</td><td>-</td></tr></table>`;
    expect(extractFields(noDividend, "현금ㆍ현물배당결정").dividendPerShare).toBe(0);
    const missing = `<table>${row("1. 배당구분", "결산배당")}</table>`;
    expect(extractFields(missing, "현금ㆍ현물배당결정").dividendPerShare).toBeNull();
  });
});

describe("공급계약 본문", () => {
  it("체결: 계약명 · 상대 · 금액 · 기간", () => {
    const f = extractFields(load("20250214900533"), "단일판매ㆍ공급계약체결(자율공시)");
    expect(f.kind).toBe("supply_contract");
    expect(f.fields).toEqual({
      계약명: "TMMR 3차 양산",
      계약상대: "한화시스템 주식회사",
      "계약금액(원)": 3714679100,
      "매출액 대비(%)": "6.76",
      "계약 시작일": "2025-02-14",
      "계약 종료일": "2026-03-30",
      계약일자: "2025-02-14",
    });
  });

  it("해지: 해지금액 · 해지 사유 · 해지일자", () => {
    const f = extractFields(load("20250214901032"), "단일판매ㆍ공급계약해지");
    expect(f.fields).toMatchObject({
      "해지금액(원)": 560000000,
      해지사유: "계약상대방(유동성 악화) 요청에 의한 계약해지",
      해지일자: "2025-02-14",
    });
    expect(String(f.fields.계약명)).toContain("JVIEWER-X");
  });

  it("정정: 정정 사유 · 정정전/정정후 표, 항목은 고친 서식에서", () => {
    const f = extractFields(load("20250214901459"), "[기재정정]단일판매ㆍ공급계약체결");
    expect(f.corrected).toBe(true);
    expect(f.fields.정정사유).toBe("방산물자에 대한 영세율 적용");
    expect(f.fields["계약금액(원)"]).toBe(9291490908);
    expect(f.fields.계약상대).toBe("국방신속획득기술연구원");
    expect(f.corrections).toContainEqual({
      item: "2. 계약내역 - 계약금액 총액(원)",
      before: "9,121,818,181",
      after: "9,291,490,908",
    });
  });
});

describe("신규시설투자 본문", () => {
  it("투자대상 · 금액 · 기간", () => {
    const f = extractFields(load("20240424800596"), "신규시설투자등");
    expect(f.fields).toMatchObject({
      투자구분: "시설증설",
      투자대상: "청주 M15X 건설",
      "투자금액(원)": 5296200000000,
      "투자 시작일": "2024-04-24",
      "투자 종료일": "2026-10-30",
    });
  });

  it("정정: 정정항목 하나", () => {
    const f = extractFields(load("20240130900717"), "[기재정정]신규시설투자등");
    expect(f.corrections).toEqual([{ item: "투자기간 종료일", before: "2024-01-31", after: "2024-04-30" }]);
    expect(f.fields["투자금액(원)"]).toBe(11537000000);
  });
});

describe("그 밖의 공시", () => {
  it("본문 앞쪽 2,000자(표는 칸을 ` / ` 로 이음)", () => {
    const f = extractFields(load("20241216801145"), "기타경영사항(자율공시)");
    expect(f.kind).toBe("other");
    expect(f.fields).toEqual({});
    expect(f.excerpt!.length).toBeLessThanOrEqual(2000);
    expect(f.excerpt).toContain("1. 제목 / 정관 변경에 따른 배당기준일 안내");
    expect(f.fullText.length).toBeGreaterThan(f.excerpt!.length - 1);
  });
});

describe("HTML 표 읽기", () => {
  it("rowspan 칸은 아래 줄에도 이어지고, 글에는 한 번만 나온다", () => {
    const p = parseHtml(
      '<table><tr><td rowspan="2">기간</td><td>시작일</td><td>2024-01-01</td></tr><tr><td>종료일</td><td>2024-12-31</td></tr></table>',
    );
    expect(p.text).toBe("기간 / 시작일 / 2024-01-01\n기간 / 종료일 / 2024-12-31");
  });

  it("zip 이 아니면 null", () => {
    expect(unzip(Buffer.from("<result><status>013</status></result>"))).toBeNull();
  });
});

describe("인용 대조 규칙", () => {
  it("공백 차이는 무시한다", () => {
    expect(quoteFound("계약상대방  한화시스템주식회사", ["3. 계약상대방 / 한화시스템 주식회사"])).toBe(false); // " / " 는 공백이 아님
    expect(quoteFound("한화시스템주식회사", ["3. 계약상대방 / 한화시스템 주식회사"])).toBe(true);
    expect(quoteFound("1주당  배당금(원)", ["3. 1주당 배당금(원)"])).toBe(true);
  });

  it("숫자 사이 공백은 그대로 비교한다", () => {
    expect(normalizeForQuote("1 000 원")).toBe("1 000원");
    expect(quoteFound("1000", ["금액 1 000"])).toBe(false);
    expect(quoteFound("2024 년", ["2024년"])).toBe(true);
  });

  it("빈 인용 · 글 묶음에 없는 인용은 거짓", () => {
    expect(quoteFound("", ["아무 글"])).toBe(false);
    expect(quoteFound("없는 글", ["아무 글"])).toBe(false);
  });
});
