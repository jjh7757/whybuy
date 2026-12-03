/**
 * 근거 확인 에이전트 평가(설계서 9절).
 *
 *   npm run eval:report -- --mode agent
 *   npm run eval:report -- --mode baseline
 *   (= npx tsx --conditions=react-server scripts/eval_report_agent.ts --mode agent)
 *
 * 선택: --gold <경로>(기본 eval/gold/gold_set.json) · --limit <N> · --gap-ms <주문 사이 쉬는 ms, 기본 1000>
 *
 * 🔴 `--conditions=react-server` 는 `server-only` 를 Next 서버 번들과 같은 빈 모듈로
 * 풀게 합니다. 없으면 lib/gemini.ts 등의 `import "server-only"` 가 일부러 throw 합니다.
 *
 * 🔴 정답(`gold`)은 에이전트에 넘기지 않습니다. 에이전트가 받는 것은 실제 주문과 같은
 * 칸(종목 · 매수일 · 기준일 · 근거 유형 · 메모)뿐이고, 정답은 끝난 뒤 비교에만 씁니다.
 * 결과를 본 뒤 정답 세트에 맞춰 프롬프트를 고치지 않습니다(9절 4).
 *
 * 결과는 "정확도" 가 아니라 "Opus 정답과의 일치" 입니다(사람이 확인하지 않은 정답).
 */
import fs from "node:fs";
import path from "node:path";
import { loadEnvConfig } from "@next/env";

type GoldItem = {
  id: string;
  stock_code: string;
  stock_name: string;
  corp_code: string;
  order_date: string;
  as_of: string;
  side?: "buy" | "sell";
  reason_type: string;
  reason_memo: string | null;
  gold: { verdict: string; evidence?: Array<{ source_id: string; url?: string; quote?: string }>; note?: string };
};

type Row = {
  id: string;
  reason_type: string;
  verdict: string | null;
  gold_verdict: string;
  match: boolean;
  status: string;
  summary: string;
  evidence: Array<{ source_id: string; url: string; quote: string; fact: string | null }>;
  gold_source_ids: string[];
  fabricated: number;
  /** 출처 글에 그대로 없어 버린 인용 수(13.2) */
  dropped_quotes: number;
  /** 실제로 받은 공시 본문 수 */
  read_calls: number;
  toolCalls: number;
  llmCalls: number;
  ms: number;
  toolsUsed: string[];
  error: string | null;
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const percentile = (sorted: number[], p: number) =>
  sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const mode = arg("mode");
  if (mode !== "agent" && mode !== "baseline") {
    console.error("사용: --mode agent | --mode baseline");
    process.exit(2);
  }
  const root = process.cwd();
  const goldPath = path.resolve(root, arg("gold") ?? "eval/gold/gold_set.json");
  const limit = arg("limit") ? Number(arg("limit")) : Infinity;
  const gapMs = arg("gap-ms") ? Number(arg("gap-ms")) : 1000;

  // 🔴 .env.local 을 직접 읽되 값은 찍지 않습니다(불러온 파일 이름 안내도 끕니다).
  loadEnvConfig(root, true, { info: () => {}, error: () => {} });
  // 평가 중에는 운영 event_logs 에 쓰지 않습니다(lib/events.ts).
  process.env.WHYBUY_EVAL = "1";
  const missing = ["GEMINI_API_KEY", "DART_API_KEY"].filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`환경변수가 없습니다: ${missing.join(", ")} (.env.local 확인)`);
    process.exit(2);
  }

  // 키를 읽은 뒤에 불러와야 모듈 맨 위에서 읽는 상수(lib/gemini.ts 의 API_KEY)가 채워집니다.
  const { checkOrder, checkOrderBaseline } = await import("../lib/report/agent");
  const run = mode === "agent" ? checkOrder : checkOrderBaseline;

  const gold = JSON.parse(fs.readFileSync(goldPath, "utf-8")) as { items: GoldItem[] };
  const items = gold.items.slice(0, limit);

  const outDir = path.resolve(root, "eval/results");
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = path.join(outDir, `${mode}_${stamp}.json`);

  const rows: Row[] = [];
  const save = () =>
    fs.writeFileSync(
      outPath,
      JSON.stringify({ mode, gold: path.relative(root, goldPath), startedAt: stamp, rows }, null, 2),
    );

  for (const [n, g] of items.entries()) {
    const result = await run({
      stockCode: g.stock_code,
      stockName: g.stock_name,
      corpCode: g.corp_code,
      orderDate: g.order_date,
      asOf: g.as_of,
      reasonType: g.reason_type,
      reasonMemo: g.reason_memo,
      side: g.side ?? "buy",
    });
    const row: Row = {
      id: g.id,
      reason_type: g.reason_type,
      verdict: result.verdict,
      gold_verdict: g.gold.verdict,
      match: result.verdict === g.gold.verdict,
      status: result.status,
      summary: result.summary,
      evidence: result.evidence.map((e) => ({ source_id: e.source_id, url: e.url, quote: e.quote, fact: e.fact })),
      gold_source_ids: (g.gold.evidence ?? []).map((e) => e.source_id),
      fabricated: result.fabricated,
      dropped_quotes: result.droppedQuotes,
      read_calls: result.readCalls,
      toolCalls: result.toolCalls,
      llmCalls: result.llmCalls,
      ms: result.ms,
      toolsUsed: result.toolsUsed,
      error: result.error ?? null,
    };
    rows.push(row);
    save();
    console.log(
      `[${n + 1}/${items.length}] ${row.id} ${row.reason_type}: ${row.verdict} (정답 ${row.gold_verdict}) ${
        row.match ? "일치" : "불일치"
      } · 도구 ${row.toolCalls} · 본문 ${row.read_calls} · LLM ${row.llmCalls} · ${(row.ms / 1000).toFixed(1)}초${
        row.fabricated ? ` · 지어낸 출처 ${row.fabricated}` : ""
      }${row.dropped_quotes ? ` · 버린 인용 ${row.dropped_quotes}` : ""}${row.status === "failed" ? ` · 실패(${row.error})` : ""}`,
    );
    if (n < items.length - 1 && gapMs > 0) await sleep(gapMs);
  }

  // ─── 요약 ───
  const agree = rows.filter((r) => r.match).length;
  console.log(`\n== ${mode} — Opus 정답과의 일치 ${agree}/${rows.length} ==`);
  const types = [...new Set(rows.map((r) => r.reason_type))];
  for (const t of types) {
    const sub = rows.filter((r) => r.reason_type === t);
    console.log(`  ${t}: ${sub.filter((r) => r.match).length}/${sub.length}`);
  }
  const fabricatedRows = rows.filter((r) => r.fabricated > 0);
  console.log(
    `지어낸 출처(검사에 걸림): ${fabricatedRows.length}건 / 출처 ${rows.reduce((s, r) => s + r.fabricated, 0)}개`,
  );
  const dropped = rows.reduce((s, r) => s + r.dropped_quotes, 0);
  console.log(`버린 인용(출처 글에 그대로 없음): ${rows.filter((r) => r.dropped_quotes > 0).length}건 / 인용 ${dropped}개`);
  console.log(`실패(LLM · 답 읽기): ${rows.filter((r) => r.status === "failed").length}건`);
  const secs = rows.map((r) => r.ms / 1000).sort((a, b) => a - b);
  console.log(
    `시간(초) 중앙 ${percentile(secs, 0.5).toFixed(1)} / p90 ${percentile(secs, 0.9).toFixed(1)} / 최대 ${(secs.at(-1) ?? 0).toFixed(1)}`,
  );
  const avg = (k: "toolCalls" | "llmCalls" | "read_calls") => (rows.reduce((s, r) => s + r[k], 0) / Math.max(1, rows.length)).toFixed(2);
  console.log(
    `평균 도구 호출 ${avg("toolCalls")} · 평균 본문 열기 ${avg("read_calls")} · 평균 LLM 호출 ${avg("llmCalls")}`,
  );
  console.log(`결과 파일: ${path.relative(root, outPath)}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
