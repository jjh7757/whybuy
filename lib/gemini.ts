import "server-only";
import { logEvent } from "@/lib/events";

const API_KEY = process.env.GEMINI_API_KEY!;

// gemini-2.0-flash는 단종되어 404를 반환합니다.
// 2.5-flash-lite는 숫자를 다시 읽어주는 수준이고, 3.5-flash는 용어의 의미를 설명합니다.
// 지연 차이는 약 200ms이므로 8초 예산 안에서 품질을 택합니다.
const MODEL = "gemini-3.5-flash";

// Vercel 함수 제한이 10초이므로 그보다 이르게 끊습니다.
const TIMEOUT_MS = 8000;

/**
 * 🔴 모든 프롬프트에 붙는 공통 금지 규칙입니다.
 *
 * 법적으로는 특정 종목 매수 권유가 유사투자자문 영역에 접근하고,
 * 목적상으로는 AI 의견을 따라가는 순간 "사용자가 자기 판단을 설명하게 만든다"는
 * 이 서비스의 존재 이유와 정반대가 됩니다.
 */
export const SAFETY_RULES = `다음 규칙을 반드시 지키십시오.
- 특정 종목의 매수·매도를 권유하지 마십시오.
- 목표 가격이나 수익률을 예측하지 마십시오.
- 사용자의 판단이 옳거나 틀렸다고 평가하지 마십시오.
- 숫자가 무엇을 의미하는지 설명하는 데까지만 답하십시오.`;

export type GeminiResult =
  | { ok: true; text: string }
  | { ok: false; reason: string };

/**
 * Gemini를 호출합니다. **절대 throw하지 않습니다.**
 *
 * AI는 부가 기능이므로 실패가 화면을 깨뜨리면 안 됩니다(예외 2.7).
 * 호출부는 ok 여부만 보고 AI 영역만 대체 문구로 바꿉니다.
 */
export async function generateText(
  prompt: string,
  purpose: string,
): Promise<GeminiResult> {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${API_KEY}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.4,
            maxOutputTokens: 2048,
            // 사고 과정을 끄지 않으면 짧은 답변에도 지연이 크게 늘어납니다.
            thinkingConfig: { thinkingBudget: 0 },
          },
        }),
      },
    );

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      await logEvent("llm_call_failed", "operation", {
        purpose,
        error: `HTTP ${res.status} ${body.slice(0, 300)}`,
      });
      return { ok: false, reason: `HTTP ${res.status}` };
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text =
      data.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? "")
        .join("")
        .trim() ?? "";

    if (!text) {
      await logEvent("llm_call_failed", "operation", {
        purpose,
        error: "empty response",
      });
      return { ok: false, reason: "빈 응답" };
    }

    return { ok: true, text };
  } catch (err) {
    // AbortSignal.timeout은 TimeoutError를 던집니다.
    const message = err instanceof Error ? err.message : String(err);
    await logEvent("llm_call_failed", "operation", { purpose, error: message });
    return { ok: false, reason: message };
  }
}

/**
 * 🔴 근거 확인 보고서(설계서 5.4절)에만 더 붙이는 한 줄입니다.
 *
 * 판정은 "근거로 든 사실" 에 대한 것이지 "매수 결정" 에 대한 것이 아닙니다.
 * 이 줄이 없으면 "실적이 확인됐으니 잘 산 것" 처럼 결정을 평가하는 글이 나와
 * `SAFETY_RULES` 의 "옳고 그름을 평가하지 않는다" 와 부딪힙니다.
 */
export const REPORT_SAFETY_LINE =
  "- 근거로 든 사실이 확인됐는지만 말하고, 매수 · 매도 결정이 옳았는지는 말하지 마십시오.";

/** Gemini REST 의 대화 한 칸입니다. 모델이 준 칸은 받은 그대로 되돌려 보냅니다. */
export type GeminiPart = {
  text?: string;
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
  /** Gemini 3 계열은 함수 호출 칸에 서명을 붙이고, 다음 요청에 그대로 돌려받아야 합니다. */
  thoughtSignature?: string;
  [key: string]: unknown;
};

export type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

export type FunctionDeclaration = {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
};

export type FunctionCall = { id?: string; name: string; args: Record<string, unknown> };

export type GeminiToolsResult =
  | { ok: true; kind: "calls"; calls: FunctionCall[]; modelContent: GeminiContent }
  | { ok: true; kind: "text"; text: string; modelContent: GeminiContent }
  | { ok: false; reason: string };

export type GeminiToolsOptions = {
  /** AUTO: 모델이 고름, NONE: 도구를 더 부르지 못하게 하고 답을 쓰게 함(호출 한도 도달). */
  mode?: "AUTO" | "NONE";
  systemInstruction?: string;
  /** 판정은 같은 입력에 같은 답이 나와야 평가가 재현되므로 기본 0 입니다. */
  temperature?: number;
};

/**
 * 함수 호출(도구 사용)을 지원하는 Gemini 호출입니다. **절대 throw하지 않습니다.**
 *
 * `generateText` 와 모델 · 8초 끊기 · 실패 기록 방식이 같습니다. 다른 점은
 * 대화 전체(`contents`)를 받아 "도구를 부르겠다"(calls) 또는 "답을 썼다"(text)
 * 중 하나를 돌려준다는 것입니다. 도구를 실제로 실행하는 일은 호출부(에이전트
 * 그래프)가 합니다.
 *
 * 🔴 `declarations` 가 비면 `tools` 를 아예 보내지 않습니다 — 평가 기준선(도구
 * 없이 한 번에 판정)이 같은 함수 · 같은 설정을 쓰게 하려는 것입니다.
 */
export async function generateWithTools(
  contents: GeminiContent[],
  declarations: FunctionDeclaration[],
  purpose: string,
  options: GeminiToolsOptions = {},
): Promise<GeminiToolsResult> {
  try {
    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        temperature: options.temperature ?? 0,
        maxOutputTokens: 2048,
        thinkingConfig: { thinkingBudget: 0 },
      },
    };
    if (options.systemInstruction) {
      body.systemInstruction = { parts: [{ text: options.systemInstruction }] };
    }
    if (declarations.length > 0) {
      body.tools = [{ functionDeclarations: declarations }];
      body.toolConfig = { functionCallingConfig: { mode: options.mode ?? "AUTO" } };
    }

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${API_KEY}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        body: JSON.stringify(body),
      },
    );

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      await logEvent("llm_call_failed", "operation", {
        purpose,
        error: `HTTP ${res.status} ${text.slice(0, 300)}`,
      });
      return { ok: false, reason: `HTTP ${res.status}` };
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { role?: string; parts?: GeminiPart[] } }>;
    };
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const modelContent: GeminiContent = { role: "model", parts };

    const calls: FunctionCall[] = parts
      .filter((p) => p.functionCall?.name)
      .map((p) => ({
        id: p.functionCall!.id,
        name: p.functionCall!.name,
        args: p.functionCall!.args ?? {},
      }));
    if (calls.length > 0) return { ok: true, kind: "calls", calls, modelContent };

    // 사고 과정 칸(thought: true)은 답이 아니므로 뺍니다(지금은 사고를 꺼 두어 보통 없음).
    const text = parts
      .filter((p) => p.thought !== true)
      .map((p) => p.text ?? "")
      .join("")
      .trim();
    if (!text) {
      await logEvent("llm_call_failed", "operation", { purpose, error: "empty response" });
      return { ok: false, reason: "빈 응답" };
    }
    return { ok: true, kind: "text", text, modelContent };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await logEvent("llm_call_failed", "operation", { purpose, error: message });
    return { ok: false, reason: message };
  }
}
