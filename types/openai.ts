/**
 * Shapes of the two experiments that call OpenAI: the compatibility benchmark
 * (`demo/openai-live.ts`) and the overload comparison with its calibration
 * (`demo/openai-overload.ts`). Each is what more than one module reads or
 * writes.
 *
 * A record or a summary is also read back from a file an earlier run wrote,
 * so the view a summary is computed from has every field optional.
 */

/** A model's price in US dollars per million tokens. */
export interface TokenPricing {
  input: number;
  output: number;
}

/** What a run's budget is drawn up from, whatever its mode. */
export interface BudgetContext {
  model: string;
  /** "compare" or "calibrate". */
  mode: string;
  pricing: TokenPricing;
  /** The most the run may cost by the conservative estimate. */
  maxUsd: number;
}

/** One request of a compare trace. */
export interface CompareTraceEntry {
  requestId: string;
  /** "interactive" or "batch". */
  workloadClass: string;
  /** When the request is sent, from the start of the run. */
  offsetMs: number;
  maxOutputTokens: number;
  prompt: string;
}

/** What one call to the provider needs: a trace entry without its time, a calibration sample or a recovery probe. */
export type OverloadRequest = Pick<CompareTraceEntry, "requestId" | "workloadClass" | "prompt" | "maxOutputTokens">;

/** The six rate-limit headers of a response, as they were sent. One that was not sent is null. */
export interface RateLimitHeaders {
  limitRequests: string | null;
  remainingRequests: string | null;
  resetRequests: string | null;
  limitTokens: string | null;
  remainingTokens: string | null;
  resetTokens: string | null;
}

/** One request's outcome in an arm, as far as a summary reads it. */
export interface OverloadRecord {
  ok?: boolean;
  workloadClass?: string;
  /** "static_local", "moflux_local" or "provider_429" for a rejected request. */
  rejectionOrigin?: string | null;
  /** "provider", "moflux_gateway" or "transport" for a failed one. */
  failureOrigin?: string | null;
  status?: number | string | null;
  providerAttempted?: boolean;
  ttftMs?: number | null;
  latencyMs?: number | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  actualCostUsd?: number | null;
}

/**
 * One request's outcome as the overload runner records it. The timings, the
 * usage and the response's headers are present as far as the request got: a
 * request no response came back for has none of them.
 */
export interface RequestRecord {
  /** The run of a comparison, 1 for a calibration request, 0 for a recovery probe. */
  run: number;
  arm: string;
  requestId: string;
  workloadClass: string;
  scheduledOffsetMs: number;
  dispatchDelayMs: number;
  ok: boolean;
  /** The response's status. Null when none came, 429 for a request the static cap turned away. */
  status: number | null;
  headersMs?: number;
  ttftMs?: number;
  latencyMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  outputChars?: number;
  actualCostUsd?: number;
  providerAttempted: boolean;
  /** "static_local", "moflux_local" or "provider_429" for a rejected request. */
  rejectionOrigin: string | null;
  /** "provider", "moflux_gateway" or "transport" for a failed one. */
  failureOrigin: string | null;
  admissionReason?: string | null;
  admissionClass?: string | null;
  admissionRevision?: string | null;
  providerRequestId?: string | null;
  rateLimit?: RateLimitHeaders;
  retryAfter?: string | null;
  error?: string;
}

/** Counts, percentiles and measured cost over a set of records. */
export interface OverloadRecordsSummary {
  offered: number;
  providerAttempts: number;
  success: number;
  failures: number;
  successRate: number;
  localRejects: number;
  provider429s: number;
  provider5xx: number;
  providerOtherFailures: number;
  gatewayFailures: number;
  transportFailures: number;
  ttftMs: { p50: number | null; p95: number | null };
  latencyMs: { p50: number | null; p95: number | null };
  goodputRps: number;
  promptTokens: number;
  completionTokens: number;
  measuredSuccessfulUsageCostUsd: number;
}

/** An arm's summary: all of its records, then each workload class's. */
export type OverloadArmSummary = OverloadRecordsSummary & {
  classes: Record<string, OverloadRecordsSummary>;
};

/** One of the provider's two rate limits as a response's headers gave it. */
export interface RateLimitMetric {
  readonly limit: number | null;
  readonly remaining: number | null;
  /** What is left of the limit, from 0 to 1. Null unless both headers were sent as usable numbers. */
  readonly ratio: number | null;
  /** When the limit resets, as the header said it. */
  readonly reset: string | null;
  /** The same in milliseconds. Null when the header is missing or is not a duration. */
  readonly resetMs: number | null;
}

/** The provider's request and token limits at one response. */
export interface RateLimitSnapshot {
  readonly requests: RateLimitMetric;
  readonly tokens: RateLimitMetric;
}

/** How much of the provider's rate limits must be left before an arm or a calibration stage starts, and how long to wait for it. */
export interface RateLimitIsolation {
  /** The share of each limit that must be left, above 0 and at most 1. */
  targetRatio: number;
  timeoutMs: number;
  maxProbes: number;
}

/** One probe of a recovery gate. */
export interface RecoveryObservation {
  probe: number;
  status: number | null;
  provider429: boolean;
  failureOrigin: string | null;
  retryAfter: string | null;
  requests: RateLimitMetric;
  tokens: RateLimitMetric;
}

/** The gate in front of an arm or a calibration stage: whether the provider's limits had recovered, and the probes that showed it. */
export interface RecoveryGate {
  label: string;
  passed: boolean;
  targetRatio: number;
  probes: number;
  waitedMs: number;
  /** The limits at the last probe. Null only when no probe was sent. */
  startHeadroom: RateLimitSnapshot | null;
  /** What the probes cost. */
  measuredSuccessfulUsageCostUsd: number;
  /** Why the gate did not pass. Left out when it did. */
  failureReason?: string;
  observations: RecoveryObservation[];
}
