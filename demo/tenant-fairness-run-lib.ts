/**
 * tenant-fairness-run-lib.ts — what the tenant-fairness runner makes of its
 * own arguments and results: the seeds it was asked for, the lines it prints
 * for a seed, and the summary of the sweep.
 */
import {
  ASYNC_BULKHEAD_LLM_VERSION,
  ASYNC_BULKHEAD_TS_VERSION,
  LATCHFLO_VERSION,
  TYR_VERSION,
} from "./env-lib.ts";
import { aggregateRestorationLadder } from "./restoration-enforceability-lib.ts";
import type { AdaptiveClassHandoff, AdaptiveLendingSummary } from "./tenant-fairness-evidence-lib.ts";
import type { TenantFleetState } from "./tenant-fairness-fleet-lib.ts";
import type { TenantFairnessComparison, tenantFairnessProof } from "./tenant-fairness-lib.ts";
import type { LadderRow } from "./tenant-fairness-observation-lib.ts";

/** The class grants a fleet holds, which a sweep records as its policy. */
export type ClassGrantsPolicy = TenantFleetState["aggregate"];

/** One seed of a sweep: the four arms compared, the adaptive arm's lending and handoff, the proof, and the ladder when it ran. */
export interface TenantSeedRow {
  seed: number;
  comparison: Readonly<TenantFairnessComparison>;
  adaptiveLending: Readonly<AdaptiveLendingSummary>;
  adaptiveHandoff: Readonly<AdaptiveClassHandoff>;
  proof: ReturnType<typeof tenantFairnessProof>;
  restorationLadder?: Record<string, LadderRow>;
}

/** The seeds of `--seeds`: numbers and ranges separated by commas, each seed once, in the order given. */
export function parseSeeds(raw: string) {
  const values: number[] = [];
  for (const part of raw.split(",").map((value) => value.trim()).filter(Boolean)) {
    const range = /^(\d+)-(\d+)$/.exec(part);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (end < start) throw new Error(`invalid seed range ${part}`);
      for (let seed = start; seed <= end; seed += 1) values.push(seed);
    } else {
      values.push(Number(part));
    }
  }
  if (values.length === 0 || values.some((seed) => !Number.isSafeInteger(seed) || seed < 0)) {
    throw new Error("--seeds must contain non-negative integer seeds or ranges");
  }
  return [...new Set(values)];
}

function percentile(values: readonly number[], p: number) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

/** The line a seed prints: each arm's premium goodput, whether the noisy floor was lent and restored, the handoff and the proof. */
export function seedLine({ seed, comparison, adaptiveLending, adaptiveHandoff, proof }: TenantSeedRow) {
  return (
    `seed ${seed}: premium contended goodput ` +
      `${comparison.premium.shared.contendedGoodputRps} / ` +
      `${comparison.premium.ceilings.contendedGoodputRps} / ` +
      `${comparison.premium.protected.contendedGoodputRps} / ` +
      `${comparison.premium.adaptive.contendedGoodputRps} rps; adaptive noisy floor ` +
      `lent=${adaptiveLending.noisyFloorLent} restored=${adaptiveLending.noisyFloorRestored}; ` +
      `class handoff=${adaptiveHandoff.handoffCommitted ? "committed" : "missing"} ` +
      `lease avoided=${adaptiveHandoff.leaseAvoidedMs ?? "n/a"}ms; ` +
      `proof=${proof.passed ? "pass" : "fail"}`
  );
}

/** One line for each arm of a seed's restoration ladder: what was enforced, what was withheld and what was shed. */
export function ladderLines(ladder: Readonly<Record<string, LadderRow>>) {
  const lines: string[] = [];
  for (const [key, entry] of Object.entries(ladder)) {
    const verdict = entry.verdict;
    lines.push(
      `  ladder ${key.padEnd(8)} slots=${verdict.admissionSlots.effectiveEnforceability} ` +
        `tokens=${verdict.upstreamCapacity.effectiveEnforceability} ` +
        `withheld=${verdict.cost.tokensWithheldFromBorrowing} tokens ` +
        `shed=${verdict.cost.requestsShed} requests ` +
        `(upstream reclamation ${verdict.upstreamCapacity.reclamation})`,
    );
  }
  return lines;
}

/** The sweep's summary: the policy, the acceptance of every seed, medians and totals across the seeds, and every seed's row. */
export function tenantFairnessSummary(rows: readonly TenantSeedRow[], classGrants: ClassGrantsPolicy, generatedAt: string) {
  const comparisons = rows.map((row) => row.comparison);
  const lending = rows.map((row) => row.adaptiveLending);
  const handoffs = rows.map((row) => row.adaptiveHandoff);
  const numeric = (values: readonly (number | null)[]) => values.filter((value): value is number => Number.isFinite(value));
  const summary = {
    schemaVersion: 4,
    benchmark: "tenant-fairness",
    generatedAt,
    runtime: {
      tyr: TYR_VERSION,
      latchflo: LATCHFLO_VERSION,
      asyncBulkheadLlm: ASYNC_BULKHEAD_LLM_VERSION,
      asyncBulkheadTs: ASYNC_BULKHEAD_TS_VERSION,
    },
    policy: classGrants,
    seeds: rows.map((row) => row.seed),
    passed: rows.every((row) => row.proof.passed),
    acceptance: rows.map((row) => ({ seed: row.seed, ...row.proof })),
    premium: {
      sharedSuccessRateMedian: percentile(comparisons.map((row) => row.premium.shared.successRate), 0.5),
      ceilingsSuccessRateMedian: percentile(comparisons.map((row) => row.premium.ceilings.successRate), 0.5),
      protectedSuccessRateMedian: percentile(comparisons.map((row) => row.premium.protected.successRate), 0.5),
      adaptiveSuccessRateMedian: percentile(comparisons.map((row) => row.premium.adaptive.successRate), 0.5),
      sharedContendedGoodputRpsMedian: percentile(comparisons.map((row) => row.premium.shared.contendedGoodputRps), 0.5),
      ceilingsContendedGoodputRpsMedian: percentile(comparisons.map((row) => row.premium.ceilings.contendedGoodputRps), 0.5),
      protectedContendedGoodputRpsMedian: percentile(comparisons.map((row) => row.premium.protected.contendedGoodputRps), 0.5),
      adaptiveContendedGoodputRpsMedian: percentile(comparisons.map((row) => row.premium.adaptive.contendedGoodputRps), 0.5),
      protectedVsSharedTtftRatioMedian: percentile(
        numeric(comparisons.map((row) => row.premium.protectedVsSharedTtftRatio)),
        0.5,
      ),
      protectedVsCeilingsTtftRatioMedian: percentile(
        numeric(comparisons.map((row) => row.premium.protectedVsCeilingsTtftRatio)),
        0.5,
      ),
      adaptiveVsProtectedTtftRatioMedian: percentile(
        numeric(comparisons.map((row) => row.premium.adaptiveVsProtectedTtftRatio)),
        0.5,
      ),
      adaptiveVsProtectedGoodputRatioMedian: percentile(
        numeric(comparisons.map((row) => row.premium.adaptiveVsProtectedGoodputRatio)),
        0.5,
      ),
      adaptiveVsSharedGoodputRatioMedian: percentile(
        numeric(comparisons.map((row) => row.premium.adaptiveVsSharedGoodputRatio)),
        0.5,
      ),
    },
    noisy: {
      sharedSuccessRateMedian: percentile(comparisons.map((row) => row.noisy.shared.successRate), 0.5),
      ceilingsSuccessRateMedian: percentile(comparisons.map((row) => row.noisy.ceilings.successRate), 0.5),
      protectedSuccessRateMedian: percentile(comparisons.map((row) => row.noisy.protected.successRate), 0.5),
      adaptiveSuccessRateMedian: percentile(comparisons.map((row) => row.noisy.adaptive.successRate), 0.5),
      protectedContendedCompletionsMedian: percentile(
        comparisons.map((row) => row.noisy.protected.contendedCompleted),
        0.5,
      ),
      adaptiveContendedCompletionsMedian: percentile(
        comparisons.map((row) => row.noisy.adaptive.contendedCompleted),
        0.5,
      ),
      ceilingsLocalRejectsTotal: comparisons.reduce(
        (sum, row) => sum + row.noisy.ceilings.localRejects,
        0,
      ),
      protectedLocalRejectsTotal: comparisons.reduce(
        (sum, row) => sum + row.noisy.protected.localRejects,
        0,
      ),
      adaptiveLocalRejectsTotal: comparisons.reduce(
        (sum, row) => sum + row.noisy.adaptive.localRejects,
        0,
      ),
    },
    classLending: {
      seedsWithNoisyFloorLent: lending.filter((row) => row.noisyFloorLent).length,
      seedsWithNoisyDemandAfterLending: lending.filter((row) => row.noisyDemandObservedAfterLending).length,
      seedsWithNoisyFloorRestored: lending.filter((row) => row.noisyFloorRestored).length,
      seedsWithHardCeilingsPreservedWhileLent: lending.filter((row) => row.hardCeilingsPreservedWhileLent).length,
      restorationLatencyMsMedian: percentile(
        numeric(lending.map((row) => row.restorationLatencyMs)),
        0.5,
      ),
      seedsWithPreExpiryClassHandoff: handoffs.filter((row) => row.committedBeforeLeaseExpiry).length,
      leaseAvoidedMsMedian: percentile(
        numeric(handoffs.map((row) => row.leaseAvoidedMs)),
        0.5,
      ),
      perSeed: rows.map((row) => ({
        seed: row.seed,
        ...row.adaptiveLending,
        handoff: row.adaptiveHandoff,
      })),
    },
    upstream429s: {
      sharedTotal: comparisons.reduce((sum, row) => sum + row.upstream429s.shared, 0),
      ceilingsTotal: comparisons.reduce((sum, row) => sum + row.upstream429s.ceilings, 0),
      protectedTotal: comparisons.reduce((sum, row) => sum + row.upstream429s.protected, 0),
      adaptiveTotal: comparisons.reduce((sum, row) => sum + row.upstream429s.adaptive, 0),
    },
    ...(rows.some((row) => row.restorationLadder !== undefined)
      ? { restorationLadder: aggregateRestorationLadder(rows) }
      : {}),
    results: rows.map((row) => ({
      seed: row.seed,
      comparison: row.comparison,
      adaptiveLending: row.adaptiveLending,
      adaptiveHandoff: row.adaptiveHandoff,
      ...(row.restorationLadder === undefined
        ? {}
        : { restorationLadder: row.restorationLadder }),
    })),
  };
  return summary;
}
