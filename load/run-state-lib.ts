/** The load generator's per-run state and the helpers that record into it. */
import { redactDiagnostic } from "./diagnostics-lib.ts";
import type { LoadgenConfig } from "../types/loadgen-config.ts";
import type { ClassStats, LoadRun } from "../types/loadgen-run.ts";
import type { RequestClass, RequestTrace, TraceEntry } from "../types/trace.ts";

export const REQUEST_CLASSES: readonly RequestClass[] = ["interactive", "batch"];
export const MAX_REQUEST_ERROR_SNAPSHOTS = 20;
export const MAX_REQUEST_ERROR_BODY_CHARS = 2_048;

export function createClassStats(): ClassStats {
  return {
    logical: 0,
    attempts: 0,
    success: 0,
    localReject: 0, // cheap: refused before upstream work was spent
    upstreamReject: 0, // expensive: 429 after provider capacity was consumed
    /**
     * Tyr 0.30.0 `504 borrowed_admission_deadline`: admitted on a borrowed
     * slot, then abandoned when the bounded post-admission deadline expired.
     *
     * Deliberately its own counter. This is not a cheap local reject — the
     * request was admitted and upstream work had already started — and it is
     * not a server fault either. Folding it into `localReject` would flatter
     * the mechanism by pricing an abandoned in-flight request the same as one
     * refused before it cost anything.
     */
    borrowedDeadlineAbandoned: 0,
    borrowedDeadlineSnapshots: [],
    serverError: 0,
    serverErrorSnapshots: [],
    /**
     * Unexpected client/protocol responses from the upstream request path.
     * This includes non-admission 4xx responses and structured errors delivered
     * inside an otherwise-200 OpenAI SSE stream.
     */
    requestError: 0,
    requestErrorReasons: {},
    requestErrorSnapshots: [],
    transportError: 0,
    exhausted: 0, // gave up after maxAttempts
    /**
     * Logical requests still incomplete when a censoring hard drain ceiling
     * fired. They remain failures: they are never added to phaseSamples, never
     * receive synthetic latency/TTFT values, and therefore contribute zero to
     * SLO goodput.
     */
    drainTimeoutCensored: 0,
    drainTimeoutSnapshots: [],
    outputTokens: 0,
    /**
     * Prompt tokens the server reported, summed over successful requests.
     *
     * Only ever set from a final usage frame. Output tokens fall back to a
     * character estimate when usage is absent; input tokens deliberately do
     * not, because there is no client-side observation to estimate them from
     * and a guess would look exactly like a measurement.
     */
    inputTokens: 0,
    inputTokensReported: 0,
    localRejectReasons: {},
    localRejectPools: {},
    localRejectConstraints: {},
    localRejectDetails: {},
    // Subset of localRejectReasons refused with a zero capacity envelope,
    // keyed by the reason Tyr reported. See zeroCapacityEnvelope().
    localRejectGrantUnavailable: {},
    // One evidence record per local rejection attempt. `detail` is Tyr's
    // complete admission-time capacity snapshot, preserved verbatim.
    localRejectSnapshots: [],
    admissionClassResponses: {},
    firstAttemptAtMs: null,
    lastAttemptAtMs: null,
    lastLocalRejectAtMs: null,
    firstResponseHeadersAtMs: null,
    firstSuccessAtMs: null,
    /**
     * Every completion, kept for the whole run.
     *
     * Distinct from `samples`, which pruneWindows() trims to the rolling
     * metrics window on each scrape. Phase analysis and the summary's class
     * percentiles need the start of the run to still be present when the
     * summary is written, which for any run longer than windowMs the rolling
     * array cannot guarantee. Kept whether or not `--emit-phase-samples` is
     * set; that flag only controls whether it is written out.
     */
    phaseSamples: [],
    attemptSamples: [],
    retryHints: {
      received: 0, // rejections that carried a usable hint
      applied: 0, // hints that moved the wait off blind backoff
      blindSleepMs: 0,
      hintedSleepMs: 0,
    },
    samples: [], // { t, latencyMs, ttftMs }
  };
}

/** A new run. Its clocks start here. */
export function createLoadRun(
  config: Readonly<LoadgenConfig>,
  trace: RequestTrace,
  providerPath: string,
): LoadRun {
  return {
    config,
    trace,
    providerPath,
    stats: { interactive: createClassStats(), batch: createClassStats() },
    inFlight: 0,
    generatorSaturated: 0,
    startedAt: Date.now(),
    startedAtMonotonic: performance.now(),
    metricsRelayPushFailures: 0,
    liveRequests: new Map(),
    runAbort: new AbortController(),
  };
}

/** A response body or header, redacted and cut to the retained length. */
export function boundedErrorBody(config: Readonly<LoadgenConfig>, value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return redactDiagnostic(text, [config.providerApiKey, config.interactiveIdentityToken, config.batchIdentityToken]).slice(0, MAX_REQUEST_ERROR_BODY_CHARS);
}

export function recordRequestError(run: LoadRun, s: ClassStats, {
  entry,
  requestClass,
  attempt,
  status,
  reason,
  body,
}: {
  entry: TraceEntry;
  requestClass: RequestClass;
  attempt: number;
  status: number;
  reason: string;
  body: unknown;
}): void {
  s.requestError += 1;
  s.requestErrorReasons[reason] = (s.requestErrorReasons[reason] ?? 0) + 1;
  if (s.requestErrorSnapshots.length >= MAX_REQUEST_ERROR_SNAPSHOTS) return;
  s.requestErrorSnapshots.push({
    requestId: entry.id,
    requestClass,
    attempt: attempt + 1,
    status,
    reason,
    body: boundedErrorBody(run.config, body),
  });
}

/** Resolves after `ms`, or at once when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    let settled = false;
    const timer = setTimeout(finish, ms);
    const onAbort = () => {
      clearTimeout(timer);
      finish();
    };
    function finish() {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Milliseconds since the run began. Wall-clock `t` is kept for the metrics
 * relay, but every lending calculation uses this monotonic offset so it is
 * unaffected by clock adjustment mid-run.
 */
export function offsetMs(run: LoadRun): number {
  return performance.now() - run.startedAtMonotonic;
}

/** First attempt, first 2xx response headers, and first fully completed request for each class. */
export function markAttempt(run: LoadRun, cls: RequestClass): void {
  const s = run.stats[cls];
  const at = +offsetMs(run).toFixed(1);
  if (s.firstAttemptAtMs === null) s.firstAttemptAtMs = at;
  s.lastAttemptAtMs = at;
}

export function markResponseHeaders(run: LoadRun, cls: RequestClass): void {
  const s = run.stats[cls];
  if (s.firstResponseHeadersAtMs === null) s.firstResponseHeadersAtMs = +offsetMs(run).toFixed(1);
}

export function markSuccess(run: LoadRun, cls: RequestClass): void {
  const s = run.stats[cls];
  if (s.firstSuccessAtMs === null) s.firstSuccessAtMs = +offsetMs(run).toFixed(1);
}

/** Records one completed request. `responseHeadersAtMs` is a monotonic reading. */
export function record(
  run: LoadRun,
  cls: RequestClass,
  arrivalMs: number,
  latencyMs: number,
  ttftMs: number,
  responseHeadersAtMs: number | null,
): void {
  const s = run.stats[cls];
  const completedAtMs = +offsetMs(run).toFixed(1);
  const sample = {
    t: Date.now(),
    // `offsetMs` remains the completion offset for backward compatibility with
    // callers that used phaseSamples before trace-arrival attribution existed.
    offsetMs: completedAtMs,
    arrivalMs: Number.isFinite(arrivalMs) ? +Number(arrivalMs).toFixed(1) : null,
    // When the generator first saw the admission: the successful attempt's 2xx
    // headers, on the same offset clock. An upper bound on the admission decision
    // that can include upstream header latency, never the request's completion.
    responseHeadersAtMs: responseHeadersAtMs !== null && Number.isFinite(responseHeadersAtMs)
      ? +(responseHeadersAtMs - run.startedAtMonotonic).toFixed(1)
      : null,
    completedAtMs,
    latencyMs,
    ttftMs,
  };
  s.samples.push(sample);
  s.phaseSamples.push(sample);
}

/** Trims each class's rolling samples to the metrics window. */
export function pruneWindows(run: LoadRun, now: number = Date.now()): void {
  for (const cls of REQUEST_CLASSES) {
    const s = run.stats[cls];
    const cutoff = now - run.config.windowMs;
    let i = 0;
    while (i < s.samples.length && s.samples[i].t < cutoff) i += 1;
    if (i > 0) s.samples.splice(0, i);
  }
}
