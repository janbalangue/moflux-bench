/**
 * What a seed sweep prints about its summary: the arms side by side, then one
 * table for each comparison, proof or accounting the summary carries.
 */
import { adaptiveProofFailureMessage } from "./adaptive-proof-lib.ts";
import type { buildSweepSummary } from "./seed-sweep-lib.ts";
import type { MetricSummary } from "../types/sweep.ts";

/** The summary a sweep builds from its seeds. */
type SweepSummary = ReturnType<typeof buildSweepSummary>;

/** A set of metrics by name: one arm's, or the paired changes between two arms. */
type Metrics = Readonly<Record<string, MetricSummary | null | undefined>> | null | undefined;

/** An entry whose value is there. */
const hasValue = <Value>(entry: [string, Value]): entry is [string, NonNullable<Value>] => Boolean(entry[1]);

const BOLD = "\u001b[1m";
const YELLOW = "\u001b[33m";
const GREEN = "\u001b[32m";
const OFF = "\u001b[0m";

function stat(aggregate: Metrics, key: string) {
  return aggregate?.[key] ?? null;
}

function range(value: MetricSummary | null | undefined, formatter = (number: number) => number.toFixed(2)) {
  if (!value) return "n/a";
  // A metric summary is built from at least one value, so it has a median. Number() says so to the type checker.
  return `${formatter(Number(value.median))} [${formatter(value.min)}–${formatter(value.max)}]`;
}

const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
const signedPct = (value: number) => `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`;
const signedPoints = (value: number) => `${value >= 0 ? "+" : ""}${value.toFixed(1)} pp`;
const seconds = (value: number) => `${(value / 1000).toFixed(2)}s`;
const count = (value: number) => Math.round(value).toString();

const ARM_TITLES: Readonly<Record<string, string | undefined>> = {
  baseline: "No control",
  staticCap: "Static cap (arm 2)",
  staticPartition: "Static protected partition",
  redis: "Redis coord (arm 4)",
  moflux: "MoFlux",
};

function armRow(title: string, arm: Metrics) {
  return {
    arm: title,
    "int success": range(stat(arm, "interactiveSuccessRate"), pct),
    "int goodput": range(stat(arm, "interactiveGoodputRps"), (value) => `${value.toFixed(2)} r/s`),
    "int p95": range(stat(arm, "interactiveP95Ms"), seconds),
    "TTFT p95": range(stat(arm, "interactiveTtftP95Ms"), seconds),
    "upstream 429": range(stat(arm, "upstream429s"), count),
    "batch success": range(stat(arm, "batchSuccessRate"), pct),
  };
}

/** Prints the sweep's aggregate. `fault` says the MoFlux arm ran with a replica fault, which its title then names. */
export function printAggregate(summary: SweepSummary, { fault }: { fault: boolean }) {
  const baseline = summary.aggregate.arms.baseline;
  const moflux = summary.aggregate.arms.moflux;
  const rows = [];
  if (baseline) {
    rows.push({
      arm: "No control",
      "int success": range(stat(baseline, "interactiveSuccessRate"), pct),
      "int goodput": range(stat(baseline, "interactiveGoodputRps"), (value) => `${value.toFixed(2)} r/s`),
      "int p95": range(stat(baseline, "interactiveP95Ms"), seconds),
      "TTFT p95": range(stat(baseline, "interactiveTtftP95Ms"), seconds),
      "upstream 429": range(stat(baseline, "upstream429s"), count),
      "batch success": range(stat(baseline, "batchSuccessRate"), pct),
    });
  }
  for (const key of summary.controlArms ?? []) {
    const arm = summary.aggregate.arms[key];
    if (arm) rows.push(armRow(ARM_TITLES[key] ?? key, arm));
  }
  if (moflux) {
    rows.push(armRow(fault ? "MoFlux + fault" : "MoFlux", moflux));
  }

  console.log(`\n${GREEN}${BOLD}── AGGREGATE: median [min–max] across ${summary.seeds.length} seed${summary.seeds.length === 1 ? "" : "s"}${OFF}`);
  console.table(rows);

  // Printed before the head-to-head, because a comparison between a
  // token-aware arm and a concurrency-only one cannot be read until you know
  // whether the token budget refused anything.
  const awareness = summary.tokenAwareness;
  if (awareness && Object.values(awareness).some(Boolean)) {
    console.log(`${BOLD}   Did the token budget decide any admission?${OFF}`);
    console.table(
      Object.entries(awareness)
        .filter(hasValue)
        .map(([arm, value]) => ({
          arm: ARM_TITLES[arm] ?? arm,
          "budget-limited rejects": value.totalBudgetLimitedRejects,
          "seeds exercised": `${value.seedsExercised}/${value.seeds}`,
          "token-aware": value.exercisedTokenAwareness ? "yes" : "NO",
        })),
    );
    const silent = Object.entries(awareness)
      .filter(([, value]) => value && !value.exercisedTokenAwareness)
      .map(([arm]) => ARM_TITLES[arm] ?? arm);
    if (silent.length > 0) {
      console.log(
        `${YELLOW}   ${silent.join(", ")} never had an admission refused by the token budget. ` +
          `Nothing in their comparison is attributable to token-aware admission.${OFF}`,
      );
    }
  }

  const mofluxVersus = summary.aggregate.mofluxVersus;
  if (mofluxVersus && Object.keys(mofluxVersus).length > 0) {
    console.log(`${BOLD}   MoFlux versus each alternative — paired per seed, then medianed${OFF}`);
    console.table(
      Object.entries(mofluxVersus).map(([key, delta]) => ({
        versus: ARM_TITLES[key] ?? key,
        "int success": range(stat(delta, "interactiveSuccessPercentagePointChange"), signedPoints),
        "int goodput": range(stat(delta, "interactiveGoodputChangePercent"), signedPct),
        "int p95": range(stat(delta, "interactiveP95LatencyChangePercent"), signedPct),
        "TTFT p95": range(stat(delta, "interactiveTtftP95ChangePercent"), signedPct),
        "batch success": range(stat(delta, "batchSuccessPercentagePointChange"), signedPoints),
      })),
    );
  }

  const paired = summary.aggregate.paired;
  if (paired) {
    console.log(`${BOLD}   Paired MoFlux change versus its same-seed baseline${OFF}`);
    console.table([
      {
        "success Δ": range(stat(paired, "interactiveSuccessPercentagePointChange"), signedPoints),
        "goodput Δ": range(stat(paired, "interactiveGoodputChangePercent"), signedPct),
        "p95 Δ": range(stat(paired, "interactiveP95LatencyChangePercent"), signedPct),
        "tail-ratio Δ": range(stat(paired, "interactiveTailInflationChangePercent"), signedPct),
        "baseline 429": range(stat(paired, "upstream429Baseline"), count),
        "MoFlux 429": range(stat(paired, "upstream429Moflux"), count),
      },
    ]);
  }

  const token = summary.aggregate.tokenAccounting;
  if (token?.grossRecoveryRate) {
    console.log(`${BOLD}   Token reservation reconciliation${OFF}`);
    console.table([
      {
        reserved: range(stat(token, "totalReserved"), count),
        refunded: range(stat(token, "totalRefunded"), count),
        "gross recovery": range(stat(token, "grossRecoveryRate"), pct),
        "net recovery": range(stat(token, "netRecoveryRate"), pct),
      },
    ]);
  }

  const adaptive = summary.adaptiveProof;
  if (adaptive) {
    console.log(`${BOLD}   Adaptive 28/4 acceptance gate — ${adaptive.profile}${OFF}`);
    console.table([
      {
        "policy exact": adaptive.policyMatches ? "yes" : "NO",
        "passed seeds": `${adaptive.passedSeeds}/${adaptive.seeds}`,
        "zero upstream 429": `${adaptive.zeroUpstream429Seeds}/${adaptive.seeds}`,
        "interactive ≥90%": `${adaptive.interactiveTargetSeeds}/${adaptive.seeds}`,
        "batch ≥ floor": `${adaptive.batchTargetSeeds}/${adaptive.seeds}`,
        "occupancy proof": adaptive.idleOccupancyRequired
          ? `${adaptive.occupancyObservedSeeds}/${adaptive.seeds}`
          : `${adaptive.occupancyObservedSeeds}/${adaptive.seeds} (diagnostic)`,
        "controller proof": `${adaptive.controllerObservedSeeds}/${adaptive.seeds}`,
        "floor restored": `${adaptive.floorRestoredSeeds}/${adaptive.seeds}`,
        "controller restored": `${adaptive.controllerFloorRestoredSeeds}/${adaptive.seeds}`,
        "Tyr restored": `${adaptive.dataPlaneFloorRestoredSeeds}/${adaptive.seeds}`,
        "handoff": `${adaptive.handoffObservedSeeds}/${adaptive.seeds}`,
        "committed": `${adaptive.handoffCommittedSeeds}/${adaptive.seeds}`,
        "safe order": `${adaptive.safeHandoffSeeds}/${adaptive.seeds}`,
        "exact provenance": `${adaptive.exactAdmissionProvenanceCompleteSeeds}/${adaptive.seeds}`,
        "exact successor proof": `${adaptive.exactAdmissionProofSeeds}/${adaptive.seeds}`,
        "admission after commit": `${adaptive.commitBeforeAdmissionSeeds}/${adaptive.seeds}`,
        "admission inconclusive": `${adaptive.admissionOrderInconclusiveSeeds}/${adaptive.seeds}`,
        "admission violations": `${adaptive.admissionOrderViolationSeeds}/${adaptive.seeds}`,
        "no double allocation": `${adaptive.noAppliedOverallocationSeeds}/${adaptive.seeds}`,
        "within safety deadline": `${adaptive.handoffWithinSafetyDeadlineSeeds}/${adaptive.seeds}`,
        "before old lease expiry": `${adaptive.handoffBeatLeaseExpirySeeds}/${adaptive.seeds}`,
        "batch served": `${adaptive.batchServedSeeds}/${adaptive.seeds}`,
      },
    ]);
    if (!adaptive.passed) {
      console.log(`${YELLOW}   Adaptive proof failed: ${adaptiveProofFailureMessage(adaptive)}${OFF}`);
    }
  }

  const headroomPolicy = summary.headroomPolicy;
  if (headroomPolicy?.enabled) {
    const config: Partial<NonNullable<typeof headroomPolicy.config>> = headroomPolicy.config ?? {};
    const evidence = headroomPolicy.evidence ?? {};
    console.log(`${BOLD}   Active-demand headroom policy${OFF}`);
    console.table([{
      lender: headroomPolicy.lenderPool ?? "unknown",
      "min concurrency headroom": config.minConcurrentHeadroom,
      "min token headroom": config.minTokenHeadroom,
      "sustain window": `${config.demandingSustainMs}ms`,
      "max concurrency lend": config.maxDemandingConcurrentLend,
      "max token lend": config.maxDemandingTokenLend,
      "controller exercised": `${evidence.controllerObservedSeeds}/${evidence.seeds} seeds`,
      "data-plane exercised": `${evidence.dataPlaneObservedSeeds}/${evidence.seeds} seeds`,
      "joint proof": `${evidence.jointlyObservedSeeds}/${evidence.seeds} seeds`,
    }]);
  }

  const lending = summary.aggregate.lending;
  if (lending) {
    console.log(`${BOLD}   Demand-aware lending proof${OFF}`);
    console.table([
      {
        "occupancy proof": `${lending.occupancyObservedSeeds}/${summary.seeds.length} seeds`,
        "controller proof": `${lending.controllerObservedSeeds}/${summary.seeds.length} seeds`,
        "headroom controller": `${lending.headroomObservedSeeds}/${summary.seeds.length} seeds`,
        "headroom data plane": `${lending.dataPlaneHeadroomObservedSeeds}/${summary.seeds.length} seeds`,
        "exact successor proof": `${lending.exactAdmissionProofSeeds}/${summary.seeds.length} seeds`,
        "floor restored": `${lending.floorRestoredSeeds}/${summary.seeds.length} seeds`,
        "controller restored": `${lending.controllerFloorRestoredSeeds}/${summary.seeds.length} seeds`,
        "Tyr restored": `${lending.dataPlaneFloorRestoredSeeds}/${summary.seeds.length} seeds`,
        "duplicate drain ACKs": range(lending.duplicateDrainAckEvents, count),
        "borrowed slots": range(lending.borrowedSlots, count),
        "restore duration": range(lending.floorRestorationDurationMs, (value) => `${value.toFixed(0)}ms`),
        "batch admission lower": range(lending.batchFloorAdmissionGapMinMs, (value) => `${value.toFixed(0)}ms`),
        "batch admission upper": range(lending.batchFloorAdmissionGapMaxMs, (value) => `${value.toFixed(0)}ms`),
        "batch response headers": range(lending.batchFloorResponseHeadersGapMs, (value) => `${value.toFixed(0)}ms`),
        "batch completion gap": range(lending.batchFloorFirstSuccessGapMs, (value) => `${value.toFixed(0)}ms`),
        "demand → drain": range(lending.demandToDrainStartMs, (value) => `${value.toFixed(0)}ms`),
        "drain → ack": range(lending.drainStartToAcknowledgedMs, (value) => `${value.toFixed(0)}ms`),
        "ack → commit": range(lending.acknowledgedToCommitMs, (value) => `${value.toFixed(0)}ms`),
        "commit → admission upper": range(lending.commitToFirstBatchAdmissionMaxMs, (value) => `${value.toFixed(0)}ms`),
        "demand → admission upper": range(lending.demandToFirstBatchAdmissionMaxMs, (value) => `${value.toFixed(0)}ms`),
        "commit → response headers": range(lending.commitToFirstBatchResponseHeadersMs, (value) => `${value.toFixed(0)}ms`),
        "old-lease lead (+ before)": range(lending.predecessorLeaseLeadMs, (value) => `${value.toFixed(0)}ms`),
        "successor safety remaining": range(lending.safetyTimeRemainingMs, (value) => `${value.toFixed(0)}ms`),
      },
    ]);
  }
}
