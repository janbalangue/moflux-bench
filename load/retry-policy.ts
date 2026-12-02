/**
 * Shared retry-hint policy for the benchmark load generator.
 *
 * Tyr 0.19.0 emits `x-admission-retry-after-ms` and `Retry-After` on local
 * admission rejections. Hints are floors: the client never retries sooner
 * than its ordinary exponential backoff would have allowed.
 */

/** The part of a response the policy reads. A fetch Response satisfies it. */
export interface HintedResponse {
  headers?: { get?: (name: string) => string | null | undefined } | null;
}

/** How long to wait before the next attempt, and which policy decided it. */
export type RetryDelay =
  | { kind: "blind"; waitMs: number; blindMs: number; hintMs: null; applied: false }
  | { kind: "hinted"; waitMs: number; blindMs: number; hintMs: number; applied: boolean };

export function numericHeader(response: HintedResponse | null | undefined, name: string): number | null {
  const raw = response?.headers?.get?.(name);
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function retryHintMs(response: HintedResponse | null | undefined): number | null {
  if (!response) return null;
  const milliseconds = numericHeader(response, "x-admission-retry-after-ms");
  if (milliseconds !== null) return milliseconds;
  const seconds = numericHeader(response, "retry-after");
  return seconds === null ? null : seconds * 1000;
}

export function blindBackoffMs(baseMs: number, attempt: number, jitter: number): number {
  return baseMs * 2 ** attempt * jitter;
}

export function hintedBackoffMs(baseMs: number, attempt: number, jitter: number, hintMs: number): number {
  const blind = blindBackoffMs(baseMs, attempt, jitter);
  const spread = Math.min(baseMs, hintMs / 10);
  const serverJitter = (jitter - 0.5) * spread;
  return Math.max(blind, hintMs + serverJitter);
}

export function chooseRetryDelay({
  response,
  honorRetryHints,
  baseMs,
  attempt,
  jitter,
}: {
  response: HintedResponse | null | undefined;
  honorRetryHints: boolean;
  baseMs: number;
  attempt: number;
  jitter: number;
}): RetryDelay {
  const blindMs = blindBackoffMs(baseMs, attempt, jitter);
  const hintMs = honorRetryHints ? retryHintMs(response) : null;
  if (hintMs === null) {
    return { kind: "blind", waitMs: blindMs, blindMs, hintMs: null, applied: false };
  }
  const waitMs = hintedBackoffMs(baseMs, attempt, jitter, hintMs);
  return {
    kind: "hinted",
    waitMs,
    blindMs,
    hintMs,
    applied: waitMs > blindMs,
  };
}
