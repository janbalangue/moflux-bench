/**
 * coordination-lib.ts — how much does the distance to your coordinator cost?
 *
 * The question
 * ------------
 * Every admission-control design has to answer "may this request proceed"
 * against state that is shared across replicas. There are two ways to do it,
 * and the difference is not visible in a benchmark where the coordinator runs
 * on loopback.
 *
 *   Per-request coordination (arm 4, Redis): consult the shared store on every
 *   admission. The decision is always exact. The cost is one round trip per
 *   admission, paid on the request's critical path, every time.
 *
 *   Lease-based coordination (MoFlux): hold a grant of capacity and decide
 *   locally against it. The cost is one round trip per grant renewal, paid off
 *   the critical path and amortized across every admission the grant covers.
 *   The decision is exact within the grant and approximate across the fleet.
 *
 * On loopback the first design looks free, because a round trip is a few
 * hundred microseconds. That is the most favorable condition it can be given
 * and it does not exist in production: a same-availability-zone hop is roughly
 * 0.5-1ms, cross-AZ 1-3ms, and a contended instance considerably more. A
 * benchmark that never varies this has silently assumed the answer.
 *
 * The prediction
 * --------------
 * Per-request coordination should degrade roughly linearly with coordinator
 * latency, multiplied by attempts per request. Lease-based coordination should
 * be flat, because no coordinator is consulted on the admission path at all.
 *
 * That is falsifiable, and it is what these functions measure. A flat Redis
 * line, or a rising MoFlux line, refutes it.
 *
 * This file fits one line through each arm's cross-seed medians, orders the
 * ladder's rungs and says what an arm's admission-decision measurement is.
 * `coordination-paired-lib.ts` holds the analysis that keeps each seed's rungs
 * together.
 */

/** A point a line is fitted through. One without two finite numbers is left out. */
type FitInput = { x?: unknown; y?: unknown } | null | undefined;

interface FitPoint {
  x: number;
  y: number;
}

/** A least-squares line. */
export interface LinearFit {
  slope: number;
  intercept: number;
  /** Coefficient of determination. Null when every y is the same. */
  r2: number | null;
  /** How many points the line was fitted through. */
  n: number;
}

/**
 * One latency setting of the ladder: the coordinator's added latency and the
 * metrics measured at it, by name. A metric that is missing or is not a finite
 * number is left out of a fit.
 */
export interface LadderRung {
  coordinatorLatencyMs: number;
  [metric: string]: unknown;
}

/** One arm's fitted lines across the ladder, and its change from the first rung to the last. */
export interface ArmSensitivity {
  rungs: number;
  latencyRangeMs: [number, number] | null;
  ttftP50: LinearFit | null;
  ttftP95: LinearFit | null;
  successRate: LinearFit | null;
  ttftP50ChangeMs: number | null;
  successPointChange: number | null;
}

/** Where, if anywhere, the lease-based arm overtakes the per-request arm. */
export interface Crossover {
  metric: string;
  leads: { coordinatorLatencyMs: number; leaseDeficitMs: number }[];
  leaseBehindAtZero: boolean;
  firstLeadMs: number | null;
  crossesAtMs: number | null;
  observedCrossing: boolean;
  transientLeadRungsMs: number[];
  narrowestDeficitMs: number;
}

/**
 * Least-squares slope and intercept of y against x.
 *
 * Slope is the metric of interest: milliseconds of added latency per
 * millisecond of coordinator distance. A design that consults the coordinator
 * once per admission should land near the attempts-per-request figure; one
 * that never consults it should land near zero.
 */
export function linearFit(points: readonly FitInput[]): LinearFit | null {
  const usable = points.filter(
    (p): p is FitPoint => Number.isFinite(p?.x) && Number.isFinite(p?.y),
  );
  if (usable.length < 2) return null;
  const n = usable.length;
  const meanX = usable.reduce((sum, p) => sum + p.x, 0) / n;
  const meanY = usable.reduce((sum, p) => sum + p.y, 0) / n;
  const varianceX = usable.reduce((sum, p) => sum + (p.x - meanX) ** 2, 0);
  if (varianceX === 0) return null;
  const covariance = usable.reduce((sum, p) => sum + (p.x - meanX) * (p.y - meanY), 0);
  const slope = covariance / varianceX;
  const intercept = meanY - slope * meanX;

  // Coefficient of determination, so a slope fitted to noise is not reported
  // as a trend.
  const ssTot = usable.reduce((sum, p) => sum + (p.y - meanY) ** 2, 0);
  const ssRes = usable.reduce((sum, p) => sum + (p.y - (slope * p.x + intercept)) ** 2, 0);
  const r2 = ssTot === 0 ? null : +(1 - ssRes / ssTot).toFixed(4);

  return { slope: +slope.toFixed(4), intercept: +intercept.toFixed(1), r2, n };
}

/**
 * Sensitivity of one arm to coordinator distance.
 *
 * `rungs` is one entry per latency setting: `{ coordinatorLatencyMs, ttftP50Ms,
 * ttftP95Ms, successRate }`, each already medianed across seeds.
 */
export function armSensitivity(rungs: readonly LadderRung[]): ArmSensitivity {
  const at = (key: string) => linearFit(rungs.map((r) => ({ x: r.coordinatorLatencyMs, y: r[key] })));
  const sorted = [...rungs].sort((a, b) => a.coordinatorLatencyMs - b.coordinatorLatencyMs);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  return {
    rungs: sorted.length,
    latencyRangeMs: first && last ? [first.coordinatorLatencyMs, last.coordinatorLatencyMs] : null,
    ttftP50: at("ttftP50Ms"),
    ttftP95: at("ttftP95Ms"),
    successRate: at("successRate"),
    ttftP50ChangeMs: first && last ? +(Number(last.ttftP50Ms) - Number(first.ttftP50Ms)).toFixed(1) : null,
    successPointChange:
      first && last ? +((Number(last.successRate) - Number(first.successRate)) * 100).toFixed(2) : null,
  };
}

/**
 * Whether an arm's admission path is insensitive to coordinator distance.
 *
 * "Insensitive" is deliberately strict: the fitted slope must be below one
 * tenth of a millisecond per millisecond, meaning the arm absorbs less than
 * 10% of the coordinator's distance into its own latency. Anything above that
 * is consulting the coordinator on the critical path, whatever its design
 * claims.
 */
export function isCoordinatorIndependent(
  sensitivity: { ttftP50?: Pick<LinearFit, "slope" | "r2"> | null } | null | undefined,
  { slopeThreshold = 0.1, fitThreshold = 0.25 } = {},
): boolean | null {
  const fit = sensitivity?.ttftP50;
  if (!fit) return null;
  // Run-to-run noise produces a non-zero slope through pure chance, and with
  // few rungs that slope can be large. Requiring the line to actually fit
  // before believing it stops scatter being read as a trend — in either
  // direction. A negative slope, meaning latency falls as the coordinator gets
  // further away, is the clearest sign the fit is noise.
  //
  // The bar sits low on purpose. Measured noise fits at around r2 0.08, while
  // a real trend carrying visible scatter still fits near 0.48, so a threshold
  // between them separates the two without letting a genuine trend hide behind
  // its own variance.
  if (fit.r2 !== null && fit.r2 < fitThreshold) return true;
  return Math.abs(fit.slope) < slopeThreshold;
}

/**
 * The head-to-head verdict across the latency ladder.
 *
 * Reported as a crossover: the coordinator distance at which the lease-based
 * arm's time to first token overtakes the per-request arm's. Below it, paying
 * a round trip per admission is cheaper than holding a grant. Above it, it is
 * not. If the two never cross, that is the finding and it is stated plainly
 * rather than extrapolated into one.
 */
export function crossover(
  perRequestRungs: readonly LadderRung[],
  leaseRungs: readonly LadderRung[],
  metric = "ttftP50Ms",
): Crossover | null {
  const byLatency = new Map<number, { perRequest: unknown; lease?: unknown }>();
  for (const rung of perRequestRungs) byLatency.set(rung.coordinatorLatencyMs, { perRequest: rung[metric] });
  for (const rung of leaseRungs) {
    const entry = byLatency.get(rung.coordinatorLatencyMs);
    if (entry) entry.lease = rung[metric];
  }
  const paired = [...byLatency.entries()]
    .filter((pair): pair is [number, { perRequest: number; lease: number }] =>
      Number.isFinite(pair[1].perRequest) && Number.isFinite(pair[1].lease))
    .sort((a, b) => a[0] - b[0]);
  if (paired.length < 2) return null;

  const leads = paired.map(([latency, v]) => ({
    coordinatorLatencyMs: latency,
    // Positive means the lease-based arm is slower at this distance.
    leaseDeficitMs: +(v.lease - v.perRequest).toFixed(1),
  }));
  const first = leads[0];
  const firstLeadIndex = leads.findIndex((l) => l.leaseDeficitMs <= 0);
  const stableCrossingIndex = leads.findIndex(
    (lead, index) =>
      index < leads.length - 1 &&
      lead.leaseDeficitMs <= 0 &&
      leads.slice(index).every((later) => later.leaseDeficitMs <= 0),
  );

  return {
    metric,
    leads,
    leaseBehindAtZero: first.leaseDeficitMs > 0,
    firstLeadMs: firstLeadIndex === -1 ? null : leads[firstLeadIndex].coordinatorLatencyMs,
    crossesAtMs:
      stableCrossingIndex === -1 ? null : leads[stableCrossingIndex].coordinatorLatencyMs,
    /**
     * A reported crossover has to persist through at least one subsequent
     * tested rung and every larger rung after that. A lead first observed at
     * the final rung is evidence of a lead there, not evidence of persistence.
     */
    observedCrossing: stableCrossingIndex !== -1,
    transientLeadRungsMs:
      stableCrossingIndex === -1
        ? leads.filter((l) => l.leaseDeficitMs <= 0).map((l) => l.coordinatorLatencyMs)
        : leads
            .slice(0, stableCrossingIndex)
            .filter((l) => l.leaseDeficitMs <= 0)
            .map((l) => l.coordinatorLatencyMs),
    narrowestDeficitMs: Math.min(...leads.map((l) => l.leaseDeficitMs)),
  };
}

/**
 * Reorder rungs so magnitude is not the same variable as run position.
 *
 * Smallest, largest, next smallest, next largest. Deterministic, so a ladder
 * stays reproducible from its arguments, unlike a shuffle.
 *
 * The problem it addresses: a ladder run in ascending order always measures
 * its largest rung last, so drift over the run — thermal, background load, a
 * warming cache — is collinear with the effect and cannot be separated from it
 * afterwards. This does not remove drift; it stops drift masquerading as a
 * slope.
 */
export function alternatingRungOrder(rungs: readonly number[]): number[] {
  const remaining = [...rungs].sort((a, b) => a - b);
  const ordered: number[] = [];
  while (remaining.length > 0) {
    ordered.push(...remaining.splice(0, 1));
    if (remaining.length > 0) ordered.push(...remaining.splice(-1, 1));
  }
  return ordered;
}

/**
 * Spearman rank correlation between rung magnitude and run position.
 *
 * 1 means the ladder ran strictly ascending and drift is fully confounded with
 * the effect; 0 means position carries no information about magnitude.
 * Published with the report so the confound is a number a reader can see
 * rather than an assumption they have to make.
 */
export function orderConfounding(executionOrder: readonly number[]): number | null {
  const n = executionOrder.length;
  if (n < 2) return null;
  const sorted = [...executionOrder].sort((a, b) => a - b);
  const rankOf = new Map(sorted.map((value, index) => [value, index + 1]));
  const meanRank = (n + 1) / 2;
  let covariance = 0;
  let variance = 0;
  executionOrder.forEach((value, index) => {
    const positionDeviation = index + 1 - meanRank;
    covariance += positionDeviation * (Number(rankOf.get(value)) - meanRank);
    variance += positionDeviation ** 2;
  });
  return variance === 0 ? null : +(covariance / variance).toFixed(4);
}

/**
 * What an arm's admission-decision measurement actually is.
 *
 * Three different states currently collapse to a null average, and reading
 * them as one is the same mistake as reading a poor fit as proof of flatness:
 *
 *   measured               the arm consults a coordinator while admitting and
 *                          the decision was timed
 *   no-coordinator-calls   the arm was instrumented and made no coordinator
 *                          calls at all — a measured zero, not a missing one
 *   not-instrumented       this evidence artifact predates direct timing support,
 *                          or the selected runtime does not expose the metric.
 *                          Tyr >= 0.27.0 treats missing/zero timing as an error
 *                          before this classifier is reached
 *
 * The distinction matters because "not measured" printed as a dash next to
 * MoFlux reads as "MoFlux has no admission overhead", which is a claim this
 * ladder has not made.
 */
export const ADMISSION_DECISION_STATES = Object.freeze({
  measured: "measured",
  noCoordinatorCalls: "no-coordinator-calls",
  notInstrumented: "not-instrumented",
});

/** One of the three states above. */
export type AdmissionDecisionStatus = (typeof ADMISSION_DECISION_STATES)[keyof typeof ADMISSION_DECISION_STATES];

export function admissionDecisionStatus(samples: unknown): AdmissionDecisionStatus {
  if (samples === null || samples === undefined || !Number.isFinite(Number(samples))) {
    return ADMISSION_DECISION_STATES.notInstrumented;
  }
  return Number(samples) > 0
    ? ADMISSION_DECISION_STATES.measured
    : ADMISSION_DECISION_STATES.noCoordinatorCalls;
}

/** How the status should read in a table cell, where a bare dash is ambiguous. */
export function admissionDecisionLabel(status: unknown): string {
  if (status === ADMISSION_DECISION_STATES.measured) return "measured";
  if (status === ADMISSION_DECISION_STATES.noCoordinatorCalls) return "none made";
  return "not measured";
}
