/**
 * The simulator's throughput curve: the Universal Scalability Law (Gunther).
 *
 *   speedup(n)      = n / (1 + sigma*(n-1) + kappa*n*(n-1))
 *   aggregate(n)    = r1 * speedup(n)          tokens/sec across all streams
 *   perStream(n)    = aggregate(n) / n         tokens/sec for one stream
 *
 *   sigma = contention   (0 = linear scaling, 1 = fully serialized)
 *   kappa = coherency    (>0 makes aggregate throughput retrograde past a peak)
 */
import type { SimConfig } from "../types/sim.ts";

/** The two parameters of the curve. A SimConfig carries them. */
export type Curve = Pick<SimConfig, "sigma" | "kappa">;

export function speedup(n: number, sigma: number, kappa: number): number {
  if (n <= 0) return 0;
  return n / (1 + sigma * (n - 1) + kappa * n * (n - 1));
}

/** Tokens per second across all `n` streams, for a single-stream rate `r`. */
export function aggregateRate(curve: Curve, n: number, r: number): number {
  return r * speedup(n, curve.sigma, curve.kappa);
}

/** Tokens per second for one of `n` streams. An empty pool runs at `r`. */
export function perStreamRate(curve: Curve, n: number, r: number): number {
  return n <= 0 ? r : aggregateRate(curve, n, r) / n;
}
