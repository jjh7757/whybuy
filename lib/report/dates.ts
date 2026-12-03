/**
 * 날짜 도우미입니다. 날짜는 모두 한국 날짜 "YYYY-MM-DD" 문자열로 다룹니다.
 *
 * 🔴 Date 객체를 그대로 넘기지 않는 이유: 서버(Vercel)는 UTC 로 돌고 DART ·
 * 주문 날짜는 한국 날짜라, 자정 앞뒤 9시간 동안 하루가 어긋납니다. 확인 구간
 * "매수일 다음 날 ~ 기준일" 이 하루 밀리면 그날 나온 공시가 들어가거나 빠집니다.
 */

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export function isYmd(v: unknown): v is string {
  return typeof v === "string" && YMD.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
}

/** "2024-05-01" + n일 → "2024-05-02" (달력 계산만, 시간대 영향 없음) */
export function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** "2024-05-01" → "20240501" (DART · KIS 요청 형식) */
export const compact = (ymd: string) => ymd.replaceAll("-", "");

/** "20240501" 또는 "2024.05.01" → "2024-05-01", 형식이 다르면 "" */
export function fromDigits(raw: string): string {
  const d = raw.replace(/\D/g, "");
  return d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : "";
}

/** 시각(ISO 문자열 · Date)을 한국 날짜로 바꿉니다. */
export function kstDate(at: string | Date = new Date()): string {
  const d = typeof at === "string" ? new Date(at) : at;
  return new Date(d.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** 두 날짜 사이 일수(b − a) */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export type CheckWindow = { since: string; until: string };

/**
 * 확인 구간(설계서 5.2.1): **매수일 다음 날 ~ 기준일**.
 *
 * 운영에서는 기준일 = 오늘, 평가에서는 주문마다 정해 둔 `as_of` 입니다. 모든
 * 도구가 이 구간을 받아 같은 입력에 같은 결과를 내야 평가가 재현됩니다.
 * 매수 당일에 확인하면 구간이 비므로 `null` 입니다.
 */
export function checkWindow(orderDate: string, asOf: string): CheckWindow | null {
  const since = addDays(orderDate, 1);
  return since <= asOf ? { since, until: asOf } : null;
}
