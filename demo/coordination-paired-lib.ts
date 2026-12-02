/**
 * coordination-paired-lib.ts — the coordinator-distance analysis that keeps
 * each seed's rungs together.
 *
 * `coordination-lib.ts` states the question and fits one line through
 * cross-seed medians. The functions here fit a line within each seed and
 * aggregate the slopes, with the statistics that takes: a t interval over the
 * per-seed slopes and an exact sign test.
 */

import { linearFit } from "./coordination-lib.ts";
import type { LadderRung } from "./coordination-lib.ts";

/** One seed's rungs. A seed without rungs, and a rung without numbers, is left out of a fit. */
export interface SeedSeries {
  seed?: number | null;
  rungs?: readonly (LadderRung | null | undefined)[] | null;
}

/** One seed's fitted line. */
export interface SeedSlope {
  seed: number | null;
  slope: number;
  r2: number | null;
  rungs: number;
  changeAcrossLadderMs: number;
}

/** The per-seed slopes of one metric, aggregated. */
export interface PairedMetric {
  metric: string;
  seeds: number;
  seedsDropped: (number | null)[];
  perSeed: SeedSlope[];
  medianSlope: number;
  meanSlope: number;
  stdDevSlope: number | null;
  ci95: [number, number] | null;
  seedsDegrading: number;
  seedsImproving: number;
  seedsTied: number;
  signTestP: number | null;
  directionalP: number | null;
  medianChangeAcrossLadderMs: number;
}

export type PairedVerdict = "degrades" | "improves" | "insensitive" | "inconclusive";

/** What a verdict reads of a metric. A metric from `pairedMetric` satisfies it. */
export type VerdictInput = Pick<PairedMetric, "seeds" | "ci95" | "signTestP" | "seedsDegrading" | "seedsImproving">;

/** One arm's paired metrics, and the verdict on its median time to first token. */
export interface PairedSensitivity {
  ttftP50: PairedMetric | null;
  ttftP95: PairedMetric | null;
  successRate: PairedMetric | null;
  admissionDecisionAdmitted: PairedMetric | null;
  admissionDecisionRejected: PairedMetric | null;
  verdict: PairedVerdict;
  verdictBasis: string;
  resolutionMsPerMs: number | null;
}

/** One seed's rungs for the head-to-head, where every rung is read. */
export interface PairedSeries {
  seed?: number | null;
  rungs: readonly LadderRung[];
}

/** One rung of the head-to-head: how the seeds that ran both arms compare at it. */
interface PairedLead {
  coordinatorLatencyMs: number;
  seeds: number;
  medianLeaseDeficitMs: number;
  seedsWhereLeaseLeads: number;
}

/** Where, if anywhere, a majority of seeds puts the lease-based arm ahead for good. */
export interface PairedCrossover {
  metric: string;
  leads: PairedLead[];
  firstMajorityLeadMs: number | null;
  crossesAtMs: number | null;
  observedCrossing: boolean;
  transientMajorityLeadRungsMs: number[];
  narrowestMedianDeficitMs: number;
}

const finite = (value: unknown): value is number => Number.isFinite(value);

/**
 * A statistic that its arguments guarantee exists. Every call below passes
 * finite arguments, so a null here would be a fault in this module.
 */
function defined(value: number | null, what: string): number {
  if (value === null) throw new TypeError(`${what} is not defined for these arguments`);
  return value;
}

/* ────────────────────────────────────────────────────────────────────────
 * Paired analysis
 *
 * Why the functions in coordination-lib.ts are not enough
 * -------------------------------------------------------
 * The ladder runs a *paired* design and then threw the pairing away. Every
 * seed replays a byte-identical request trace at every rung, so the same seed
 * at 0ms and at 50ms differ only by the coordinator distance. That is the
 * whole point: seed-to-seed variation cancels inside a seed.
 *
 * `armSensitivity` never saw that structure. It was handed one cross-seed
 * median per rung, so the only variation left in its six points was the
 * between-seed spread the pairing existed to remove. Measured on the
 * 20260813T054929Z ladder, that spread is 194-505ms per rung against a 132ms
 * effect, and the median lands on a different seed at different rungs — so a
 * single seed swap reads as an outlier, r² collapses, and
 * `isCoordinatorIndependent` returns true because r² < 0.25.
 *
 * The consequence is not symmetric. For an arm predicted to be flat, noise
 * confirms the prediction; for an arm predicted to degrade, the same noise
 * refutes it. An unpaired fit over cross-seed medians can therefore only ever
 * report "no coordination cost", whichever way the underlying data points.
 *
 * These functions fit within each seed and aggregate the slopes, which is the
 * analysis the design was built for.
 * ──────────────────────────────────────────────────────────────────────── */

/** Natural log of the gamma function (Lanczos, g=7, n=9). */
function lnGamma(x: number): number {
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  x -= 1;
  let a = c[0];
  const t = x + 7.5;
  for (let i = 1; i < 9; i += 1) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Continued fraction for the incomplete beta function (Lentz's method). */
function betaContinuedFraction(a: number, b: number, x: number): number {
  const tiny = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < tiny) d = tiny;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m += 1) {
    const m2 = 2 * m;
    let numerator = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + numerator * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + numerator / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    h *= d * c;
    numerator = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + numerator * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = 1 + numerator / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < 3e-16) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b). */
function incompleteBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(
    lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  return x < (a + 1) / (a + b + 2)
    ? (front * betaContinuedFraction(a, b, x)) / a
    : 1 - (front * betaContinuedFraction(b, a, 1 - x)) / b;
}

/**
 * P(T > t) for Student's t with `df` degrees of freedom — the one-sided tail.
 *
 * Exported so the verification fixtures can check it against published
 * critical values rather than trusting the implementation.
 */
export function studentTTail(t: number, df: number): number | null {
  if (!Number.isFinite(t) || !Number.isFinite(df) || df <= 0) return null;
  const p = 0.5 * incompleteBeta(df / 2, 0.5, df / (df + t * t));
  return t >= 0 ? p : 1 - p;
}

/** Two-sided critical t value, by bisection on the tail. */
function tCritical(df: number, twoSidedAlpha = 0.05): number {
  let lo = 0;
  let hi = 100;
  for (let i = 0; i < 200; i += 1) {
    const mid = (lo + hi) / 2;
    if (Number(studentTTail(mid, df)) > twoSidedAlpha / 2) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Exact two-sided binomial sign test at p=0.5, given `k` of `n` one way. */
export function signTestP(k: number, n: number): number | null {
  if (!Number.isInteger(k) || !Number.isInteger(n) || n < 1) return null;
  const extreme = Math.max(k, n - k);
  let tail = 0;
  let coefficient = 1;
  for (let i = 0; i <= n; i += 1) {
    if (i >= extreme) tail += coefficient;
    coefficient = (coefficient * (n - i)) / (i + 1);
  }
  return Math.min(1, (2 * tail) / 2 ** n);
}

/**
 * One linear fit per seed, across that seed's rungs.
 *
 * `series` is one entry per seed: `{ seed, rungs: [{ coordinatorLatencyMs,
 * <metric> }] }`. A seed missing a rung is fitted on the rungs it has; a seed
 * with fewer than two usable rungs is dropped and counted, never silently
 * folded into the aggregate.
 */
export function seedSlopes(
  series: readonly SeedSeries[] | null | undefined,
  metricKey: string,
): { fitted: SeedSlope[]; dropped: (number | null)[] } {
  const fitted: SeedSlope[] = [];
  const dropped: (number | null)[] = [];
  for (const entry of series ?? []) {
    const points = (entry?.rungs ?? []).map((r) => ({
      x: r?.coordinatorLatencyMs,
      y: r?.[metricKey],
    }));
    const fit = linearFit(points);
    if (!fit) {
      dropped.push(entry?.seed ?? null);
      continue;
    }
    const usable = (entry.rungs ?? [])
      .filter((r): r is LadderRung => Number.isFinite(r?.coordinatorLatencyMs) && Number.isFinite(r?.[metricKey]))
      .sort((a, b) => a.coordinatorLatencyMs - b.coordinatorLatencyMs);
    fitted.push({
      seed: entry.seed ?? null,
      slope: fit.slope,
      r2: fit.r2,
      rungs: fit.n,
      changeAcrossLadderMs: +(Number(usable[usable.length - 1][metricKey]) - Number(usable[0][metricKey])).toFixed(1),
    });
  }
  return { fitted, dropped };
}

/**
 * Aggregate the per-seed slopes into a verdict-bearing summary.
 *
 * The reported interval is a t interval over the per-seed slopes, so its width
 * is governed by seed count. That is deliberate: seeds, not rungs, are the
 * replicate here, and a ladder that adds rungs without adding seeds buys
 * precision it cannot report.
 */
export function pairedMetric(series: readonly SeedSeries[] | null | undefined, metricKey: string): PairedMetric | null {
  const { fitted, dropped } = seedSlopes(series, metricKey);
  const n = fitted.length;
  if (n === 0) return null;
  const slopes = fitted.map((f) => f.slope);
  const changes = fitted.map((f) => f.changeAcrossLadderMs);
  const mean = slopes.reduce((sum, s) => sum + s, 0) / n;
  // Counted in both directions rather than as "positive" and "the rest". A
  // slope of exactly zero is neither degrading nor improving, and folding ties
  // into one side turns an arm with no direction at all into a unanimous
  // verdict — the sign test would read eight flat seeds as eight seeds
  // agreeing on improvement.
  const degrading = slopes.filter((s) => s > 0).length;
  const improving = slopes.filter((s) => s < 0).length;
  const tied = n - degrading - improving;

  let stdDev: number | null = null;
  let stdErr: number | null = null;
  let ci95: [number, number] | null = null;
  let directionalP: number | null = null;
  if (n >= 2) {
    const variance = slopes.reduce((sum, s) => sum + (s - mean) ** 2, 0) / (n - 1);
    stdDev = Math.sqrt(variance);
    stdErr = stdDev / Math.sqrt(n);
    const half = tCritical(n - 1, 0.05) * stdErr;
    ci95 = [+(mean - half).toFixed(4), +(mean + half).toFixed(4)];
    // One-sided probability for a *positive* slope. Do not take abs(mean): a
    // negative observed slope is evidence against the pre-specified positive
    // direction and therefore must produce a large, not a small, p-value.
    directionalP = stdErr > 0 ? +defined(studentTTail(mean / stdErr, n - 1), "the t tail").toFixed(4) : null;
  }

  return {
    metric: metricKey,
    seeds: n,
    seedsDropped: dropped,
    perSeed: fitted,
    medianSlope: +medianOf(slopes).toFixed(4),
    meanSlope: +mean.toFixed(4),
    stdDevSlope: stdDev === null ? null : +stdDev.toFixed(4),
    ci95,
    seedsDegrading: degrading,
    seedsImproving: improving,
    seedsTied: tied,
    /**
     * Exact binomial on the sign of each seed's slope, over the seeds that
     * actually moved. Dropping ties is the textbook sign test: a seed with no
     * direction carries no evidence about direction, and counting it as
     * evidence for whichever side it is not on inverts its meaning. Null when
     * no seed moved, because there is then no direction to test.
     */
    signTestP:
      degrading + improving > 0
        ? +defined(signTestP(degrading, degrading + improving), "the sign test").toFixed(4)
        : null,
    directionalP,
    medianChangeAcrossLadderMs: +medianOf(changes).toFixed(1),
  };
}

function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * The verdict, with "not measured" kept distinct from "measured as flat".
 *
 * `isCoordinatorIndependent` collapsed those two, and that collapse is what
 * made a noisy ladder read as proof of the architecture's central claim. Here:
 *
 *   degrades      the interval excludes zero from above, or a two-sided sign
 *                 test establishes a positive direction at p < 0.05
 *   improves      the interval excludes zero from below, or a two-sided sign
 *                 test establishes a negative direction at p < 0.05
 *   insensitive   the interval sits wholly inside ±slopeThreshold, so an
 *                 effect worth caring about is positively ruled out. Tested
 *                 before the interval's sign, so a negligible-but-measurable
 *                 slope is reported as negligible rather than directional
 *   inconclusive  anything else — most often an interval wide enough to
 *                 contain both zero and a real effect
 *
 * "inconclusive" is a normal outcome at five seeds and must be reported as
 * itself. It is not evidence of flatness and must never be published as any.
 */
export function pairedVerdict(metric: VerdictInput | null | undefined, { slopeThreshold = 0.1 } = {}): PairedVerdict {
  return verdictWithBasis(metric, { slopeThreshold }).verdict;
}

/**
 * The verdict and the rule that produced it.
 *
 * The two rules do not carry equal weight and must not be reported as if they
 * did. An interval excluding zero is the stronger evidence. Directional
 * consistency can also establish an effect, but only when the exact two-sided
 * sign test is below 0.05. Five unanimous seeds are p = 0.0625 and therefore
 * remain inconclusive; six are p = 0.03125 and eight are p = 0.0078125.
 */
export function verdictWithBasis(
  metric: VerdictInput | null | undefined,
  { slopeThreshold = 0.1 } = {},
): { verdict: PairedVerdict; basis: string } {
  if (!metric || metric.seeds < 2 || !metric.ci95) {
    return { verdict: "inconclusive", basis: "too few seeds to fit an interval" };
  }
  const [lo, hi] = metric.ci95;
  // The negligibility band is tested first, before the sign of the interval.
  // An interval of [0.02, 0.08] excludes zero, but calling that "degrades"
  // reports a direction of no practical size — and, tested the other way
  // round, an arm measured tightly enough to prove it is flat could never
  // earn "insensitive", because a interval excluding zero by a hair would
  // always claim a direction first. That is precisely the arm this ladder
  // exists to characterize.
  if (lo >= -slopeThreshold && hi <= slopeThreshold) {
    return {
      verdict: "insensitive",
      basis: `interval lies wholly inside ±${slopeThreshold} ms/ms`,
    };
  }
  if (lo > 0) return { verdict: "degrades", basis: "95% interval excludes zero from above" };
  if (hi < 0) return { verdict: "improves", basis: "95% interval excludes zero from below" };
  // Direction is decided by which way the moving seeds moved, not by "not the
  // other side": with ties present, `seedsDegrading < seeds / 2` is true for an
  // arm where nothing moved at all.
  if (metric.signTestP !== null && metric.signTestP < 0.05) {
    if (metric.seedsDegrading > metric.seedsImproving) {
      return {
        verdict: "degrades",
        basis: `two-sided sign test establishes positive direction (p=${metric.signTestP}); interval still spans zero`,
      };
    }
    if (metric.seedsImproving > metric.seedsDegrading) {
      return {
        verdict: "improves",
        basis: `two-sided sign test establishes negative direction (p=${metric.signTestP}); interval still spans zero`,
      };
    }
  }
  return {
    verdict: "inconclusive",
    basis: "interval contains both zero and an effect worth caring about",
  };
}

/** Paired sensitivity for one arm, across the metrics the ladder reports. */
export function pairedSensitivity(
  series: readonly SeedSeries[] | null | undefined,
  options: { slopeThreshold?: number } = {},
): PairedSensitivity {
  const ttftP50 = pairedMetric(series, "ttftP50Ms");
  const ttftP95 = pairedMetric(series, "ttftP95Ms");
  const successRate = pairedMetric(series, "successRate");
  const admissionDecisionAdmitted = pairedMetric(series, "admissionDecisionAdmittedMs");
  const admissionDecisionRejected = pairedMetric(series, "admissionDecisionRejectedMs");
  const { verdict, basis } = verdictWithBasis(ttftP50, options);
  return {
    ttftP50,
    ttftP95,
    successRate,
    admissionDecisionAdmitted,
    admissionDecisionRejected,
    verdict,
    verdictBasis: basis,
    /**
     * The smallest slope this ladder could have ruled out, i.e. half the width
     * of the interval. Published so "insensitive" and "we could not tell" are
     * distinguishable by a reader, not only by this function.
     */
    resolutionMsPerMs:
      ttftP50?.ci95 ? +((ttftP50.ci95[1] - ttftP50.ci95[0]) / 2).toFixed(4) : null,
  };
}

/**
 * The head-to-head, paired by seed.
 *
 * `crossover` compares one arm's cross-seed median against the other's, so a
 * rung whose two medians come from different seeds compares different
 * workloads. Here the deficit is computed within each seed first, which is the
 * only comparison the trace pairing licenses.
 */
export function pairedCrossover(
  perRequestSeries: readonly PairedSeries[] | null | undefined,
  leaseSeries: readonly PairedSeries[] | null | undefined,
  metricKey = "ttftP50Ms",
): PairedCrossover | null {
  const bySeed = new Map<unknown, { perRequest: readonly LadderRung[]; lease?: readonly LadderRung[] }>();
  for (const entry of perRequestSeries ?? []) bySeed.set(entry.seed, { perRequest: entry.rungs });
  for (const entry of leaseSeries ?? []) {
    const found = bySeed.get(entry.seed);
    if (found) found.lease = entry.rungs;
  }

  const rungs = new Set<number>();
  for (const { perRequest, lease } of bySeed.values()) {
    if (!lease) continue;
    for (const r of perRequest) rungs.add(r.coordinatorLatencyMs);
  }

  const leads = [...rungs]
    .sort((a, b) => a - b)
    .map((latencyMs): PairedLead | null => {
      const deficits: number[] = [];
      for (const { perRequest, lease } of bySeed.values()) {
        if (!lease) continue;
        const p = perRequest.find((r) => r.coordinatorLatencyMs === latencyMs)?.[metricKey];
        const l = lease.find((r) => r.coordinatorLatencyMs === latencyMs)?.[metricKey];
        if (finite(p) && finite(l)) deficits.push(l - p);
      }
      if (deficits.length === 0) return null;
      return {
        coordinatorLatencyMs: latencyMs,
        seeds: deficits.length,
        // Positive means the lease-based arm is slower on that seed.
        medianLeaseDeficitMs: +medianOf(deficits).toFixed(1),
        seedsWhereLeaseLeads: deficits.filter((d) => d < 0).length,
      };
    })
    .filter((lead): lead is PairedLead => Boolean(lead));

  if (leads.length < 2) return null;
  const hasMajorityLead = (lead: PairedLead) => lead.seedsWhereLeaseLeads > lead.seeds / 2;
  const firstMajorityIndex = leads.findIndex(hasMajorityLead);
  const stableCrossingIndex = leads.findIndex(
    (lead, index) =>
      index < leads.length - 1 &&
      hasMajorityLead(lead) &&
      leads.slice(index).every(hasMajorityLead),
  );
  return {
    metric: metricKey,
    leads,
    /**
     * A crossing is a majority of *seeds* changing hands and keeping the lead
     * through at least one subsequent tested rung and every larger rung. A
     * majority first seen at the final rung is a lead, not proof of persistence.
     */
    firstMajorityLeadMs:
      firstMajorityIndex === -1 ? null : leads[firstMajorityIndex].coordinatorLatencyMs,
    crossesAtMs:
      stableCrossingIndex === -1 ? null : leads[stableCrossingIndex].coordinatorLatencyMs,
    observedCrossing: stableCrossingIndex !== -1,
    transientMajorityLeadRungsMs:
      stableCrossingIndex === -1
        ? leads.filter(hasMajorityLead).map((l) => l.coordinatorLatencyMs)
        : leads
            .slice(0, stableCrossingIndex)
            .filter(hasMajorityLead)
            .map((l) => l.coordinatorLatencyMs),
    narrowestMedianDeficitMs: Math.min(...leads.map((l) => l.medianLeaseDeficitMs)),
  };
}
