/**
 * Part of demo/verify-local-contention.ts: the seed proof and the sweep proof in the passing
 * and the failing direction, and the separation of H4a from H4b.
 */
import assert from "node:assert/strict";

import {
  CONTENTION_ARM_IDS,
  CONTENTION_POLICY,
  CONTENTION_WORKLOAD,
  HYPOTHESIS_THRESHOLDS,
  PUBLICATION_SEED_COUNT,
  scenarioId,
} from "./local-contention-lib.ts";
import { summarizeArmClasses } from "./local-contention-metrics-lib.ts";
import { capacityInvariantViolations } from "./local-contention-invariants-lib.ts";
import { summarizeLendingEpisodes } from "./local-contention-lending-lib.ts";
import { localContentionSeedProof } from "./local-contention-proof-lib.ts";
import {
  compareLocalContention,
  localContentionProof,
} from "./local-contention-sweep-proof-lib.ts";
import { loadgenFixture } from "./verify-local-contention-metrics.ts";
import type { LoadgenFixture, MetricChecks } from "./verify-local-contention-metrics.ts";
import type { CapacityChecks } from "./verify-local-contention-capacity.ts";
import type { LendingChecks } from "./verify-local-contention-lending.ts";
import type { HandoffChecks } from "./verify-local-contention-handoff.ts";

export function checkSeedAndSweepProofs({
  sampleAt, belowUnlent, incompleteBoundary, newBorrowAfterDemandReturn,
  episodeSeries, passiveReturn, neverRestored,
  safeHandoff, unacknowledged, correlatedSafeHandoff, truncatedHandoffWindow, abortedOnly,
  censoredDirectSummary,
}: CapacityChecks & LendingChecks & HandoffChecks & MetricChecks) {
  // ---------------------------------------------------------------------------
  // Proof behavior, in both directions
  // ---------------------------------------------------------------------------

  function armSet({ mofluxTtft = 300, directTtft = 6_000, mofluxBorrow = 6, staticBorrow = 2 } = {}) {
    const build = (fixture: LoadgenFixture, overrides = {}) => ({
      trace: { hash: "trace-hash" },
      classes: summarizeArmClasses(fixture),
      ...overrides,
    });
    return {
      direct: build(
        loadgenFixture({ ttftContention: directTtft, goodputContention: 0.1, borrowCompleted: 4 }),
      ),
      static: build(
        loadgenFixture({ ttftContention: 500, goodputContention: 0.25, borrowCompleted: staticBorrow }),
      ),
      moflux: build(
        loadgenFixture({ ttftContention: mofluxTtft, goodputContention: 0.3, borrowCompleted: mofluxBorrow }),
      ),
    };
  }

  const passingArms = armSet();
  const passingComparison = compareLocalContention(passingArms);
  assert.equal(passingComparison.traceHashMatches, true);
  assert.equal(passingComparison.interactiveTtftP95RatioVsDirect, 0.05);
  assert.equal(passingComparison.interactiveSloGoodputDeltaRpsVsDirect, 0.04);
  assert.equal(passingComparison.batchBorrowWindowRatioVsStatic, 3);

  // A mismatched trace hash must be caught: two arms that replayed different
  // workloads are not a comparison.
  const mixedArms = { ...passingArms, moflux: { ...passingArms.moflux, trace: { hash: "other" } } };
  assert.equal(compareLocalContention(mixedArms).traceHashMatches, false);

  const cleanEvidence = {
    lending: summarizeLendingEpisodes(episodeSeries),
    invariants: capacityInvariantViolations(episodeSeries),
    handoff: safeHandoff,
  };
  const seedProof = localContentionSeedProof({
    comparison: passingComparison,
    arms: passingArms,
    ...cleanEvidence,
    warmupRequestsPerClass: 5,
  });
  assert.equal(seedProof.passed, true, JSON.stringify(seedProof.failed));
  assert.equal(seedProof.failed.length, 0);
  assert.equal(seedProof.validity.sameTrace.passed, true);
  assert.equal(seedProof.validity.leaseGapWithinBudget.passed, true);
  assert.equal(seedProof.safety.noUnlentFloorViolations.passed, true);

  // A control plane spending most of the run ungranted is measuring its own
  // reconcile loop, and the run must fail rather than publish that.
  const gapHeavy = capacityInvariantViolations([
    ...Array.from({ length: 8 }, (_, index) => ({
      offsetMs: index * 250,
      pool: { maxConcurrent: 0, tokenBudget: 0 },
      classes: {},
    })),
    sampleAt(2_000),
  ]);
  const gapProof = localContentionSeedProof({
    comparison: passingComparison,
    arms: passingArms,
    lending: cleanEvidence.lending,
    invariants: gapHeavy,
    handoff: safeHandoff,
    warmupRequestsPerClass: 5,
  });
  assert.equal(gapProof.passed, false);
  assert.ok(gapProof.failed.some((entry) => entry.gate === "leaseGapWithinBudget"));

  // Safety is absolute: one unsafe sample fails the seed and names the gate.
  const unsafeSeed = localContentionSeedProof({
    comparison: passingComparison,
    arms: passingArms,
    lending: cleanEvidence.lending,
    invariants: belowUnlent,
    handoff: unacknowledged,
    warmupRequestsPerClass: 5,
  });
  assert.equal(unsafeSeed.passed, false);
  const failedGates = unsafeSeed.failed.map((entry) => entry.gate);
  assert.ok(failedGates.includes("noUnlentFloorViolations"));
  assert.ok(failedGates.includes("noUnsafeHandoff"));
  for (const failure of unsafeSeed.failed) {
    assert.ok(failure.observed !== undefined, "a failed gate must carry its observed value");
    assert.ok(failure.threshold !== undefined, "a failed gate must carry its threshold");
    assert.ok(typeof failure.reason === "string" && failure.reason.length > 0);
  }

  // Missing higher-resolution evidence fails closed without being mislabeled as
  // a proven unsafe transition.
  const inconclusiveOrderingSeed = localContentionSeedProof({
    comparison: passingComparison,
    arms: passingArms,
    lending: cleanEvidence.lending,
    invariants: incompleteBoundary,
    handoff: correlatedSafeHandoff,
    warmupRequestsPerClass: 5,
  });
  assert.equal(inconclusiveOrderingSeed.passed, false);
  assert.equal(inconclusiveOrderingSeed.safety.noBorrowGrowthAfterDemandReturn.passed, true);
  assert.equal(inconclusiveOrderingSeed.safety.borrowOrderingProofComplete.passed, false);
  assert.ok(
    inconclusiveOrderingSeed.failed.some((entry) => entry.gate === "borrowOrderingProofComplete"),
  );
  const inconclusiveHandoffSeed = localContentionSeedProof({
    comparison: passingComparison,
    arms: passingArms,
    lending: cleanEvidence.lending,
    invariants: cleanEvidence.invariants,
    handoff: truncatedHandoffWindow,
    warmupRequestsPerClass: 5,
  });
  assert.equal(inconclusiveHandoffSeed.passed, false);
  assert.equal(inconclusiveHandoffSeed.safety.noUnsafeHandoff.passed, true);
  assert.equal(inconclusiveHandoffSeed.safety.handoffProofComplete.passed, false);
  assert.ok(inconclusiveHandoffSeed.failed.some((entry) => entry.gate === "handoffProofComplete"));

  // A run where the control arm never queued measured no contention at all.
  const noContention = localContentionSeedProof({
    comparison: passingComparison,
    arms: {
      ...passingArms,
      direct: {
        ...passingArms.direct,
        classes: summarizeArmClasses(
          loadgenFixture({ ttftContention: 90, goodputContention: 0.3, borrowCompleted: 4 }),
        ),
      },
    },
    ...cleanEvidence,
    warmupRequestsPerClass: 5,
  });
  assert.equal(noContention.passed, false);
  assert.ok(
    noContention.failed.some((entry) => entry.gate === "interactiveConstrainedUnderContention"),
  );

  // A contention request still incomplete at the direct arm's 300s hard drain
  // ceiling is itself evidence that the control was constrained. It must satisfy
  // the validity precondition without fabricating a successful-request TTFT.
  const censoredControlArms = {
    ...passingArms,
    direct: {
      ...passingArms.direct,
      classes: censoredDirectSummary,
    },
  };
  const censoredControlComparison = compareLocalContention(censoredControlArms);
  const censoredControlProof = localContentionSeedProof({
    comparison: censoredControlComparison,
    arms: censoredControlArms,
    ...cleanEvidence,
    warmupRequestsPerClass: 5,
  });
  assert.equal(
    censoredControlProof.validity.interactiveConstrainedUnderContention.passed,
    true,
    JSON.stringify(censoredControlProof.validity.interactiveConstrainedUnderContention),
  );
  assert.equal(censoredControlComparison.interactiveTtftP95RatioVsDirect, null);

  const seeds = [1, 2, 3, 4, 5];
  const passingProof = localContentionProof({
    seeds,
    seedProofs: seeds.map(() => seedProof),
    comparisons: seeds.map(() => passingComparison),
    requiredSeeds: PUBLICATION_SEED_COUNT,
  });
  assert.equal(passingProof.passed, true, JSON.stringify(passingProof.failed));
  // H4 is split in 0.34.0. `h4` remains as the conjunction so a 0.33.x reader is
  // not silently handed `undefined`, but a failure now names which half failed.
  assert.deepEqual(passingProof.hypotheses, {
    h1: true,
    h2: true,
    h3: true,
    h4a: true,
    h4b: true,
    h4: true,
  });
  assert.ok(passingProof.checks.h4aNoUnsafeCapacityTransfer.passed);
  assert.ok(passingProof.checks.h4bNoBorrowingAfterProtectedDemandReturn.passed);
  assert.equal(passingProof.sampleCounts.seeds, 5);
  assert.equal(passingProof.thresholds, HYPOTHESIS_THRESHOLDS);

  // H1 must be able to fail. An arm that does not beat unmanaged Ollama on either
  // route is a negative result, and the benchmark has to report it as one.
  const flatArms = armSet({ mofluxTtft: 3_000, directTtft: 3_000 });
  const flatComparison = compareLocalContention({
    ...flatArms,
    moflux: {
      ...flatArms.moflux,
      classes: summarizeArmClasses(
        loadgenFixture({ ttftContention: 3_000, goodputContention: 0.1, borrowCompleted: 6 }),
      ),
    },
  });
  const h1Failed = localContentionProof({
    seeds,
    seedProofs: seeds.map(() => seedProof),
    comparisons: seeds.map(() => flatComparison),
    requiredSeeds: PUBLICATION_SEED_COUNT,
  });
  assert.equal(h1Failed.passed, false, "a MoFlux arm that did not help must fail H1");
  assert.equal(h1Failed.hypotheses.h1, false);
  assert.equal(h1Failed.hypotheses.h2, true);
  assert.ok(h1Failed.failed.some((entry) => entry.gate === "h1InteractivePreserved"));

  // H2 must be able to fail too: lending that does not beat a rigid partition has
  // bought nothing.
  const noBorrowGain = compareLocalContention(armSet({ mofluxBorrow: 2, staticBorrow: 2 }));
  const h2Failed = localContentionProof({
    seeds,
    seedProofs: seeds.map(() => seedProof),
    comparisons: seeds.map(() => noBorrowGain),
    requiredSeeds: PUBLICATION_SEED_COUNT,
  });
  assert.equal(h2Failed.hypotheses.h2, false);
  assert.equal(h2Failed.passed, false);

  // ---------------------------------------------------------------------------
  // H4a versus H4b: an unsafe transfer and a mistimed loan are different failures
  // ---------------------------------------------------------------------------

  // Borrow growth after demand return fails H4b and leaves H4a intact. Before
  // 0.34.0 this run said "H4: no unsafe capacity handoff" had failed, which named
  // the wrong mechanism and pointed a reader at the handoff log.
  const borrowGrowthSeed = localContentionSeedProof({
    comparison: passingComparison,
    arms: passingArms,
    lending: cleanEvidence.lending,
    invariants: newBorrowAfterDemandReturn,
    handoff: safeHandoff,
    warmupRequestsPerClass: 5,
  });
  assert.equal(borrowGrowthSeed.passed, false);
  assert.equal(borrowGrowthSeed.safety.noBorrowGrowthAfterDemandReturn.passed, false);
  assert.equal(borrowGrowthSeed.safety.noUnsafeHandoff.passed, true);
  // The deprecated alias must report the same verdict for one release.
  assert.equal(borrowGrowthSeed.safety.noBorrowGrowthAfterRestoration.passed, false);
  const borrowGrowthProof = localContentionProof({
    seeds,
    seedProofs: seeds.map(() => borrowGrowthSeed),
    comparisons: seeds.map(() => passingComparison),
    requiredSeeds: PUBLICATION_SEED_COUNT,
  });
  assert.equal(
    borrowGrowthProof.hypotheses.h4a,
    true,
    "borrowing at the wrong time is not an unsafe capacity transfer",
  );
  assert.equal(borrowGrowthProof.hypotheses.h4b, false);
  assert.equal(borrowGrowthProof.hypotheses.h4, false, "the combined alias still fails");
  assert.ok(
    borrowGrowthProof.failed.some(
      (entry) => entry.gate === "h4bNoBorrowingAfterProtectedDemandReturn",
    ),
  );
  assert.ok(
    !borrowGrowthProof.failed.some((entry) => entry.gate === "h4aNoUnsafeCapacityTransfer"),
    "a failed run must name precisely what failed",
  );

  // A commit whose drain grants were never acknowledged is an absolute safety
  // failure and stays one: it fails H4a, and no amount of correct timing rescues
  // it. This is the invariant every other change in this release must preserve.
  const unackedSeed = localContentionSeedProof({
    comparison: passingComparison,
    arms: passingArms,
    ...cleanEvidence,
    handoff: unacknowledged,
    warmupRequestsPerClass: 5,
  });
  assert.equal(unackedSeed.safety.noUnsafeHandoff.passed, false);
  assert.equal(unackedSeed.safety.noBorrowGrowthAfterDemandReturn.passed, true);
  const unackedProof = localContentionProof({
    seeds,
    seedProofs: seeds.map(() => unackedSeed),
    comparisons: seeds.map(() => passingComparison),
    requiredSeeds: PUBLICATION_SEED_COUNT,
  });
  assert.equal(unackedProof.hypotheses.h4a, false);
  assert.equal(unackedProof.hypotheses.h4b, true);
  assert.equal(unackedProof.passed, false);

  // An aborted-only handoff run passes both halves of H4. Latchflo 0.15.0 with a
  // fifteen-second lease produces aborts routinely and the benchmark measured
  // three of them across four seeds; a benchmark that failed on those would be
  // unusable.
  const abortedSeed = localContentionSeedProof({
    comparison: passingComparison,
    arms: passingArms,
    ...cleanEvidence,
    handoff: abortedOnly,
    warmupRequestsPerClass: 5,
  });
  assert.equal(abortedSeed.passed, true, JSON.stringify(abortedSeed.failed));
  const abortedProof = localContentionProof({
    seeds,
    seedProofs: seeds.map(() => abortedSeed),
    comparisons: seeds.map(() => passingComparison),
    requiredSeeds: PUBLICATION_SEED_COUNT,
  });
  assert.equal(abortedProof.hypotheses.h4a, true);
  assert.equal(abortedProof.hypotheses.h4b, true);

  // A lend whose owner never returned must not fail the restoration gate, and a
  // demand return that never converged must.
  const passiveSeed = localContentionSeedProof({
    comparison: passingComparison,
    arms: passingArms,
    lending: passiveReturn,
    invariants: cleanEvidence.invariants,
    handoff: safeHandoff,
    warmupRequestsPerClass: 5,
  });
  assert.equal(passiveSeed.safety.everyLentFloorRestored.passed, true);
  const unconvergedSeed = localContentionSeedProof({
    comparison: passingComparison,
    arms: passingArms,
    lending: neverRestored,
    invariants: cleanEvidence.invariants,
    handoff: safeHandoff,
    warmupRequestsPerClass: 5,
  });
  assert.equal(unconvergedSeed.safety.everyLentFloorRestored.passed, false);
  assert.equal(
    localContentionProof({
      seeds,
      seedProofs: seeds.map(() => unconvergedSeed),
      comparisons: seeds.map(() => passingComparison),
      requiredSeeds: PUBLICATION_SEED_COUNT,
    }).hypotheses.h4b,
    false,
    "restoration convergence belongs to H4b",
  );

  // Seed count is a gate, not a label.
  assert.equal(
    localContentionProof({
      seeds: [1],
      seedProofs: [seedProof],
      comparisons: [passingComparison],
      requiredSeeds: PUBLICATION_SEED_COUNT,
    }).checks.enoughSeeds.passed,
    false,
  );
  // One unsafe seed fails the sweep even when four were clean.
  assert.equal(
    localContentionProof({
      seeds,
      seedProofs: [seedProof, seedProof, seedProof, seedProof, unsafeSeed],
      comparisons: seeds.map(() => passingComparison),
      requiredSeeds: PUBLICATION_SEED_COUNT,
    }).passed,
    false,
  );

  assert.equal(
    scenarioId({ workload: CONTENTION_WORKLOAD, policy: CONTENTION_POLICY, seeds, arms: CONTENTION_ARM_IDS, model: "qwen3:0.6b" }),
    scenarioId({ workload: CONTENTION_WORKLOAD, policy: CONTENTION_POLICY, seeds, arms: CONTENTION_ARM_IDS, model: "qwen3:0.6b" }),
  );
  assert.notEqual(
    scenarioId({ workload: CONTENTION_WORKLOAD, policy: CONTENTION_POLICY, seeds, arms: CONTENTION_ARM_IDS, model: "qwen3:0.6b" }),
    scenarioId({ workload: CONTENTION_WORKLOAD, policy: CONTENTION_POLICY, seeds, arms: CONTENTION_ARM_IDS, model: "llama3:8b" }),
  );
  return { passingProof };
}
