/**
 * Pure helpers for the licensed presenter seed sweep.
 *
 * Kept separate from the process orchestration so aggregation can be tested
 * without Docker or proprietary images. `arm-metrics-lib.ts` reads one arm's
 * summary, and `adaptive-proof-lib.ts` decides whether the sweep proves the
 * adaptive policy.
 */

import { adaptiveProof } from "./adaptive-proof-lib.ts";
import { armMetrics } from "./arm-metrics-lib.ts";
import { isRecord } from "../load/json-lib.ts";
import type { MetricSummary, SavedCapacity, SweepArmSummary, SweepRecord, SweepRuntime } from "../types/sweep.ts";

/** `Boolean` as a type guard: what a filter on it keeps is neither null nor undefined. */
const present = <Value>(value: Value): value is NonNullable<Value> => Boolean(value);

export function parseSeedSpec(spec: unknown): number[] {
  const text = String(spec ?? "").trim();
  if (!text) throw new Error("seed specification must not be empty");

  const seeds: number[] = [];
  for (const token of text.split(",").map((part) => part.trim()).filter(Boolean)) {
    const range = /^(\d+)-(\d+)$/.exec(token);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start > end) throw new Error(`descending seed range is not supported: ${token}`);
      if (end - start > 99) throw new Error(`seed range is too large: ${token}`);
      for (let seed = start; seed <= end; seed += 1) seeds.push(seed);
      continue;
    }

    if (!/^\d+$/.test(token)) throw new Error(`invalid seed: ${token}`);
    seeds.push(Number(token));
  }

  const unique = [...new Set(seeds)];
  if (unique.length === 0) throw new Error("at least one seed is required");
  if (unique.some((seed) => !Number.isSafeInteger(seed) || seed < 0)) {
    throw new Error("seeds must be non-negative safe integers");
  }
  if (unique.length > 20) {
    throw new Error(`refusing to run ${unique.length} seeds; the maximum is 20`);
  }
  return unique;
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function summarize(values: readonly unknown[]): MetricSummary | null {
  const finite = values
    .filter((value) => value !== null && value !== undefined && value !== "")
    .map(Number)
    .filter(Number.isFinite);
  if (finite.length === 0) return null;
  return {
    n: finite.length,
    median: median(finite),
    min: Math.min(...finite),
    max: Math.max(...finite),
  };
}

/**
 * Per-arm summary of whether the token budget ever bound.
 *
 * Reported as counts and the number of seeds on which it fired, rather than a
 * bare boolean, so a single seed exercising it is not mistaken for the
 * benchmark exercising it throughout.
 */
function tokenAwarenessByArm(records: readonly SweepRecord[], controlArmKeys: readonly string[]) {
  const armsOf = (record: SweepRecord): Record<string, SweepArmSummary | null | undefined> => ({
    baseline: record.baseline,
    ...Object.fromEntries(controlArmKeys.map((key) => [key, record.controlArms?.[key]])),
    moflux: record.moflux,
  });
  const names = [...new Set(records.flatMap((record) => Object.keys(armsOf(record))))];
  return Object.fromEntries(
    names.map((name) => {
      const perSeed = records
        .map((record) => armsOf(record)[name]?.classes?.interactive?.bindingConstraint)
        .filter(present);
      if (perSeed.length === 0) return [name, null];
      const budget = perSeed.reduce((total, b) => total + (b.budgetLimited ?? 0), 0);
      const seedsExercised = perSeed.filter((b) => (b.budgetLimited ?? 0) > 0).length;
      return [
        name,
        {
          seeds: perSeed.length,
          seedsExercised,
          totalBudgetLimitedRejects: budget,
          exercisedTokenAwareness: seedsExercised > 0,
          /** True only when every seed exercised it, not merely one. */
          exercisedOnEverySeed: seedsExercised === perSeed.length,
        },
      ];
    }),
  );
}

function aggregateMetricObjects(
  objects: readonly (Readonly<Record<string, unknown>> | null | undefined)[],
): Record<string, MetricSummary | null> {
  const keys = [...new Set(objects.flatMap((object) => Object.keys(object ?? {})))];
  return Object.fromEntries(
    keys.map((key) => [key, summarize(objects.map((object) => object?.[key]))]),
  );
}

function headroomPolicyEvidence(capacity: SavedCapacity | null, records: readonly SweepRecord[]) {
  if (!capacity) return null;
  const members = Array.isArray(capacity.capacityGroup?.members)
    ? capacity.capacityGroup.members
    : [];
  const lender = members.find((member) => member?.headroomLending);
  const policy = lender?.headroomLending ?? null;
  const perSeed = records.map((record) => ({
    controller:
      record.moflux?.lending?.controlPlane?.headroomLendingObserved === true,
    dataPlane:
      record.moflux?.lending?.controlPlane?.handoff?.appliedCapacity?.observedHeadroomTransfer === true,
  }));
  const controllerObservedSeeds = perSeed.filter((seed) => seed.controller).length;
  const dataPlaneObservedSeeds = perSeed.filter((seed) => seed.dataPlane).length;
  const jointlyObservedSeeds = perSeed.filter((seed) => seed.controller && seed.dataPlane).length;

  return {
    enabled: Boolean(policy),
    lenderPool: policy ? lender?.pool ?? null : null,
    config: policy
      ? {
          minConcurrentHeadroom: policy.minConcurrentHeadroom ?? null,
          minTokenHeadroom: policy.minTokenHeadroom ?? null,
          demandingSustainMs: policy.demandingSustainMs ?? null,
          maxDemandingConcurrentLend: policy.maxDemandingConcurrentLend ?? null,
          maxDemandingTokenLend: policy.maxDemandingTokenLend ?? null,
        }
      : null,
    evidence: {
      seeds: records.length,
      controllerObservedSeeds,
      dataPlaneObservedSeeds,
      jointlyObservedSeeds,
      exercised: jointlyObservedSeeds > 0,
      exercisedOnEverySeed: records.length > 0 && jointlyObservedSeeds === records.length,
    },
  };
}

function capacityPolicy(summary: SweepArmSummary | null | undefined) {
  const capacity = summary?.capacity;
  if (!capacity) return null;
  return {
    profile: capacity.profile ?? null,
    policy: capacity.policy ?? null,
    batchFloorPercent: capacity.batchFloorPercent ?? null,
    batchConcurrencySlots: capacity.batchConcurrencySlots,
    interactiveConcurrencySlots: capacity.interactiveConcurrencySlots,
    batchConcurrencyPercent: capacity.batchConcurrencyPercent,
    batchTokenPercent: capacity.batchTokenPercent,
    envelope: capacity.envelope,
    tokenBudget: capacity.tokenBudget,
    capacityGroup: capacity.capacityGroup ?? null,
    demandPolicy: capacity.demandPolicy ?? null,
    pools: capacity.pools,
  };
}

function omitSeed(object: unknown): unknown {
  if (!isRecord(object)) return object;
  const { seed: _seed, ...rest } = object;
  return rest;
}

export function runtimeLabel(runtime: SweepRuntime | null | undefined): string {
  return `Tyr ${runtime?.tyr?.version ?? "unknown"} / Latchflo ${runtime?.latchflo?.version ?? "unknown"}`;
}

/**
 * The Tyr/Latchflo runtime every seed's MoFlux arm ran on, or null when no
 * seed ran MoFlux.
 *
 * Each seed spawns its own presenter, which reads the pinned runtime when it
 * starts. A pin changed while a sweep is running would otherwise aggregate
 * seeds measured on different releases as though they were one cohort.
 */
export function sweepRuntime(
  records: readonly { seed?: unknown; moflux?: { runtime?: SweepRuntime | null } | null }[],
): SweepRuntime | null {
  let expected: SweepRuntime | null = null;
  for (const record of records) {
    const runtime = record?.moflux?.runtime;
    if (!runtime) continue;
    expected ??= runtime;
    if (JSON.stringify(runtime) !== JSON.stringify(expected)) {
      throw new Error(
        `seed ${record.seed} ran MoFlux on ${runtimeLabel(runtime)}, not ${runtimeLabel(expected)} ` +
          "like the seeds before it",
      );
    }
  }
  return expected;
}

/** The percentile scope this checkout's load generator writes. */
export const LOADGEN_PERCENTILE_SCOPE = "run";

/**
 * What a load-generator summary's class `latencyMs` and `ttftMs` percentiles
 * cover. A summary that does not say predates the field and took them from the
 * rolling metrics window; see `percentileScope` in load/loadgen.ts.
 */
export function percentileScope(summary: Pick<SweepArmSummary, "percentileScope"> | null | undefined): string {
  return summary?.percentileScope ?? "rolling-window";
}

/** The part of an arm's summary that says what its percentiles cover. */
type ScopedArm = Pick<SweepArmSummary, "arm" | "percentileScope">;

/**
 * The percentile scope every arm of every seed reported, or null when no arm
 * ran.
 *
 * A median across seeds, or a paired delta between arms, is meaningless when
 * one side covers the whole run and the other only its last `windowMs`.
 */
export function sweepPercentileScope(records: readonly {
  seed?: unknown;
  baseline?: ScopedArm | null;
  moflux?: ScopedArm | null;
  controlArms?: Record<string, ScopedArm | null | undefined> | null;
}[]): string | null {
  let expected: string | null = null;
  for (const record of records) {
    const arms = [record?.baseline, record?.moflux, ...Object.values(record?.controlArms ?? {})];
    for (const arm of arms.filter(present)) {
      const scope = percentileScope(arm);
      expected ??= scope;
      if (scope !== expected) {
        throw new Error(
          `seed ${record.seed} arm ${arm.arm ?? "unknown"} reported ${scope} percentiles, not ${expected} ` +
            "like the arms before it",
        );
      }
    }
  }
  return expected;
}

export function buildSweepSummary({ mode, fault, seeds, records, adaptiveProofContext = "default" }: {
  /** "compare" for a paired sweep. */
  mode: string;
  fault?: unknown;
  seeds: number[];
  /** One record per seed, in the order of `seeds`. */
  records: SweepRecord[];
  /** "default", or "headroom-compare" for a sweep whose workload keeps both classes busy. */
  adaptiveProofContext?: string;
}) {
  if (!new Set(["default", "headroom-compare"]).has(adaptiveProofContext)) {
    throw new Error(`unsupported adaptive proof context ${adaptiveProofContext}`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error("cannot aggregate an empty seed sweep");
  }
  if (records.length !== seeds.length) {
    throw new Error(`seed sweep expected ${seeds.length} records but received ${records.length}`);
  }
  for (let index = 0; index < seeds.length; index += 1) {
    if (records[index]?.seed !== seeds[index]) {
      throw new Error(`seed sweep record ${index + 1} does not match seed ${seeds[index]}`);
    }
  }

  const firstScenario = records.find((record) => record.scenario)?.scenario;
  if (firstScenario) {
    const expectedTemplate = JSON.stringify({
      workload: omitSeed(firstScenario.workload),
      provider: omitSeed(firstScenario.provider),
      routing: firstScenario.routing ?? null,
    });
    for (const record of records) {
      const actualTemplate = JSON.stringify({
        workload: omitSeed(record.scenario?.workload),
        provider: omitSeed(record.scenario?.provider),
        routing: record.scenario?.routing ?? null,
      });
      if (actualTemplate !== expectedTemplate) {
        throw new Error(`seed ${record.seed} changed a non-seed scenario setting`);
      }
    }
  }
  const capacityPolicies = records
    .map((record) => ({ seed: record.seed, policy: capacityPolicy(record.moflux) }))
    .filter((entry) => entry.policy !== null);
  const firstCapacityPolicy = capacityPolicies[0]?.policy ?? null;
  if (firstCapacityPolicy) {
    const expected = JSON.stringify(firstCapacityPolicy);
    for (const { seed, policy } of capacityPolicies) {
      if (JSON.stringify(policy) !== expected) {
        throw new Error(`seed ${seed} changed the MoFlux capacity policy`);
      }
    }
  }
  const runtime = sweepRuntime(records);
  const latencyPercentileScope = sweepPercentileScope(records);

  // Every control arm present on every seed. An arm that appears on only some
  // seeds is dropped rather than aggregated across an inconsistent set, which
  // would silently compare different sample sizes.
  const controlArmKeys = [
    ...new Set(records.flatMap((record) => Object.keys(record.controlArms ?? {}))),
  ].filter((key) => records.every((record) => record.controlArms?.[key]));

  const controlArmAggregates = Object.fromEntries(
    controlArmKeys.map((key) => [
      key,
      aggregateMetricObjects(records.flatMap((record) => {
        const arm = record.controlArms?.[key];
        return arm ? [armMetrics(arm)] : [];
      })),
    ]),
  );

  // MoFlux against each alternative, paired per seed then medianed — the
  // comparison that decides whether MoFlux is worth deploying over a policy
  // someone could write themselves.
  const headToHead = Object.fromEntries(
    controlArmKeys.map((key) => [
      key,
      aggregateMetricObjects(
        records
          .map((record) => record.armComparisons?.mofluxVersus?.[key])
          .filter(present),
      ),
    ]),
  );

  const versusBaseline = Object.fromEntries(
    [...controlArmKeys, "moflux"].map((key) => [
      key,
      aggregateMetricObjects(
        records
          .map((record) => record.armComparisons?.versusBaseline?.[key])
          .filter(present),
      ),
    ]),
  );

  const baselineMetrics = records
    .flatMap((record) => record.baseline ? [armMetrics(record.baseline)] : []);
  const mofluxMetrics = records
    .flatMap((record) => record.moflux ? [armMetrics(record.moflux)] : []);
  const pairedMetrics = records
    .map((record) => record.comparison?.metrics)
    .filter(present);
  const tokenMetrics = records
    .map((record) => record.moflux?.tokenAccounting)
    .filter(present);
  const progressiveConfigurations = tokenMetrics
    .map((metrics) => metrics.progressiveConfiguration);
  const progressiveConfiguration = progressiveConfigurations[0] ?? null;
  if (progressiveConfiguration) {
    if (progressiveConfigurations.some((configuration) => !configuration)) {
      throw new Error("seed sweep omitted the progressive reconciliation policy on one or more seeds");
    }
    const expected = JSON.stringify(progressiveConfiguration);
    for (const configuration of progressiveConfigurations) {
      if (JSON.stringify(configuration) !== expected) {
        throw new Error("seed sweep changed the progressive reconciliation policy");
      }
    }
  }
  const numericTokenMetrics = tokenMetrics.map(({ progressiveConfiguration: _configuration, ...metrics }) => metrics);

  // Each arm's metrics across seeds, by the arm's key: the baseline, every control arm, then MoFlux.
  const arms: Record<string, Record<string, MetricSummary | null> | null> = {
    baseline: baselineMetrics.length > 0 ? aggregateMetricObjects(baselineMetrics) : null,
    ...controlArmAggregates,
    moflux: mofluxMetrics.length > 0 ? aggregateMetricObjects(mofluxMetrics) : null,
  };
  // Each numeric token metric across seeds, beside the reconciliation policy every seed shared.
  // Object.assign adds the policy after the metrics, as a spread would, and keeps the metrics' type.
  const tokenAccounting = numericTokenMetrics.length > 0
    ? Object.assign(aggregateMetricObjects(numericTokenMetrics), { progressiveConfiguration })
    : null;

  return {
    schemaVersion: 10,
    generatedAt: new Date().toISOString(),
    kind: mode === "compare" ? "paired-seed-sweep" : "seed-sweep",
    mode,
    fault: Boolean(fault),
    seeds,
    scenarioTemplate: firstScenario
      ? {
          workload: omitSeed(firstScenario.workload),
          provider: omitSeed(firstScenario.provider),
          routing: firstScenario.routing ?? null,
        }
      : null,
    capacityPolicy: firstCapacityPolicy,
    runtime,
    /** What every latency and TTFT percentile below was taken over. */
    percentileScope: latencyPercentileScope,
    headroomPolicy: headroomPolicyEvidence(firstCapacityPolicy, records),
    adaptiveProof: adaptiveProof(records, firstCapacityPolicy, { context: adaptiveProofContext }),
    runs: records.map((record) => ({
      seed: record.seed,
      scenario: record.scenario,
      arms: record.arms,
      metrics: record.comparison?.metrics ?? null,
      tokenAccounting: record.moflux?.tokenAccounting ?? null,
      lending: record.moflux?.lending ?? null,
      // Additive per-seed policy metrics make same-trace policy comparisons
      // possible without reopening every raw arm file.
      mofluxMetrics: record.moflux ? armMetrics(record.moflux) : null,
    })),
    controlArms: controlArmKeys,
    /**
     * Did each arm's token budget refuse anything?
     *
     * `false` means the arm never made an admission decision a plain
     * concurrency counter could not have made, so nothing in its comparison is
     * attributable to token-aware admission — whatever the configuration says.
     * Read this before any MoFlux-versus-concurrency claim.
     */
    tokenAwareness: tokenAwarenessByArm(records, controlArmKeys),
    aggregate: {
      arms,
      paired: pairedMetrics.length > 0 ? aggregateMetricObjects(pairedMetrics) : null,
      // Each policy against no control. Answers "does this help at all".
      versusBaseline: controlArmKeys.length > 0 ? versusBaseline : null,
      // MoFlux against each alternative. Answers "is this worth deploying".
      mofluxVersus: controlArmKeys.length > 0 ? headToHead : null,
      tokenAccounting,
      lending: mofluxMetrics.some((metrics) => metrics.controllerLendingObserved !== null)
        ? {
            borrowedSlots: summarize(mofluxMetrics.map((metrics) => metrics.borrowedSlots)),
            occupancyObservedSeeds: mofluxMetrics.filter((metrics) => metrics.occupancyLendingObserved === true).length,
            controllerObservedSeeds: mofluxMetrics.filter((metrics) => metrics.controllerLendingObserved === true).length,
            headroomObservedSeeds: mofluxMetrics.filter((metrics) => metrics.headroomLendingObserved === true).length,
            dataPlaneHeadroomObservedSeeds: mofluxMetrics.filter((metrics) => metrics.dataPlaneHeadroomObserved === true).length,
            floorRestoredSeeds: mofluxMetrics.filter((metrics) => metrics.floorRestored === true).length,
            controllerFloorRestoredSeeds: mofluxMetrics.filter((metrics) => metrics.controllerFloorRestored === true).length,
            dataPlaneFloorRestoredSeeds: mofluxMetrics.filter((metrics) => metrics.dataPlaneFloorRestored === true).length,
            // An arm's metrics have never carried the per-seed count, so this has been null in every sweep.
            duplicateDrainAckEvents: null,
            floorRestorationDurationMs: summarize(
              mofluxMetrics.map((metrics) => metrics.floorRestorationDurationMs),
            ),
            batchFloorAdmissionGapMinMs: summarize(
              mofluxMetrics.map((metrics) => metrics.batchFloorAdmissionGapMinMs),
            ),
            batchFloorAdmissionGapMaxMs: summarize(
              mofluxMetrics.map((metrics) => metrics.batchFloorAdmissionGapMaxMs),
            ),
            batchFloorResponseHeadersGapMs: summarize(
              mofluxMetrics.map((metrics) => metrics.batchFloorResponseHeadersGapMs),
            ),
            batchFloorFirstSuccessGapMs: summarize(
              mofluxMetrics.map((metrics) => metrics.batchFloorFirstSuccessGapMs),
            ),
            handoffObservedSeeds: mofluxMetrics.filter((metrics) => metrics.handoffObserved === true).length,
            safeHandoffSeeds: mofluxMetrics.filter((metrics) => metrics.handoffSafeEventOrder === true).length,
            commitBeforeAdmissionSeeds: mofluxMetrics.filter(
              (metrics) => metrics.handoffCommitBeforeBatchAdmission === true,
            ).length,
            exactAdmissionProofSeeds: mofluxMetrics.filter(
              (metrics) =>
                metrics.handoffAdmissionOrderingStatus === "proven_after_commit_by_successor_grant" &&
                metrics.handoffExactAdmissionProvenanceComplete === true,
            ).length,
            exactAdmissionProvenanceCompleteSeeds: mofluxMetrics.filter(
              (metrics) => metrics.handoffExactAdmissionProvenanceComplete === true,
            ).length,
            handoffWithinSafetyDeadlineSeeds: mofluxMetrics.filter(
              (metrics) => metrics.handoffCommittedBeforeSafetyDeadline === true,
            ).length,
            handoffBeatLeaseExpirySeeds: mofluxMetrics.filter(
              (metrics) => metrics.handoffCommittedBeforeLeaseExpiry === true,
            ).length,
            noAppliedOverallocationSeeds: mofluxMetrics.filter(
              (metrics) => metrics.noAppliedOverallocation === true,
            ).length,
            handoffDurationMs: summarize(mofluxMetrics.map((metrics) => metrics.handoffDurationMs)),
            demandToDrainStartMs: summarize(mofluxMetrics.map((metrics) => metrics.demandToDrainStartMs)),
            drainStartToAcknowledgedMs: summarize(
              mofluxMetrics.map((metrics) => metrics.drainStartToAcknowledgedMs),
            ),
            acknowledgedToCommitMs: summarize(
              mofluxMetrics.map((metrics) => metrics.acknowledgedToCommitMs),
            ),
            commitToFirstBatchAdmissionMinMs: summarize(
              mofluxMetrics.map((metrics) => metrics.commitToFirstBatchAdmissionMinMs),
            ),
            commitToFirstBatchAdmissionMaxMs: summarize(
              mofluxMetrics.map((metrics) => metrics.commitToFirstBatchAdmissionMaxMs),
            ),
            demandToFirstBatchAdmissionMinMs: summarize(
              mofluxMetrics.map((metrics) => metrics.demandToFirstBatchAdmissionMinMs),
            ),
            demandToFirstBatchAdmissionMaxMs: summarize(
              mofluxMetrics.map((metrics) => metrics.demandToFirstBatchAdmissionMaxMs),
            ),
            commitToFirstBatchResponseHeadersMs: summarize(
              mofluxMetrics.map((metrics) => metrics.commitToFirstBatchResponseHeadersMs),
            ),
            demandToFirstBatchResponseHeadersMs: summarize(
              mofluxMetrics.map((metrics) => metrics.demandToFirstBatchResponseHeadersMs),
            ),
            leaseTimeAvoidedMs: summarize(mofluxMetrics.map((metrics) => metrics.leaseTimeAvoidedMs)),
            predecessorLeaseLeadMs: summarize(mofluxMetrics.map((metrics) => metrics.predecessorLeaseLeadMs)),
            safetyTimeRemainingMs: summarize(mofluxMetrics.map((metrics) => metrics.safetyTimeRemainingMs)),
          }
        : null,
    },
  };
}
