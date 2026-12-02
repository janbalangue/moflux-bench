/**
 * The parts of the OpenAI compatibility benchmark that send nothing and write
 * nothing: its prompts, the most a run can cost, what it reads from a streamed
 * response, and the summary of an arm's requests.
 */
import { performance } from "node:perf_hooks";
import { observeOpenAIStreamEvent } from "./openai-api-lib.ts";
import type { TokenPricing } from "../types/openai.ts";

/** One request's outcome, as far as an arm's summary reads it. */
export interface LiveRecord {
  ok: boolean;
  ttftMs?: number;
  latencyMs?: number;
  promptTokens?: number | null;
  completionTokens?: number | null;
  /** What the request cost at the run's pricing. Set on a success. */
  actualCostUsd?: number;
}

export const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

export function promptFor(index: number): string {
  // Same prompt is replayed through both arms. Arm order alternates by pair so
  // any provider-side prompt-cache benefit is balanced rather than assigned to
  // one arm systematically.
  return `MoFlux live benchmark pair ${index}. Reply with exactly: moflux-${index}-ok`;
}

/**
 * The most a run of `requestsPerArm` pairs can cost, and the token counts that
 * figure assumes. `requestsPerArm` is at least 1.
 */
export function conservativeSpend({ requestsPerArm, maxOutputTokens, pricing }: {
  requestsPerArm: number;
  maxOutputTokens: number;
  pricing: TokenPricing;
}) {
  const maxPromptBytes = Math.max(
    ...Array.from(
      { length: requestsPerArm },
      (_, index) => Buffer.byteLength(promptFor(index + 1), "utf8"),
    ),
  );

  // For ASCII benchmark prompts, token count cannot exceed UTF-8 bytes. Add a
  // large fixed envelope for chat framing/special tokens so this stays a
  // conservative spend guard instead of a tokenizer estimate.
  const conservativeInputTokensPerCall = maxPromptBytes + 256;
  const plannedCalls = requestsPerArm * 2;

  const worstCaseUsd = plannedCalls * (
    (conservativeInputTokensPerCall * pricing.input) / 1_000_000 +
    (maxOutputTokens * pricing.output) / 1_000_000
  );
  return { conservativeInputTokensPerCall, plannedCalls, worstCaseUsd };
}

/**
 * Reads a streamed response to its end: when the first text arrived, how much
 * text there was, and the usage the provider reported last. `startedAt` is the
 * `performance.now()` reading taken when the request was sent.
 */
export async function parseStream(response: Response, startedAt: number, api: string) {
  let ttftMs: number | null = null;
  let promptTokens: number | null = null;
  let completionTokens: number | null = null;
  let textChars = 0;

  if (!response.body) {
    return { ttftMs, promptTokens, completionTokens, textChars };
  }

  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });

    let boundary: number;

    while ((boundary = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);

      for (const line of frame.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;

        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;

        let parsed: unknown;

        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }

        const observed = observeOpenAIStreamEvent(parsed, api);

        if (observed.text.length > 0) {
          if (ttftMs === null) {
            ttftMs = performance.now() - startedAt;
          }

          textChars += observed.text.length;
        }

        if (observed.usage) {
          promptTokens = observed.usage.input;
          completionTokens = observed.usage.output;
        }
      }
    }
  }

  return {
    ttftMs,
    promptTokens,
    completionTokens,
    textChars,
  };
}

/** Nearest-rank percentile over the finite values only; null when there are none. */
export function percentile(values: readonly unknown[], q: number): number | null {
  const finite = values
    .filter(isFiniteNumber)
    .sort((a, b) => a - b);

  if (finite.length === 0) return null;

  const index = Math.min(
    finite.length - 1,
    Math.max(0, Math.ceil(q * finite.length) - 1),
  );

  return +finite[index].toFixed(2);
}

export function summarizeArm(records: readonly LiveRecord[]) {
  const successes = records.filter((record) => record.ok);
  const actualCosts = successes
    .map((record) => record.actualCostUsd)
    .filter(isFiniteNumber);

  return {
    requests: records.length,
    success: successes.length,
    failures: records.length - successes.length,
    successRate:
      records.length === 0
        ? 0
        : +(successes.length / records.length).toFixed(4),
    ttftMs: {
      p50: percentile(
        successes.map((record) => record.ttftMs),
        0.5,
      ),
      p95: percentile(
        successes.map((record) => record.ttftMs),
        0.95,
      ),
    },
    latencyMs: {
      p50: percentile(
        successes.map((record) => record.latencyMs),
        0.5,
      ),
      p95: percentile(
        successes.map((record) => record.latencyMs),
        0.95,
      ),
    },
    promptTokens: successes.reduce(
      (sum, record) => sum + (Number(record.promptTokens) || 0),
      0,
    ),
    completionTokens: successes.reduce(
      (sum, record) => sum + (Number(record.completionTokens) || 0),
      0,
    ),
    actualCostUsd:
      actualCosts.length === successes.length
        ? +actualCosts.reduce((sum, value) => sum + value, 0).toFixed(8)
        : null,
  };
}
