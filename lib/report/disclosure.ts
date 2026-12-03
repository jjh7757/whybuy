import { inflateRawSync } from "node:zlib";

/**
 * 공시 본문(DART `document.xml`) 읽기 — 설계서 13.2.
 *
 * DART 는 접수번호마다 zip 하나를 주고, 그 안의 `<접수번호>.xml` 이 실제로는 HTML 서식
 * (표 + 글)입니다. 이 파일은 **네트워크 없이** zip 풀기 · 글자 풀기 · 표 읽기 · 항목 뽑기만
 * 합니다(받아오는 일은 lib/report/tools.ts). 그래서 시험은 저장해 둔 실제 응답으로 돕니다.
 *
 * 🔴 항목은 코드가 뽑습니다. LLM 에게 본문 전체를 주고 "주당 배당금을 찾아라" 하면
 * 종류주식 금액이나 작년 금액을 집어 올 수 있고, 화면 숫자를 LLM 글에서 가져오게 됩니다.
 */

// ─── zip ────────────────────────────────────────────────────────────

export type ZipEntry = { name: string; data: Buffer };

/**
 * 아주 작은 zip 풀기(중앙 디렉터리 기준, 저장 · deflate 만). DART 공시 zip 은 이 둘뿐이라
 * 라이브러리를 들이지 않습니다. zip 이 아니면 null — DART 는 오류를 zip 대신 글로 줍니다.
 */
export function unzip(buf: Buffer): ZipEntry[] | null {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  try {
    const count = buf.readUInt16LE(eocd + 10);
    let p = buf.readUInt32LE(eocd + 16);
    const out: ZipEntry[] = [];
    for (let k = 0; k < count; k++) {
      if (buf.readUInt32LE(p) !== 0x02014b50) return null;
      const method = buf.readUInt16LE(p + 10);
      const csize = buf.readUInt32LE(p + 20);
      const nlen = buf.readUInt16LE(p + 28);
      const xlen = buf.readUInt16LE(p + 30);
      const clen = buf.readUInt16LE(p + 32);
      const off = buf.readUInt32LE(p + 42);
      const name = buf.subarray(p + 46, p + 46 + nlen).toString("utf-8");
      const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
      const raw = buf.subarray(start, start + csize);
      if (method === 0) out.push({ name, data: Buffer.from(raw) });
      else if (method === 8) out.push({ name, data: inflateRawSync(raw) });
      p += 46 + nlen + xlen + clen;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * 본문 글자 풀기. 최근 공시는 UTF-8 인데 머리에는 euc-kr 이라고 적혀 있고, 2019년쯤
 * 공시는 실제로 EUC-KR 입니다. 그래서 머리 선언을 믿지 않고 UTF-8 로 풀어 깨진 글자가
 * 있으면 EUC-KR 로 다시 풉니다.
 */
export function decodeDocument(data: Buffer): string {
  const utf8 = new TextDecoder("utf-8").decode(data);
  if (!utf8.includes("�")) return utf8;
  try {
    return new TextDecoder("euc-kr").decode(data);
  } catch {
    return utf8;
  }
}

// ─── HTML 표 ────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", middot: "·" };

/** 태그를 벗기고 공백을 한 칸으로 모읍니다. */
export function cleanText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[\s 　]+/g, " ")
    .trim();
}

/** 칸 하나. rowspan 으로 아래 줄에 이어진 칸은 같은 id 를 가집니다. */
type Cell = { id: number; text: string };
export type Table = { rows: Cell[][]; text: string };

/**
 * 표를 rowspan · colspan 을 펼친 격자로 읽습니다. 같은 칸이 여러 자리를 차지하면 id 가
 * 같아, 줄을 읽을 때 한 번만 셉니다(`distinct`).
 */
function parseTable(html: string, nextId: () => number): Cell[][] {
  const grid: Cell[][] = [];
  const carry: Array<{ cell: Cell; left: number } | undefined> = [];
  const rows = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) ?? [];
  for (const tr of rows) {
    const row: Cell[] = [];
    const cells = [...tr.matchAll(/<(td|th)\b([^>]*)>([\s\S]*?)<\/\1>/gi)];
    let col = 0;
    const fillCarry = () => {
      while (carry[col] && carry[col]!.left > 0) {
        row.push(carry[col]!.cell);
        carry[col]!.left--;
        col++;
      }
    };
    for (const m of cells) {
      fillCarry();
      const attrs = m[2];
      const rowspan = Number(/rowspan\s*=\s*["']?(\d+)/i.exec(attrs)?.[1] ?? 1);
      const colspan = Number(/colspan\s*=\s*["']?(\d+)/i.exec(attrs)?.[1] ?? 1);
      const cell: Cell = { id: nextId(), text: cleanText(m[3]) };
      for (let c = 0; c < Math.max(1, colspan); c++) {
        row.push(cell);
        if (rowspan > 1) carry[col] = { cell, left: rowspan - 1 };
        col++;
      }
    }
    fillCarry();
    grid.push(row);
  }
  return grid;
}

/** 같은 칸(id)이 여러 자리를 차지해도 한 번만 남깁니다. */
const distinct = (row: Cell[]) => row.filter((c, i) => row.findIndex((d) => d.id === c.id) === i);

export type ParsedHtml = {
  tables: Table[];
  /** 본문 글(표는 한 줄에 칸을 " / " 로 이어 붙임), 문서 순서대로 */
  text: string;
};

/** 문서 전체를 표와 글로 읽습니다. 표는 서로 겹치지 않는다고 봅니다(DART 서식). */
export function parseHtml(html: string): ParsedHtml {
  const body = html.replace(/<head[\s\S]*?<\/head>/gi, " ").replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ");
  let id = 0;
  const nextId = () => ++id;
  const tables: Table[] = [];
  const parts: string[] = [];
  let last = 0;
  for (const m of body.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)) {
    const before = cleanText(body.slice(last, m.index));
    if (before) parts.push(before);
    const rows = parseTable(m[0], nextId);
    const text = rows
      .map((r) => distinct(r).map((c) => c.text).filter(Boolean).join(" / "))
      .filter(Boolean)
      .join("\n");
    tables.push({ rows, text });
    if (text) parts.push(text);
    last = (m.index ?? 0) + m[0].length;
  }
  const tail = cleanText(body.slice(last));
  if (tail) parts.push(tail);
  return { tables, text: parts.join("\n") };
}

// ─── 항목 뽑기 ──────────────────────────────────────────────────────

export type DisclosureKind = "dividend_decision" | "supply_contract" | "facility_investment" | "other";

/** 목록 제목으로 공시 종류를 가립니다(13.2 표). */
export function disclosureKind(title: string): DisclosureKind {
  const t = title.replace(/\s/g, "");
  if (isDividendDecisionTitle(t)) return "dividend_decision";
  if (t.includes("공급계약")) return "supply_contract";
  if (t.includes("시설투자")) return "facility_investment";
  return "other";
}

/**
 * 회사 자신의 배당결정인가. 🔴 "(자회사의 주요경영사항)" 은 자회사의 배당이라 뺍니다.
 * "배당을위한주주명부폐쇄(기준일)결정" 은 기준일만 정한 공시라 뺍니다.
 */
export function isDividendDecisionTitle(title: string): boolean {
  const t = title.replace(/\s/g, "");
  return t.includes("배당") && t.includes("결정") && !t.includes("기준일") && !t.includes("주주명부") && !t.includes("자회사");
}

const squash = (s: string) => s.replace(/[\s·ㆍ]/g, "");

type KV = { label: string; value: string };

/** 줄마다 "앞 칸들 = 이름, 마지막 칸 = 값" 으로 읽습니다(rowspan 이름은 펼쳐진 채로). */
function keyValues(tables: Table[]): KV[] {
  const out: KV[] = [];
  for (const t of tables) {
    for (const row of t.rows) {
      const cells = distinct(row);
      if (cells.length < 2) continue;
      out.push({
        label: cells
          .slice(0, -1)
          .map((c) => c.text)
          .join(" "),
        value: cells[cells.length - 1].text,
      });
    }
  }
  return out;
}

/** 이름에 열쇠말이 모두 든 첫 줄의 값. 열쇠말 묶음을 차례로 시도합니다(공백 · 가운뎃점 무시). */
function pick(kvs: KV[], ...alternatives: string[][]): string | null {
  for (const keys of alternatives) {
    const hit = kvs.find((kv) => keys.every((k) => squash(kv.label).includes(squash(k))));
    if (hit) return hit.value;
  }
  return null;
}

/** "3,714,679,100" → 3714679100, "-" · 빈칸 → null */
export function amount(v: string | null): number | null {
  if (v === null) return null;
  const s = v.replace(/[,\s원]/g, "");
  if (!s || /^-+$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const isCorrectionTable = (t: Table) => {
  const s = squash(t.text);
  return (s.includes("정정전") && s.includes("정정후")) || s.includes("정정관련공시서류");
};

export type Correction = { item: string; before: string; after: string };

/** 정정 공시의 "정정항목 / 정정전 / 정정후" 줄을 읽습니다. */
function readCorrections(tables: Table[]): Correction[] {
  const out: Correction[] = [];
  for (const t of tables.filter(isCorrectionTable)) {
    let lead: Set<number> | null = null;
    for (const row of t.rows) {
      const cells = distinct(row);
      const at = cells.findIndex((c) => squash(c.text) === "정정항목");
      if (at >= 0) {
        // 머리 줄 앞의 칸("4. 정정사항")은 rowspan 으로 아래 줄에도 이어지므로 뺍니다.
        lead = new Set(cells.slice(0, at).map((c) => c.id));
        continue;
      }
      if (!lead) continue;
      const rest = cells.filter((c) => !lead!.has(c.id));
      if (rest.length >= 3) out.push({ item: rest[0].text, before: rest[1].text, after: rest[2].text });
    }
  }
  return out;
}

export type DocumentFields = {
  kind: DisclosureKind;
  corrected: boolean;
  /** LLM 에게 보여 줄 항목(이름은 한국어 그대로) */
  fields: Record<string, string | number | null>;
  corrections: Correction[];
  /** 배당결정일 때 보통주 1주당 배당금(무배당 `-` 는 0). 그 줄이 없으면 null */
  dividendPerShare: number | null;
  /** 배당결정일 때 배당 종류 원문(예: "분기배당") */
  dividendKindRaw: string | null;
  /** "그 밖" 공시에서 LLM 에게 줄 본문 앞쪽 */
  excerpt: string | null;
  /** 인용 대조용 본문 전체 */
  fullText: string;
};

const EXCERPT_MAX = 2000;

/**
 * 공시 본문 HTML 에서 종류별 항목을 뽑습니다(13.2 표).
 *
 * 정정 공시는 앞에 "정정항목 / 정정전 / 정정후" 표가 있고 뒤에 고친 서식 전체가 붙습니다.
 * 항목은 뒤쪽(고친 서식)에서만 읽고, 정정 내용은 `corrections` 로 따로 둡니다.
 */
export function extractFields(html: string, title: string): DocumentFields {
  const parsed = parseHtml(html);
  const kind = disclosureKind(title);
  const corrected = title.includes("정정") || parsed.tables.some(isCorrectionTable);
  const formTables = parsed.tables.filter((t) => !isCorrectionTable(t));
  const kvs = keyValues(formTables);
  const corrections = readCorrections(parsed.tables);
  const fields: Record<string, string | number | null> = {};
  let dividendPerShare: number | null = null;
  let dividendKindRaw: string | null = null;

  if (corrected) {
    fields["정정사유"] = pick(keyValues(parsed.tables.filter(isCorrectionTable)), ["정정사유"]);
  }

  if (kind === "dividend_decision") {
    dividendKindRaw = pick(kvs, ["배당구분"]);
    const raw = pick(kvs, ["1주당배당금", "보통주"]);
    // 🔴 무배당은 "-" 로 적습니다. 줄이 있는데 숫자가 없으면 0, 줄 자체가 없으면 null(모름).
    dividendPerShare = raw === null ? null : (amount(raw) ?? 0);
    fields["배당구분"] = dividendKindRaw;
    fields["배당종류"] = pick(kvs, ["배당종류"]);
    fields["보통주 1주당 배당금(원)"] = dividendPerShare;
    fields["보통주 시가배당률(%)"] = pick(kvs, ["시가배당", "보통주"]);
    fields["배당기준일"] = pick(kvs, ["배당기준일"]);
    fields["이사회결의일"] = pick(kvs, ["이사회결의일"]);
  } else if (kind === "supply_contract") {
    const termination = title.includes("해지");
    fields["계약명"] = pick(kvs, ["계약해지내용"], ["해지내용"], ["공급계약내용"], ["계약내용"]);
    fields["계약상대"] = pick(kvs, ["계약상대"]);
    fields[termination ? "해지금액(원)" : "계약금액(원)"] = amount(
      termination ? pick(kvs, ["해지금액"]) : pick(kvs, ["계약금액총액"], ["확정계약금액"], ["계약금액"]),
    );
    fields["매출액 대비(%)"] = pick(kvs, ["매출액대비"]);
    fields["계약 시작일"] = pick(kvs, ["계약기간", "시작일"]);
    fields["계약 종료일"] = pick(kvs, ["계약기간", "종료일"]);
    if (termination) {
      fields["해지사유"] = pick(kvs, ["해지사유"]);
      fields["해지일자"] = pick(kvs, ["해지일자"]);
    } else {
      fields["계약일자"] = pick(kvs, ["계약(수주)일자"], ["수주일자"], ["계약일자"]);
    }
  } else if (kind === "facility_investment") {
    fields["투자구분"] = pick(kvs, ["투자구분"]);
    fields["투자대상"] = pick(kvs, ["투자대상"]);
    fields["투자금액(원)"] = amount(pick(kvs, ["투자금액"]));
    fields["자기자본 대비(%)"] = pick(kvs, ["자기자본대비"]);
    fields["투자목적"] = pick(kvs, ["투자목적"]);
    fields["투자 시작일"] = pick(kvs, ["투자기간", "시작일"]);
    fields["투자 종료일"] = pick(kvs, ["투자기간", "종료일"]);
    fields["결정일"] = pick(kvs, ["이사회결의일"], ["결정일"]);
  }

  return {
    kind,
    corrected,
    fields,
    corrections,
    dividendPerShare,
    dividendKindRaw,
    excerpt: kind === "other" ? parsed.text.slice(0, EXCERPT_MAX) : null,
    fullText: parsed.text,
  };
}

// ─── 인용 대조 ──────────────────────────────────────────────────────

/**
 * 인용 대조용 정규화(13.2): 공백 차이는 무시하되 **숫자 사이 공백은 남깁니다**
 * ("1 000" 과 "1000" 은 다른 숫자). kic-alerts 와 같은 규칙입니다.
 */
export function normalizeForQuote(s: string): string {
  const one = s.normalize("NFC").replace(/[\s 　]+/g, " ").trim();
  return one.replace(/ /g, (_m, offset: number, str: string) =>
    /\d/.test(str[offset - 1] ?? "") && /\d/.test(str[offset + 1] ?? "") ? " " : "",
  );
}

/** 인용이 글 묶음 가운데 하나 안에 문자 그대로 있나. 빈 인용은 대조할 수 없어 거짓. */
export function quoteFound(quote: string, corpus: string[]): boolean {
  const q = normalizeForQuote(quote);
  if (!q) return false;
  return corpus.some((c) => normalizeForQuote(c).includes(q));
}
