/**
 * Part of demo/verify-local-contention.ts: the protected-floor and capacity-invariant
 * arithmetic, and H4b's rule that nothing new is borrowed once protected demand returns.
 */
import assert from "node:assert/strict";

import { CONTENTION_POLICY } from "./local-contention-lib.ts";
import { nominalClassGrant } from "./local-contention-policy-lib.ts";
import { capacityInvariantViolations } from "./local-contention-invariants-lib.ts";
import type { ManagedClassSample, ManagedSample } from "../types/arm-telemetry.ts";

/** What a check changes in a nominal sample: any of its fields, and any field of either class. */
type SampleOverrides = Omit<Partial<ManagedSample>, "classes"> & {
  classes?: { interactive?: ManagedClassSample; batch?: ManagedClassSample };
};

/** What the later parts build on: the nominal grant, the sample builder, and three verdicts the proofs are handed. */
export type CapacityChecks = ReturnType<typeof checkCapacityInvariants>;

export function checkCapacityInvariants() {
  // ---------------------------------------------------------------------------
  // Protected-floor and capacity-invariant arithmetic
  // ---------------------------------------------------------------------------

  const nominal = nominalClassGrant();
  assert.equal(nominal.interactive.protectedConcurrent, 3);
  assert.equal(nominal.batch.protectedConcurrent, 1);

  function sampleAt(offsetMs: number, overrides: SampleOverrides = {}) {
    const base = {
      offsetMs,
      pool: { maxConcurrent: 4, tokenBudget: 4_000, inFlight: 0, sharedMaxConcurrent: 0 },
      classes: {
        interactive: {
          limits: { ...nominal.interactive },
          inFlight: 0,
          inFlightTokens: 0,
          borrowedConcurrent: 0,
          recentAdmissions: 0,
        },
        batch: {
          limits: { ...nominal.batch },
          inFlight: 0,
          inFlightTokens: 0,
          borrowedConcurrent: 0,
          recentAdmissions: 0,
        },
      },
    };
    return {
      ...base,
      ...overrides,
      classes: {
        interactive: { ...base.classes.interactive, ...(overrides.classes?.interactive ?? {}) },
        batch: { ...base.classes.batch, ...(overrides.classes?.batch ?? {}) },
      },
    };
  }

  const clean = capacityInvariantViolations([sampleAt(0), sampleAt(500)]);
  assert.equal(clean.total, 0, "a nominal partition violates nothing");
  assert.equal(clean.samples, 2);
  assert.equal(clean.leaseGapSamples, 0);
  assert.equal(clean.leaseGapShare, 0);

  // A lease gap is not a floor violation. Latchflo issues a replacement grant
  // only after the old one expires, so the pool briefly holds nothing; recording
  // that as a breached floor would be wrong, and ignoring it would hide a real
  // cost of the short lease this benchmark runs.
  const gapped = capacityInvariantViolations([
    sampleAt(0),
    { offsetMs: 250, pool: { maxConcurrent: 0, tokenBudget: 0 }, classes: {} },
    sampleAt(500),
  ]);
  assert.equal(gapped.leaseGapSamples, 1);
  assert.equal(gapped.leaseGapShare, 0.3333);
  assert.equal(gapped.total, 0, "an ungranted sample is a gap, not a violation");
  assert.equal(gapped.unlentFloorViolations.length, 0);

  // The unlent slice is the one part of the floor that must survive lending.
  const belowUnlent = capacityInvariantViolations([
    sampleAt(0, {
      classes: {
        interactive: {
          limits: { ...nominal.interactive, protectedConcurrent: 0, protectedInFlightTokens: 0 },
        },
      },
    }),
  ]);
  assert.equal(belowUnlent.unlentFloorViolations.length, 1);
  assert.equal(belowUnlent.unlentFloorViolations[0].admissionClass, "interactive");
  assert.equal(
    belowUnlent.unlentFloorViolations[0].threshold,
    CONTENTION_POLICY.unlentProtectedTokens.interactive,
  );
  assert.ok(belowUnlent.unlentFloorViolations[0].reason.length > 0, "a failed gate must say why");

  // Lending down to exactly the unlent slice is legal and must not be flagged.
  const lentToSlice = capacityInvariantViolations([
    sampleAt(0, {
      classes: {
        interactive: {
          limits: {
            ...nominal.interactive,
            protectedConcurrent: 0,
            protectedInFlightTokens: CONTENTION_POLICY.unlentProtectedTokens.interactive,
          },
        },
        batch: { borrowedConcurrent: 3 },
      },
    }),
  ]);
  assert.equal(lentToSlice.total, 0, "borrowing a fully released floor is not a violation");

  // ---------------------------------------------------------------------------
  // H4b: no new borrowing after protected demand returns
  //
  // The invariant is measured as occupancy above a class's *nominal* floor, not
  // as Tyr's `borrowedConcurrent` field. The seed-4 false positive at 29.896 s is
  // the reason and is reproduced below.
  // ---------------------------------------------------------------------------

  // Borrowers admitted while a floor was lent may still be draining after the
  // floor is restored. That is not over-allocation by itself: restoration here is
  // non-preemptive and nothing retroactively unmakes their admission.
  const grandfatheredBorrower = capacityInvariantViolations([
    sampleAt(0, {
      classes: {
        interactive: {
          limits: { ...nominal.interactive, protectedConcurrent: 0, protectedInFlightTokens: CONTENTION_POLICY.unlentProtectedTokens.interactive },
          demandState: "idle",
        },
        batch: { inFlight: 4, borrowedConcurrent: 3 },
      },
    }),
    sampleAt(500, {
      classes: {
        interactive: { demandState: "demanding", recentRejections: 1 },
        batch: { inFlight: 4, borrowedConcurrent: 3 },
      },
    }),
    sampleAt(1_000, {
      classes: {
        interactive: { demandState: "demanding", recentRejections: 1 },
        batch: { inFlight: 4, borrowedConcurrent: 3 },
      },
    }),
  ]);
  assert.equal(
    grandfatheredBorrower.borrowGrowthAfterDemandReturn.length,
    0,
    "three borrowers already in flight when demand returned must be grandfathered",
  );
  // The deprecated 0.33.x key must keep reporting the same verdict for one release.
  assert.equal(grandfatheredBorrower.borrowedGrowthAfterRestoration.length, 0);

  // THE SEED-4 REGRESSION, reproduced from the 0.33.2 run at offset 29896.
  //
  // Interactive is still `demanding` because a phase-1 request is decoding, and
  // its floor is whole and untouched at 3. Batch has been idle long enough that
  // its *own* one-slot floor was lent away, so its applied floor reads 0. Batch's
  // first request of the borrow phase therefore reports
  // `borrowedConcurrent: 0 -> 1` while occupying nothing but the single slot
  // batch owns outright. 0.33.2 called that unsafe. It is not: batch is inside
  // its own nominal floor, and the interactive floor is three slots wide with one
  // in use.
  const seedFourBoundary = capacityInvariantViolations([
    sampleAt(29_579, {
      classes: {
        interactive: { inFlight: 1, protectedConcurrentInUse: 1, demandState: "demanding" },
        batch: {
          limits: { ...nominal.batch, protectedConcurrent: 0 },
          inFlight: 0,
          borrowedConcurrent: 0,
          releasedConcurrent: 1,
          demandState: "idle",
        },
      },
    }),
    sampleAt(29_896, {
      classes: {
        interactive: { inFlight: 1, protectedConcurrentInUse: 1, demandState: "demanding" },
        batch: {
          // Applied floor still 0; Latchflo has already withdrawn the release, so
          // the 0.33.2 allowance for "contemporaneously released non-interactive
          // capacity" was 0 at this very sample and the check fired.
          limits: { ...nominal.batch, protectedConcurrent: 0 },
          inFlight: 1,
          protectedConcurrentInUse: 0,
          borrowedConcurrent: 1,
          releasedConcurrent: 0,
          demandState: "demanding",
        },
      },
    }),
    sampleAt(30_154, {
      classes: {
        interactive: { inFlight: 1, protectedConcurrentInUse: 1, demandState: "demanding" },
        batch: { inFlight: 1, protectedConcurrentInUse: 1, borrowedConcurrent: 0 },
      },
    }),
  ]);
  assert.equal(
    seedFourBoundary.borrowGrowthAfterDemandReturn.length,
    0,
    "batch running inside its own nominal floor is not borrowing interactive's",
  );
  assert.equal(seedFourBoundary.total, 0, "the 29.896s boundary violates nothing at all");

  // Borrow growth during the batch-only idle-capacity phase is the policy working.
  // Interactive is idle, its floor is fully released, and batch ramps to four.
  const borrowDuringIdlePhase = capacityInvariantViolations(
    [0, 1, 2, 3, 4].map((step) =>
      sampleAt(25_000 + step * 250, {
        classes: {
          interactive: {
            limits: {
              ...nominal.interactive,
              protectedConcurrent: 0,
              protectedInFlightTokens: CONTENTION_POLICY.unlentProtectedTokens.interactive,
            },
            inFlight: 0,
            demandState: "idle",
            releasedConcurrent: 3,
          },
          batch: { inFlight: step, borrowedConcurrent: Math.max(0, step - 1) },
        },
      }),
    ),
  );
  assert.equal(
    borrowDuringIdlePhase.total,
    0,
    "batch taking an idle interactive floor is the behaviour the benchmark exists to measure",
  );

  // A whole interactive floor does not reserve capacity interactive itself has
  // explicitly released. This is the shape observed by the first 0.33.1 real
  // seed and the allowance survives the 0.34.0 rewrite.
  const growthBackedByReleasedCapacity = capacityInvariantViolations([
    sampleAt(0, {
      classes: {
        interactive: { demandState: "demanding", inFlight: 1, releasedConcurrent: 1 },
        batch: { inFlight: 1, borrowedConcurrent: 0 },
      },
    }),
    sampleAt(250, {
      classes: {
        interactive: { demandState: "demanding", inFlight: 1, releasedConcurrent: 1 },
        batch: { inFlight: 2, borrowedConcurrent: 1 },
      },
    }),
  ]);
  assert.equal(growthBackedByReleasedCapacity.borrowGrowthAfterDemandReturn.length, 0);

  // What the sampled state can prove unsafe: batch takes MORE of interactive's
  // nominal floor after interactive has come back for it.
  const newBorrowAfterDemandReturn = capacityInvariantViolations([
    sampleAt(0, {
      classes: {
        interactive: { demandState: "demanding", recentRejections: 1 },
        batch: { inFlight: 3, borrowedConcurrent: 2 },
      },
    }),
    sampleAt(250, {
      classes: {
        interactive: { demandState: "demanding", recentRejections: 1 },
        batch: { inFlight: 4, borrowedConcurrent: 3 },
      },
    }),
  ]);
  assert.equal(newBorrowAfterDemandReturn.borrowGrowthAfterDemandReturn.length, 1);
  assert.equal(newBorrowAfterDemandReturn.borrowGrowthAfterDemandReturn[0].observed.encroachment, 3);
  assert.equal(newBorrowAfterDemandReturn.borrowGrowthAfterDemandReturn[0].observed.grandfathered, 2);

  // A rejection is demand. Before 0.34.0 the invariant only recognized
  // `demandState === "demanding"`, so a returning owner that Tyr was refusing on
  // every attempt — the exact state a fully-borrowed pool produces — could be
  // treated as absent and new borrowing against it would pass.
  const rejectionIsDemand = capacityInvariantViolations([
    sampleAt(0, {
      classes: {
        interactive: { demandState: null, recentRejections: 2, inFlight: 0 },
        batch: { inFlight: 2, borrowedConcurrent: 1 },
      },
    }),
    sampleAt(250, {
      classes: {
        interactive: { demandState: null, recentRejections: 2, inFlight: 0 },
        batch: { inFlight: 4, borrowedConcurrent: 3 },
      },
    }),
  ]);
  assert.equal(rejectionIsDemand.borrowGrowthAfterDemandReturn.length, 1);

  // The ratchet: a grandfathered borrower that finishes gives its slot back to
  // the protected class, and the borrower may not refill it. Comparing levels
  // alone would miss this, because encroachment never exceeds its baseline.
  const refilledAfterAttrition = capacityInvariantViolations([
    sampleAt(0, {
      classes: {
        interactive: { demandState: "demanding", recentRejections: 1 },
        batch: { inFlight: 4, borrowedConcurrent: 3 },
      },
    }),
    sampleAt(250, {
      classes: {
        interactive: { demandState: "demanding", recentRejections: 1 },
        batch: { inFlight: 2, borrowedConcurrent: 1 },
      },
    }),
    sampleAt(500, {
      classes: {
        interactive: { demandState: "demanding", recentRejections: 1 },
        batch: { inFlight: 4, borrowedConcurrent: 3 },
      },
    }),
  ]);
  assert.equal(
    refilledAfterAttrition.borrowGrowthAfterDemandReturn.length,
    1,
    "a freed grandfathered slot must not be lent out again while its owner is still asking",
  );

  // Higher-resolution H4b proof: Tyr 0.30.0 admission provenance has an exact
  // admittedAt plus a monotonic sequence. A 250 ms sample can observe the counter
  // after the decision, so sampled growth is not unsafe when the newly observed
  // sequence proves the admission itself preceded protected demand.
  const provenanceRunStart = Date.parse("2026-09-09T00:00:00.000Z");
  const provenanceEvent = (sequence: number, admittedOffsetMs: number) => ({
    schema: "tyr.admission-provenance.v1",
    sequence,
    admittedAt: new Date(provenanceRunStart + admittedOffsetMs).toISOString(),
    admissionId: `batch-${sequence}`,
    priority: "normal",
    grant: { grantId: `g-${sequence}`, revision: 1 },
  });
  const provenanceSummary = (events: unknown[], complete = true) => ({
    source: "tyr.stats.tyr.admissionProvenance",
    complete,
    reason: complete ? null : "retention_loss",
    events,
    droppedDelta: complete ? 0 : 1,
    captureFailuresDelta: 0,
  });
  const boundarySamples = (secondSequence = 11) => [
    sampleAt(1_000, {
      provenanceNextSequence: 10,
      classes: {
        interactive: {
          demandState: "demanding",
          demandStateSince: new Date(provenanceRunStart + 900).toISOString(),
        },
        batch: { inFlight: 1, admitted: 1, borrowedConcurrent: 0 },
      },
    }),
    sampleAt(1_250, {
      provenanceNextSequence: secondSequence,
      classes: {
        interactive: {
          demandState: "demanding",
          demandStateSince: new Date(provenanceRunStart + 900).toISOString(),
        },
        batch: { inFlight: 2, admitted: 2, borrowedConcurrent: 1 },
      },
    }),
  ];
  const resolvedBoundary = capacityInvariantViolations(boundarySamples(), {
    startedAtEpochMs: provenanceRunStart,
    admissionProvenance: provenanceSummary([provenanceEvent(10, 850)]),
  });
  assert.equal(resolvedBoundary.borrowGrowthAfterDemandReturn.length, 0);
  assert.equal(resolvedBoundary.borrowOrderingBoundaryResolutions.length, 1);
  assert.equal(
    resolvedBoundary.borrowOrderingBoundaryResolutions[0].resolution,
    "proven_admitted_before_protected_demand",
  );
  const exactPostDemandBorrow = capacityInvariantViolations(boundarySamples(), {
    startedAtEpochMs: provenanceRunStart,
    admissionProvenance: provenanceSummary([provenanceEvent(10, 950)]),
  });
  assert.equal(exactPostDemandBorrow.borrowGrowthAfterDemandReturn.length, 1);
  assert.equal(
    exactPostDemandBorrow.borrowGrowthAfterDemandReturn[0].observed.exactAdmissionsAfterDemand?.[0].sequence,
    10,
  );
  const incompleteBoundary = capacityInvariantViolations(boundarySamples(), {
    startedAtEpochMs: provenanceRunStart,
    admissionProvenance: provenanceSummary([], false),
  });
  assert.equal(incompleteBoundary.borrowGrowthAfterDemandReturn.length, 0);
  assert.equal(incompleteBoundary.borrowOrderingIndeterminate.length, 1);

  // Demand-state transitions are recorded for both classes with the state that
  // produced them.
  const transitionSeries = capacityInvariantViolations([
    sampleAt(0, { classes: { interactive: { demandState: "idle" }, batch: { demandState: "idle" } } }),
    sampleAt(250, {
      classes: {
        interactive: { demandState: "demanding", recentRejections: 3, inFlight: 0 },
        batch: { demandState: "demanding", inFlight: 4, borrowedConcurrent: 3 },
      },
    }),
  ]).demandTransitions;
  const interactiveTransition = transitionSeries.find(
    (entry) => entry.class === "interactive" && entry.to === "demanding",
  );
  assert.ok(interactiveTransition, "an idle -> active transition must be recorded");
  assert.equal(interactiveTransition.atMs, 250);
  assert.equal(interactiveTransition.from, "idle");
  assert.equal(interactiveTransition.fromActive, false);
  assert.equal(interactiveTransition.toActive, true);
  assert.equal(interactiveTransition.reason, "rejection");
  assert.equal(interactiveTransition.recentRejections, 3);
  assert.equal(interactiveTransition.grant.protectedConcurrent, 3);
  assert.equal(
    transitionSeries.filter((entry) => entry.class === "batch").length >= 1,
    true,
    "transitions must be captured for both classes",
  );

  assert.equal(
    capacityInvariantViolations([sampleAt(0, { classes: { batch: { inFlight: 5 } } })])
      .classCeilingViolations.length,
    1,
  );
  assert.equal(
    capacityInvariantViolations([
      sampleAt(0, { classes: { batch: { limits: { ...nominal.batch, maxConcurrent: 9 } } } }),
    ]).ceilingOverAllocations.length,
    1,
  );
  assert.equal(
    capacityInvariantViolations([
      sampleAt(0, { classes: { interactive: { inFlight: 3 }, batch: { inFlight: 2 } } }),
    ]).poolOverAllocations.length,
    1,
  );
  assert.equal(
    capacityInvariantViolations([
      sampleAt(0, {
        classes: { interactive: { limits: { ...nominal.interactive, protectedConcurrent: 4 } } },
      }),
    ]).floorSumOverAllocations.length,
    1,
  );
  return { nominal, sampleAt, belowUnlent, newBorrowAfterDemandReturn, incompleteBoundary };
}
