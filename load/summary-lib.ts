/** Turns a finished run's counters and samples into the published summary. */
import { offsetMs } from "./run-state-lib.ts";
import type { LoadgenConfig } from "../types/loadgen-config.ts";
import type { ClassStats, DrainResult, LoadRun } from "../types/loadgen-run.ts";
import type {
  BindingConstraint,
  BurstSetupError,
  BurstSetupResult,
  ClassSummary,
  ClockSample,
  LoadSummary,
  PhaseSample,
  PhaseWindows,
  RequestSizeSummary,
  WindowStats,
} from "../types/summary.ts";
import type { RequestClass, RequestTrace } from "../types/trace.ts";

/**
 * Nearest-rank percentile, or `null` when there is nothing to take one of.
 *
 * Returning `0` for an empty distribution — which this did until 0.34.0 — makes
 * "no request completed" indistinguishable from "every request completed
 * instantly", and the two are opposite results. A contention window in which
 * the interactive class was rejected on every attempt reported `ttftP95Ms: 0`
 * and read as the best latency in the run.
 *
 * A count stays a count and a rate stays a rate: zero completions really is
 * zero goodput. It is only the shape of a distribution that is missing rather
 * than zero when there are no observations.
 */
export function percentile(values: readonly number[], p: number): number | null {
  const finite = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const idx = Math.min(finite.length - 1, Math.floor(p * finite.length));
  return finite[idx];
}

/** `+value.toFixed(digits)` that keeps a missing distribution missing. */
export function roundOrNull(value: number | null, digits = 1): number | null {
  return value !== null && Number.isFinite(value) ? +value.toFixed(digits) : null;
}

/** Realized per-request sizes for this class, from the replayed trace. */
export function sizeSummary(trace: Pick<RequestTrace, "entries">, cls: RequestClass): RequestSizeSummary | null {
  const sizes = trace.entries
    .flatMap((entry) => (entry.class === cls && entry.inputChars !== undefined ? [entry.inputChars] : []))
    .sort((a, b) => a - b);
  if (sizes.length === 0) return null;
  const at = (p: number) => sizes[Math.min(sizes.length - 1, Math.max(0, Math.ceil(p * sizes.length) - 1))];
  return {
    n: sizes.length,
    min: sizes[0],
    p50: at(0.5),
    p95: at(0.95),
    max: sizes[sizes.length - 1],
    spread: +(sizes[sizes.length - 1] / sizes[0]).toFixed(1),
  };
}

/**
 * Splits local rejections into the limit that caused them.
 *
 * `tokenBoundShare` is the fraction of refusals a concurrency-only limiter
 * could not have made. A share of zero means the benchmark did not exercise
 * token-aware admission at all, whatever the configuration says.
 */
export function bindingConstraint(
  s: Pick<ClassStats, "localRejectReasons" | "localRejectGrantUnavailable">,
): BindingConstraint {
  const reasons = s.localRejectReasons ?? {};
  const unavailable = s.localRejectGrantUnavailable ?? {};
  const live = (reason: string) => (reasons[reason] ?? 0) - (unavailable[reason] ?? 0);
  const budget = live("budget_limit");
  const concurrency = live("concurrency_limit") + live("queue_limit");
  const total = budget + concurrency;
  return {
    budgetLimited: budget,
    concurrencyLimited: concurrency,
    /**
     * Refusals made while the pool had no capacity at all, whatever reason Tyr
     * reported. They are neither token pressure nor contention, so they are
     * excluded from the two counts above and from `tokenBoundShare`.
     */
    grantUnavailable: Object.values(unavailable).reduce((sum, n) => sum + n, 0),
    tokenBoundShare: total > 0 ? +(budget / total).toFixed(4) : null,
    exercisedTokenAwareness: budget > 0,
  };
}

/**
 * Splits one class's successful requests by their immutable trace arrival.
 *
 * The boundary is the configured `batchStartMs`, not an observed completion:
 * under real contention a request can finish minutes after the phase that
 * offered it. Bucketing by completion time makes a slow control arm appear to
 * have offered no work in the very window whose queueing we are measuring.
 *
 * Reads `phaseSamples`, which is never pruned. `offsetMs` remains completion
 * time for backward compatibility; `arrivalMs` is authoritative for phase
 * membership when present.
 */
export function phaseWindows(
  config: Pick<LoadgenConfig, "batchStartMs" | "durationMs" | "interactiveResumeRps" | "interactiveResumeStartMs">,
  s: Pick<ClassStats, "phaseSamples">,
): PhaseWindows | null {
  const boundaryMs = config.batchStartMs;
  const endMs = config.durationMs;
  if (!Number.isFinite(boundaryMs) || boundaryMs <= 0 || boundaryMs >= endMs) return null;
  const phaseOffset = (x: PhaseSample) =>
    Number.isFinite(Number(x.arrivalMs)) ? Number(x.arrivalMs) : Number(x.offsetMs ?? 0);
  const completedOffset = (x: PhaseSample) =>
    Number.isFinite(Number(x.completedAtMs)) ? Number(x.completedAtMs) : Number(x.offsetMs ?? 0);
  const inRange = (x: PhaseSample, from: number, to: number) => phaseOffset(x) >= from && phaseOffset(x) < to;
  // `completed` and `goodputRps` are counts over a known span and stay numeric
  // even at zero. The four percentiles are `null` when the bucket is empty:
  // an unserved window is missing latency data, not fast latency.
  const describe = (bucket: PhaseSample[], spanMs: number): WindowStats => ({
    completed: bucket.length,
    goodputRps: spanMs > 0 ? +(bucket.length / (spanMs / 1000)).toFixed(3) : null,
    p50Ms: percentile(bucket.map((x) => x.latencyMs), 0.5),
    p95Ms: percentile(bucket.map((x) => x.latencyMs), 0.95),
    ttftP50Ms: percentile(bucket.map((x) => x.ttftMs), 0.5),
    ttftP95Ms: percentile(bucket.map((x) => x.ttftMs), 0.95),
  });
  // Diagnostic only: a request can belong to an arrival phase and still finish
  // after the offered-load window closes. `drainCompleted` therefore overlaps
  // the arrival-attributed phase counts; it is a tail indicator, not a fourth
  // mutually-exclusive phase.
  const drained = s.phaseSamples.filter((x) => completedOffset(x) >= endMs);
  // A second interactive window splits the post-batch span into the two
  // phases a contention benchmark is actually about: one in which the
  // interactive floor is idle and borrowable, and one in which its owner has
  // come back for it. `contended` still spans both, unchanged, so nothing that
  // already reads this object has to know about the split.
  const resumeMs = config.interactiveResumeRps > 0 ? config.interactiveResumeStartMs : null;
  const phased =
    resumeMs !== null && resumeMs > boundaryMs && resumeMs < endMs
      ? {
          resumeMs,
          /** Batch running against an idle interactive floor. */
          borrow: describe(
            s.phaseSamples.filter((x) => inRange(x, boundaryMs, resumeMs)),
            resumeMs - boundaryMs,
          ),
          /** Both classes offered simultaneously: the critical overlap. */
          contention: describe(
            s.phaseSamples.filter((x) => inRange(x, resumeMs, endMs)),
            endMs - resumeMs,
          ),
        }
      : {};
  return {
    boundaryMs,
    endMs,
    idle: describe(s.phaseSamples.filter((x) => inRange(x, 0, boundaryMs)), boundaryMs),
    contended: describe(
      s.phaseSamples.filter((x) => inRange(x, boundaryMs, endMs)),
      Math.max(0, endMs - boundaryMs),
    ),
    ...phased,
    /** Completed after the offered-load window closed. */
    drainCompleted: drained.length,
  };
}

/** Everything the summary reports about one class. */
export function classSummary(run: LoadRun, cls: RequestClass): ClassSummary {
  const { config } = run;
  const s = run.stats[cls];
  // Every completion, not the rolling `samples`: see `percentileScope`.
  const latencies = s.phaseSamples.map((x) => x.latencyMs);
  const ttfts = s.phaseSamples.map((x) => x.ttftMs);
  return {
    logical: s.logical,
    attempts: s.attempts,
    success: s.success,
    successRate: s.logical === 0 ? 0 : +(s.success / s.logical).toFixed(4),
    retryAmplification: s.logical === 0 ? 0 : +(s.attempts / s.logical).toFixed(3),
    localReject: s.localReject,
    localRejectReasons: s.localRejectReasons,
    localRejectPools: s.localRejectPools,
    localRejectConstraints: s.localRejectConstraints,
    localRejectDetails: Object.values(s.localRejectDetails),
    localRejectGrantUnavailable: s.localRejectGrantUnavailable,
    localRejectSnapshots: s.localRejectSnapshots,
    admissionClassResponses: s.admissionClassResponses,
    upstreamReject: s.upstreamReject,
    /** Post-admission abandonment; see the counter's definition. */
    borrowedDeadlineAbandoned: s.borrowedDeadlineAbandoned,
    borrowedDeadlineSnapshots: s.borrowedDeadlineSnapshots,
    serverError: s.serverError,
    serverErrorSnapshots: s.serverErrorSnapshots,
    requestError: s.requestError,
    requestErrorReasons: s.requestErrorReasons,
    requestErrorSnapshots: s.requestErrorSnapshots,
    transportError: s.transportError,
    exhausted: s.exhausted,
    drainTimeoutCensored: s.drainTimeoutCensored,
    drainTimeoutSnapshots: s.drainTimeoutSnapshots,
    requestSizes: sizeSummary(run.trace, cls),
    /**
     * Which limit actually refused work.
     *
     * The question this answers: did the token budget ever decide an
     * admission, or did concurrency decide every one? If `budget_limit` is
     * zero, token-aware admission made no decision a plain semaphore could not
     * have made, and any advantage claimed over one is not attributable to it.
     */
    bindingConstraint: bindingConstraint(s),
    firstAttemptAtMs: s.firstAttemptAtMs,
    lastAttemptAtMs: s.lastAttemptAtMs,
    lastLocalRejectAtMs: s.lastLocalRejectAtMs,
    firstResponseHeadersAtMs: s.firstResponseHeadersAtMs,
    firstSuccessAtMs: s.firstSuccessAtMs,
    /** Client-visible wait from first attempt until the first 2xx response headers. */
    responseHeadersGapMs:
      s.firstAttemptAtMs === null || s.firstResponseHeadersAtMs === null
        ? null
        : +(s.firstResponseHeadersAtMs - s.firstAttemptAtMs).toFixed(1),
    /** End-to-end wait to the first fully completed request. */
    firstSuccessGapMs:
      s.firstAttemptAtMs === null || s.firstSuccessAtMs === null
        ? null
        : +(s.firstSuccessAtMs - s.firstAttemptAtMs).toFixed(1),
    /** The run split at batch arrival. See phaseWindows(). */
    windows: phaseWindows(config, s),
    // Every completion, in arrival order, when the caller asked for them. The
    // windows above are pre-cut at fixed trace offsets; this is what a reader
    // needs to compute a distribution the windows do not already carry.
    ...(config.emitPhaseSamples ? { phaseSamples: s.phaseSamples } : {}),
    ...(config.backendAvailability ? { attemptSamples: s.attemptSamples } : {}),
    retryHints: {
      received: s.retryHints.received,
      applied: s.retryHints.applied,
      blindSleepMs: Math.round(s.retryHints.blindSleepMs),
      hintedSleepMs: Math.round(s.retryHints.hintedSleepMs),
      // Total time this class spent waiting between attempts. The headline
      // number: hints should cut wasted attempts, not necessarily wait time.
      totalSleepMs: Math.round(
        s.retryHints.blindSleepMs + s.retryHints.hintedSleepMs,
      ),
    },
    outputTokens: Math.round(s.outputTokens),
    /** Prompt tokens, and how many successes actually reported one. */
    inputTokens: Math.round(s.inputTokens),
    inputTokensReported: s.inputTokensReported,
    // `null`, not `0`, when the class completed nothing: see `percentile`.
    latencyMs: {
      p50: roundOrNull(percentile(latencies, 0.5)),
      p95: roundOrNull(percentile(latencies, 0.95)),
      p99: roundOrNull(percentile(latencies, 0.99)),
    },
    ttftMs: {
      p50: roundOrNull(percentile(ttfts, 0.5)),
      p95: roundOrNull(percentile(ttfts, 0.95)),
      p99: roundOrNull(percentile(ttfts, 0.99)),
    },
  };
}

/** What the summary needs beyond the run itself. */
export interface SummaryInputs {
  drain: DrainResult;
  traceHash: string;
  burstReplayEnabled: boolean;
  burstSetup: BurstSetupResult | BurstSetupError | null;
  clockSamples: ClockSample[] | null;
}

export function buildSummary(
  run: LoadRun,
  { drain, traceHash, burstReplayEnabled, burstSetup, clockSamples }: SummaryInputs,
): LoadSummary {
  const { config, stats, startedAt } = run;
  const {
    interactiveIdentityToken,
    batchIdentityToken,
    providerApiKey,
    ...publicConfig
  } = config;
  return {
    arm: config.armLabel,
    seed: config.seed,
    /**
     * What each class's `latencyMs` and `ttftMs` percentiles cover: `run` is
     * every successful request.
     *
     * A summary without this field took them from the rolling `samples`, which
     * every metrics scrape trims to the last `windowMs`. On a 45 s sweep that
     * kept only the last 66-180 of 195-270 interactive completions, dropping the
     * idle phase, and how many survived depended on when Prometheus last
     * scraped. Those percentiles are not comparable with these, and a consumer
     * that pools results must not mix the two.
     */
    percentileScope: "run",
    /**
     * How long the run took to quiesce after the last arrival, against the bounds
     * that were in force. Published so the margin is visible in the result rather
     * than only in a crash: a drain creeping toward its idle window is the arm
     * telling you its tail is growing.
     */
    drain: {
      elapsedMs: Date.now() - drain.startedAt,
      idleMs: config.drainIdleMs,
      maxMs: config.drainMaxMs,
      timeoutMode: config.drainTimeoutMode,
      outcome: drain.outcome,
      cause: drain.cause,
      censoredTotal: drain.censoredRequests.length,
      censoredByClass: {
        interactive: stats.interactive.drainTimeoutCensored,
        batch: stats.batch.drainTimeoutCensored,
      },
      censoredRequests: drain.censoredRequests,
    },
    config: {
      ...publicConfig,
      ...(burstReplayEnabled ? { burstSetupReadinessUrl: "provided" } : {}),
      interactiveIdentityToken: interactiveIdentityToken ? "provided" : "",
      batchIdentityToken: batchIdentityToken ? "provided" : "",
      providerCredentialConfigured: Boolean(providerApiKey),
      honorRetryHints: config.honorRetryHints,
      traceFile: config.traceFile ? "provided" : "",
      traceOut: config.traceOut ? "requested" : "",
      out: config.out ? "requested" : "",
    },
    generatorSaturated: run.generatorSaturated,
    startedAt: new Date(startedAt).toISOString(),
    startedAtEpochMs: startedAt,
    ...(config.backendAvailability ? { backendClockErrorMs: Date.now() - (startedAt + offsetMs(run)) } : {}),
    ...(burstReplayEnabled ? { burstSetup, clockSamples } : {}),
    wallClockMs: Date.now() - startedAt,
    trace: {
      version: run.trace.version,
      hash: traceHash,
      planned: run.trace.planned,
      source: config.traceFile ? "provided" : "generated",
    },
    classes: {
      interactive: classSummary(run, "interactive"),
      batch: classSummary(run, "batch"),
    },
  };
}
