import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { VLLM_METAL_WORKLOAD, VLLM_WORKLOAD, armOrderPlan } from "../demo/vllm-contention-lib.ts";
import { VLLM_POLICY, vllmPolicyForBackend } from "../demo/vllm-policy-lib.ts";
import {
  VLLM_ADMISSION_BOUNDARY_CHECK,
  compareVllmArms,
  median,
  summarizeManagedRecovery,
  vllmAdmissionBoundaryCheck,
  vllmSweepProof,
} from "../demo/vllm-sweep-proof-lib.ts";
import type { ManagedSample } from "../types/arm-telemetry.ts";
import type { SavedManagedRecovery, VllmSeedRow } from "../types/vllm.ts";
import { seedArms, seedEvidence } from "./vllm-support.ts";

/** A sample of a managed arm: the interactive floor it had applied, and the batch requests in flight. */
const managed = (offsetMs: number, floor: number, batchInFlight: number, poolMaxConcurrent = 4): ManagedSample =>
  ({ offsetMs, pool: { maxConcurrent: poolMaxConcurrent }, classes: { interactive: { limits: { protectedConcurrent: floor } }, batch: { inFlight: batchInFlight } } });
/** Batch arrives at 25s and interactive returns at 60s. Two of the three interactive slots are lent, and come back at 64s. */
const LENT = [managed(10_000, 3, 0), managed(30_000, 1, 3), managed(55_000, 1, 3), managed(61_000, 1, 3), managed(64_000, 3, 2), managed(70_000, 3, 1)];
const untouched = { restorationRequired: false, floorRestored: true, floorRestorationLatencyMs: null, floorWithinSlo: true, occupancyRestored: true,
  occupancyRestorationLatencyMs: null, occupancyWithinSlo: true, nativeUnlentConcurrentBreaches: 0 };

describe("summarizeManagedRecovery", () => {
  test("a floor that was lent is timed from the return of demand to the grant and to the occupancy", () => {
    const recovery = summarizeManagedRecovery(LENT, VLLM_METAL_WORKLOAD);
    assert.deepEqual(recovery, {
      lendingObserved: true, demandReturnAtMs: 60_000, restorationRequired: true, floorRestored: true, floorRestorationLatencyMs: 4_000, floorWithinSlo: true,
      occupancyRestored: true, occupancyRestorationLatencyMs: 10_000, occupancyWithinSlo: true, nativeUnlentConcurrentBreaches: 0,
    });
    assert.ok(Object.isFrozen(recovery));
    assert.deepEqual(summarizeManagedRecovery([...LENT].reverse(), VLLM_METAL_WORKLOAD), recovery);
  });

  test("a floor that was never lent needs no restoration", () => {
    assert.deepEqual(summarizeManagedRecovery([managed(30_000, 3, 1), managed(61_000, 3, 1)], VLLM_METAL_WORKLOAD), { lendingObserved: false, demandReturnAtMs: 60_000, ...untouched });
    assert.deepEqual(summarizeManagedRecovery(), { lendingObserved: false, demandReturnAtMs: VLLM_WORKLOAD.interactiveResumeStartMs, ...untouched });
    // Lending that ended before demand came back was lending, and left nothing to restore.
    assert.deepEqual(summarizeManagedRecovery([managed(30_000, 1, 3), managed(61_000, 3, 1)], VLLM_METAL_WORKLOAD), { lendingObserved: true, demandReturnAtMs: 60_000, ...untouched });
  });

  test("a floor that stayed lent, or came back after the restoration objective, is not within it", () => {
    const never = summarizeManagedRecovery([managed(30_000, 1, 3), managed(61_000, 1, 3), managed(90_000, 1, 3)], VLLM_METAL_WORKLOAD);
    assert.deepEqual([never.restorationRequired, never.floorRestored, never.floorRestorationLatencyMs, never.floorWithinSlo, never.occupancyRestored, never.occupancyWithinSlo],
      [true, false, null, false, false, false]);
    const late = summarizeManagedRecovery([managed(61_000, 1, 3), managed(75_001, 3, 1)], VLLM_METAL_WORKLOAD);
    assert.deepEqual([late.floorRestored, late.floorRestorationLatencyMs, late.floorWithinSlo, late.occupancyRestorationLatencyMs, late.occupancyWithinSlo], [true, 15_001, false, 15_001, false]);
    const onTime = summarizeManagedRecovery([managed(61_000, 1, 3), managed(75_000, 3, 3)], VLLM_METAL_WORKLOAD);
    assert.deepEqual([onTime.floorRestorationLatencyMs, onTime.floorWithinSlo, onTime.occupancyRestored, onTime.occupancyWithinSlo], [15_000, true, false, false]);
  });

  test("the return of demand is the moment the benchmark marked it, when the run recorded one", () => {
    const marked = summarizeManagedRecovery(LENT, VLLM_METAL_WORKLOAD, { benchmarkMarkedActiveAtMs: 62_500 });
    // At 64s the grant is already back, and batch still holds a second slot: the restoration was still needed.
    assert.deepEqual([marked.demandReturnAtMs, marked.restorationRequired, marked.floorRestorationLatencyMs, marked.occupancyRestorationLatencyMs], [62_500, true, 1_500, 7_500]);
    const stated = summarizeManagedRecovery([managed(30_000, 3, 1), managed(61_000, 3, 1)], VLLM_METAL_WORKLOAD, { restorationWasNeeded: true });
    assert.deepEqual([stated.restorationRequired, stated.floorRestorationLatencyMs, stated.occupancyRestorationLatencyMs], [true, 1_000, 1_000]);
    for (const demandReturn of [null, {}]) assert.equal(summarizeManagedRecovery(LENT, VLLM_METAL_WORKLOAD, demandReturn).demandReturnAtMs, 60_000);
    // A marker that is there but null reads as zero, as it always has: the run is then timed from its start, and no lending is seen before it.
    const unmarked = summarizeManagedRecovery(LENT, VLLM_METAL_WORKLOAD, { benchmarkMarkedActiveAtMs: null });
    assert.deepEqual([unmarked.demandReturnAtMs, unmarked.lendingObserved, unmarked.restorationRequired, unmarked.floorRestorationLatencyMs], [0, false, false, null]);
  });

  test("a usable grant must never show less than the reserve that is not lent", () => {
    const samples = [managed(30_000, 0, 4), managed(40_000, 1, 3), managed(50_000, 0, 0, 0), { offsetMs: 55_000 }, managed(61_000, 3, 1)];
    assert.equal(summarizeManagedRecovery(samples, VLLM_METAL_WORKLOAD).nativeUnlentConcurrentBreaches, 1);
    assert.equal(summarizeManagedRecovery(samples, VLLM_METAL_WORKLOAD, null, vllmPolicyForBackend("metal", "unlent-concurrency-2")).nativeUnlentConcurrentBreaches, 2);
    // Under the eight-request boundary the floor is six, so a floor of three is still lent.
    const boundary = summarizeManagedRecovery([managed(30_000, 3, 1), managed(61_000, 6, 2)], VLLM_METAL_WORKLOAD, null, vllmPolicyForBackend("metal", "admission-8-unlent-2"));
    assert.deepEqual([boundary.lendingObserved, boundary.restorationRequired, boundary.nativeUnlentConcurrentBreaches], [true, false, 0]);
  });
});

describe("compareVllmArms", () => {
  test("the three differences the hypotheses are about are taken between the arms of one seed", () => {
    const comparison = compareVllmArms(seedArms("nvidia", VLLM_WORKLOAD));
    assert.deepEqual(comparison, {
      traceHash: "trace",
      metricDefinitions: {
        batchBorrowGoodputRps: "Eventual successful completions of borrow-phase arrivals / borrow duration; not completion throughput within that window.",
        mofluxBatchBorrowDeltaVsStaticRps: "Paired difference in arrival-cohort goodput; historical gate name retained.",
        interactiveContentionTtftP95Ms: "Successful requests only; read alongside SLO goodput and rejections.",
      },
      batchBorrowWindowCompletionRps: { "vllm-fcfs": null, "vllm-priority": null, static: null, moflux: null },
      interactiveContentionSloGoodputRps: { "vllm-fcfs": 1, "vllm-priority": 1.2, static: 1.2, moflux: 1.2 },
      interactiveContentionTtftP95Ms: { "vllm-fcfs": 500, "vllm-priority": 500, static: 500, moflux: 500 },
      batchBorrowGoodputRps: { "vllm-fcfs": 0.2, "vllm-priority": 0.2, static: 0.1, moflux: 0.3 },
      priorityGoodputDeltaVsFcfsRps: 0.2, mofluxGoodputDeltaVsPriorityRps: 0, mofluxBatchBorrowDeltaVsStaticRps: 0.2,
    });
    assert.deepEqual(Object.keys(comparison), ["traceHash", "metricDefinitions", "batchBorrowWindowCompletionRps", "interactiveContentionSloGoodputRps",
      "interactiveContentionTtftP95Ms", "batchBorrowGoodputRps", "priorityGoodputDeltaVsFcfsRps", "mofluxGoodputDeltaVsPriorityRps", "mofluxBatchBorrowDeltaVsStaticRps"]);
    assert.ok(Object.isFrozen(comparison) && Object.isFrozen(comparison.batchBorrowGoodputRps));
  });

  test("an arm that is missing, or that did not record a value, leaves its numbers unknown", () => {
    const arms = seedArms("nvidia", VLLM_WORKLOAD);
    const partial = compareVllmArms({
      static: { ...arms.static, trace: { hash: "from-static" }, batchBorrowAccounting: { completionWindow: { goodputRps: 0.05 } } },
      moflux: { ...arms.moflux, classes: { interactive: { windows: { contention: { sloGoodputRps: 0.123456 } } }, batch: null } },
    });
    assert.deepEqual([partial.traceHash, partial.priorityGoodputDeltaVsFcfsRps, partial.mofluxGoodputDeltaVsPriorityRps, partial.mofluxBatchBorrowDeltaVsStaticRps],
      ["from-static", null, null, null]);
    assert.deepEqual(partial.interactiveContentionSloGoodputRps, { "vllm-fcfs": null, "vllm-priority": null, static: 1.2, moflux: 0.123456 });
    assert.deepEqual(partial.batchBorrowWindowCompletionRps, { "vllm-fcfs": null, "vllm-priority": null, static: 0.05, moflux: null });
    assert.equal(compareVllmArms({}).traceHash, null);
  });

  test("the median of an even count is the mean of the middle two, to four places", () => {
    assert.deepEqual([median([3, 1, 2]), median([4, 1, 2, 3]), median([0.1, 0.2]), median([7])], [2, 2.5, 0.15, 7]);
    assert.deepEqual([median([null, undefined, "5", Number.NaN, Infinity, 2, 8]), median([]), median([null])], [5, null, null]);
  });
});

/** Five valid seeds on which every hypothesis holds. */
const row = (seed: number, change: VllmSeedRow = {}): VllmSeedRow => ({
  seed, proof: { valid: true },
  comparison: { priorityGoodputDeltaVsFcfsRps: 0.2, mofluxGoodputDeltaVsPriorityRps: 0, mofluxBatchBorrowDeltaVsStaticRps: 0.2 },
  evidence: seedEvidence(), ...change,
});
const SEEDS = [1, 2, 3, 4, 5];
const sweep = (rows: VllmSeedRow[], seeds = SEEDS, requiredSeeds?: number) =>
  vllmSweepProof({ rows, armOrder: armOrderPlan(seeds), ...(requiredSeeds === undefined ? {} : { requiredSeeds }) });
const withRecovery = (recovery: SavedManagedRecovery | null) => ({ evidence: { moflux: { ...seedEvidence().moflux, recovery } } });
const failedOf = (proof: ReturnType<typeof vllmSweepProof>) => [...proof.validityGates, ...proof.hypothesisGates].filter((entry) => !entry.passed).map((entry) => entry.gate);

describe("vllmSweepProof", () => {
  test("five valid seeds in a counterbalanced order, with every hypothesis met, pass", () => {
    const proof = sweep(SEEDS.map((seed) => row(seed)));
    assert.deepEqual([proof.status, proof.valid, proof.hypothesesPassed, proof.passed], ["pass", true, true, true]);
    assert.deepEqual(proof.validityGates.map((entry) => entry.gate), ["publicationSeedCount", "counterbalancedOrder", "allSeedsValid"]);
    assert.deepEqual(proof.hypothesisGates.map((entry) => entry.gate), ["h1PriorityVsFcfs", "h2MofluxVsPriority", "h3BorrowVsStatic", "h4LendingObserved", "h5GrantRestoration"]);
    assert.deepEqual(proof.medians, { priorityGoodputDeltaVsFcfsRps: 0.2, mofluxGoodputDeltaVsPriorityRps: 0, mofluxBatchBorrowDeltaVsStaticRps: 0.2 });
    assert.deepEqual(proof.validityGates[0], { gate: "publicationSeedCount", passed: true, observed: 5, threshold: ">=5", reason: "publication claims require the preregistered seed count" });
    assert.deepEqual(proof.hypothesisGates.map((entry) => entry.threshold), [">=0 req/s", ">=-0.04 req/s", ">=0.02 req/s", ">=3 seeds",
      ">=3 restoration-required seeds; all grant floors restored within 15s; zero reserve breaches"]);
    assert.deepEqual(proof.hypothesisGates[4].observed, { restorationSeeds: 5, recovery: SEEDS.map(() => seedEvidence().moflux.recovery) });
    assert.ok(Object.isFrozen(proof) && Object.isFrozen(proof.hypothesisGates[0]));
  });

  test("too few seeds, an unbalanced order or an invalid seed leaves the sweep inconclusive, whatever the hypotheses say", () => {
    const four = sweep([1, 2, 3, 4].map((seed) => row(seed)), [1, 2, 3, 4]);
    assert.deepEqual([four.status, four.valid, four.hypothesesPassed, four.passed, failedOf(four)], ["inconclusive", false, true, false, ["publicationSeedCount"]]);
    const unbalanced = vllmSweepProof({ rows: SEEDS.map((seed) => row(seed)), armOrder: armOrderPlan([1, 2, 3]) });
    assert.deepEqual([unbalanced.status, failedOf(unbalanced)], ["inconclusive", ["counterbalancedOrder"]]);
    const invalid = sweep(SEEDS.map((seed) => row(seed, seed === 3 ? { proof: { valid: false } } : {})));
    assert.deepEqual([invalid.status, failedOf(invalid), invalid.validityGates[2].observed, invalid.validityGates[2].threshold], ["inconclusive", ["allSeedsValid"], 4, 5]);
    const empty = vllmSweepProof();
    assert.deepEqual([empty.status, empty.medians, failedOf(empty)], ["inconclusive", { priorityGoodputDeltaVsFcfsRps: null, mofluxGoodputDeltaVsPriorityRps: null, mofluxBatchBorrowDeltaVsStaticRps: null },
      ["publicationSeedCount", "counterbalancedOrder", "h1PriorityVsFcfs", "h2MofluxVsPriority", "h3BorrowVsStatic", "h4LendingObserved", "h5GrantRestoration"]]);
  });

  test("each hypothesis is judged on the median across seeds", () => {
    const deltas = (priority: number[], moflux: number[], borrow: number[]) => sweep(SEEDS.map((seed, index) => row(seed, { comparison: {
      priorityGoodputDeltaVsFcfsRps: priority[index % priority.length], mofluxGoodputDeltaVsPriorityRps: moflux[index % moflux.length], mofluxBatchBorrowDeltaVsStaticRps: borrow[index % borrow.length],
    } })));
    const worse = deltas([-0.01, 0.3, -0.02, -0.01, 0.5], [0], [0.2]);
    assert.deepEqual([worse.status, worse.valid, failedOf(worse), worse.medians.priorityGoodputDeltaVsFcfsRps], ["fail", true, ["h1PriorityVsFcfs"], -0.01]);
    assert.deepEqual(failedOf(deltas([0], [-0.04], [0.02])), []);
    assert.deepEqual(failedOf(deltas([0], [-0.0401], [0.2])), ["h2MofluxVsPriority"]);
    assert.deepEqual(failedOf(deltas([0], [0], [0.0199])), ["h3BorrowVsStatic"]);
    // A seed with no comparison contributes nothing, and with none at all the first three cannot be met.
    const none = sweep(SEEDS.map((seed) => row(seed, { comparison: null })));
    assert.deepEqual([none.status, failedOf(none)], ["fail", ["h1PriorityVsFcfs", "h2MofluxVsPriority", "h3BorrowVsStatic"]]);
  });

  test("lending has to be seen on three seeds, and every restoration has to hold its grant floor", () => {
    const base = seedEvidence().moflux.recovery;
    const lentOnTwo = sweep(SEEDS.map((seed) => row(seed, withRecovery({ ...base, lendingObserved: seed <= 2 }))));
    assert.deepEqual([failedOf(lentOnTwo), lentOnTwo.hypothesisGates[3].observed], [["h4LendingObserved"], 2]);
    assert.deepEqual(failedOf(sweep(SEEDS.map((seed) => row(seed, withRecovery({ ...base, restorationRequired: seed <= 2 }))))), ["h5GrantRestoration"]);
    assert.deepEqual(failedOf(sweep(SEEDS.map((seed) => row(seed, withRecovery({ ...base, floorWithinSlo: seed !== 4 }))))), ["h5GrantRestoration"]);
    assert.deepEqual(failedOf(sweep(SEEDS.map((seed) => row(seed, withRecovery({ ...base, nativeUnlentConcurrentBreaches: seed === 5 ? 1 : 0 }))))), ["h5GrantRestoration"]);
    // Seeds without a sampled recovery are left out of the count.
    assert.deepEqual(failedOf(sweep(SEEDS.map((seed) => row(seed, seed <= 2 ? withRecovery(null) : {})))), []);
    assert.deepEqual(failedOf(sweep(SEEDS.map((seed) => row(seed, seed <= 3 ? withRecovery(null) : {})))), ["h4LendingObserved", "h5GrantRestoration"]);
  });

  test("a pilot of fewer seeds asks for no more seeds of lending and restoration than it has", () => {
    const pilot = vllmSweepProof({ rows: [row(1)], armOrder: armOrderPlan([1, 2, 3, 4]), requiredSeeds: 1 });
    assert.deepEqual([pilot.status, pilot.validityGates[0].threshold, pilot.hypothesisGates[3].threshold], ["pass", ">=1", ">=1 seeds"]);
    assert.ok(String(pilot.hypothesisGates[4].threshold).startsWith(">=1 restoration-required seeds"));
  });
});

describe("vllmAdmissionBoundaryCheck", () => {
  const boundary = vllmPolicyForBackend("metal", "admission-8-unlent-2");
  const queued = (seed: number, mofluxPeak: number | null, staticPeak: number): VllmSeedRow =>
    ({ seed, arms: { moflux: { vllm: { phases: { contention: { waiting: { max: mofluxPeak } } } } }, static: { vllm: { phases: { contention: { waiting: { max: staticPeak } } } } } } });
  const rows = [queued(1, 2, 1), queued(2, 3, 0), queued(3, 1, 4), queued(4, 2, 1), queued(5, 0, 0)];

  test("the check is preregistered: the MoFlux arm's queue has to reach two during contention on 60% of the planned seeds", () => {
    assert.deepEqual(VLLM_ADMISSION_BOUNDARY_CHECK, { arm: "moflux", phase: "contention", minWaitingPeak: 2, minSeedShare: 0.6 });
    assert.ok(Object.isFrozen(VLLM_ADMISSION_BOUNDARY_CHECK));
    const { note, ...check } = vllmAdmissionBoundaryCheck({ rows, seeds: SEEDS, policy: boundary }) ?? { note: "" };
    assert.deepEqual(check, {
      admissionConcurrent: 8, maxNumSeqs: 4, partition: "6/2", metric: "arms.moflux.vllm.phases.contention.waiting.max", threshold: ">=2",
      requiredSeeds: 3, seedsMeeting: 3, passed: true,
      bySeed: [
        { seed: 1, mofluxWaitingPeak: 2, staticWaitingPeak: 1, met: true }, { seed: 2, mofluxWaitingPeak: 3, staticWaitingPeak: 0, met: true },
        { seed: 3, mofluxWaitingPeak: 1, staticWaitingPeak: 4, met: false }, { seed: 4, mofluxWaitingPeak: 2, staticWaitingPeak: 1, met: true },
        { seed: 5, mofluxWaitingPeak: 0, staticWaitingPeak: 0, met: false },
      ],
    });
    assert.ok(note.startsWith("Preregistered in demo/ADMISSION-BOUNDARY.md."));
  });

  test("a planned seed with no row counts as not meeting it, and without a plan the rows are the plan", () => {
    const partial = vllmAdmissionBoundaryCheck({ rows: rows.slice(0, 2), seeds: SEEDS, policy: boundary });
    assert.deepEqual([partial?.requiredSeeds, partial?.seedsMeeting, partial?.passed, partial?.bySeed[4]], [3, 2, false, { seed: 5, mofluxWaitingPeak: null, staticWaitingPeak: null, met: false }]);
    const unplanned = vllmAdmissionBoundaryCheck({ rows: rows.slice(0, 2), policy: boundary });
    assert.deepEqual([unplanned?.requiredSeeds, unplanned?.seedsMeeting, unplanned?.passed, unplanned?.bySeed.length], [2, 2, true, 2]);
    const pilot = vllmAdmissionBoundaryCheck({ rows: [queued(3, 2, 0)], seeds: [3], policy: boundary });
    assert.deepEqual([pilot?.requiredSeeds, pilot?.passed], [1, true]);
    const nothing = vllmAdmissionBoundaryCheck({ policy: boundary });
    assert.deepEqual([nothing?.requiredSeeds, nothing?.seedsMeeting, nothing?.passed, nothing?.bySeed], [0, 0, false, []]);
    assert.equal(vllmAdmissionBoundaryCheck({ rows: [queued(1, null, 0)], policy: boundary })?.passed, false);
  });

  test("a policy that admits no more than the engine runs has no boundary to check", () => {
    assert.equal(vllmAdmissionBoundaryCheck({ rows, seeds: SEEDS }), null);
    assert.equal(vllmAdmissionBoundaryCheck({ rows, seeds: SEEDS, policy: VLLM_POLICY }), null);
    assert.equal(vllmAdmissionBoundaryCheck({ rows, seeds: SEEDS, policy: vllmPolicyForBackend("metal", "unlent-concurrency-2") }), null);
    assert.equal(vllmAdmissionBoundaryCheck(), null);
  });
});
