import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { capacityInvariantViolations } from "../demo/local-contention-invariants-lib.ts";
import type { ManagedClassSample } from "../types/arm-telemetry.ts";
import { LENT_FLOOR, RUN_START, at, leaseGapAt, sampleAt } from "./contention-support.ts";

const NOMINAL_INTERACTIVE = { protectedConcurrent: 3, maxConcurrent: 4, protectedInFlightTokens: 2_400, maxInFlightTokens: 4_000 };
const NOMINAL_BATCH = { protectedConcurrent: 1, maxConcurrent: 4, protectedInFlightTokens: 1_600, maxInFlightTokens: 4_000 };
const DEMANDING: ManagedClassSample = { demandState: "demanding", recentRejections: 1 };
const IDLE: ManagedClassSample = { demandState: "idle" };

describe("capacityInvariantViolations on a partition that holds", () => {
  test("a nominal partition violates nothing", () => {
    const clean = capacityInvariantViolations([sampleAt(0), sampleAt(500)]);
    assert.deepEqual([clean.samples, clean.total, clean.transferSafetyViolations, clean.leaseGapSamples, clean.leaseGapShare], [2, 0, 0, 0, 0]);
    for (const list of [clean.unlentFloorViolations, clean.classCeilingViolations, clean.ceilingOverAllocations, clean.poolOverAllocations, clean.floorSumOverAllocations,
      clean.borrowGrowthAfterDemandReturn, clean.leaseGaps, clean.borrowOrderingBoundaryResolutions, clean.borrowOrderingIndeterminate]) {
      assert.deepEqual(list, []);
      assert.ok(Object.isFrozen(list));
    }
    assert.deepEqual(clean.admissionProvenance, { source: null, complete: null, reason: null, events: 0, droppedDelta: null, captureFailuresDelta: null });
    // The old name for the borrowing check is kept as an alias of the same list.
    assert.equal(clean.borrowedGrowthAfterRestoration, clean.borrowGrowthAfterDemandReturn);
    assert.ok(Object.isFrozen(clean) && Object.isFrozen(clean.admissionProvenance));
    assert.deepEqual(Object.keys(clean), ["samples", "total", "leaseGapSamples", "leaseGapShare", "leaseGaps", "unlentFloorViolations", "classCeilingViolations",
      "ceilingOverAllocations", "poolOverAllocations", "floorSumOverAllocations", "borrowGrowthAfterDemandReturn", "transferSafetyViolations", "demandTransitions",
      "borrowOrderingBoundaryResolutions", "borrowOrderingIndeterminate", "admissionProvenance", "borrowedGrowthAfterRestoration"]);
  });

  test("no samples is no evidence either way", () => {
    const none = capacityInvariantViolations([]);
    assert.deepEqual([none.samples, none.total, none.leaseGapShare, none.demandTransitions], [0, 0, null, []]);
  });

  test("a sample taken while the pool held no grant is a lease gap, not a violation", () => {
    const gapped = capacityInvariantViolations([sampleAt(0), leaseGapAt(250), sampleAt(500)]);
    assert.deepEqual([gapped.leaseGapSamples, gapped.leaseGapShare, gapped.total], [1, 0.3333, 0]);
    assert.deepEqual(gapped.leaseGaps, [{ offsetMs: 250, observed: 0, reason: "pool held no usable grant" }]);
  });

  test("lending the whole concurrency floor down to the unlent token slice is legal", () => {
    const lent = capacityInvariantViolations([sampleAt(0, { interactive: LENT_FLOOR, batch: { inFlight: 4, borrowedConcurrent: 3 } })]);
    assert.equal(lent.total, 0);
  });

  test("every change of a class's demand state is recorded, for both classes, in sample order", () => {
    const { demandTransitions } = capacityInvariantViolations([
      sampleAt(0, { interactive: IDLE, batch: IDLE }),
      sampleAt(250, { interactive: { demandState: "demanding", recentRejections: 3 }, batch: { demandState: "demanding", inFlight: 4, borrowedConcurrent: 3 } }),
      sampleAt(500, { interactive: { demandState: "demanding", recentRejections: 3 }, batch: { demandState: "demanding", inFlight: 4, borrowedConcurrent: 3 } }),
    ]);
    assert.deepEqual(demandTransitions.map(({ atMs, class: admissionClass, from, to, reason }) => [atMs, admissionClass, from, to, reason]), [
      [0, "interactive", null, "idle", "controller-state:idle"], [0, "batch", null, "idle", "controller-state:idle"],
      [250, "interactive", "idle", "demanding", "rejection"], [250, "batch", "idle", "demanding", "in-flight"],
    ]);
    assert.deepEqual(demandTransitions[2].grant, { ...NOMINAL_INTERACTIVE, releasedConcurrent: 0, releasedTokens: 0 });
    assert.ok(Object.isFrozen(demandTransitions) && Object.isFrozen(demandTransitions[0]));
  });
});

describe("capacityInvariantViolations on an unsafe transfer", () => {
  test("a token floor below the slice that is never lent is a violation of that class", () => {
    const below = capacityInvariantViolations([sampleAt(40, { interactive: { limits: { ...NOMINAL_INTERACTIVE, protectedConcurrent: 0, protectedInFlightTokens: 0 } } })]);
    assert.deepEqual(below.unlentFloorViolations, [{
      offsetMs: 40, admissionClass: "interactive", resource: "tokens", observed: 0, threshold: 1_200, reason: "applied protected token floor fell below the unlent slice",
    }]);
    assert.deepEqual([below.total, below.transferSafetyViolations], [1, 1]);
  });

  test("a caller's unlent slices replace the policy's, for concurrency as for tokens", () => {
    const sample = sampleAt(0, { interactive: { limits: { ...NOMINAL_INTERACTIVE, protectedConcurrent: 1 } } });
    assert.equal(capacityInvariantViolations([sample]).total, 0);
    const held = capacityInvariantViolations([sample], { unlentProtectedConcurrent: { interactive: 2 }, unlentProtectedTokens: { batch: 2_000 } });
    assert.deepEqual(held.unlentFloorViolations, [
      { offsetMs: 0, admissionClass: "interactive", resource: "concurrency", observed: 1, threshold: 2, reason: "applied protected concurrency floor fell below the native unlent slice" },
      { offsetMs: 0, admissionClass: "batch", resource: "tokens", observed: 1_600, threshold: 2_000, reason: "applied protected token floor fell below the unlent slice" },
    ]);
  });

  test("a class in flight above its granted ceiling also puts the pool above its grant", () => {
    const over = capacityInvariantViolations([sampleAt(0, { batch: { inFlight: 5 } })]);
    assert.deepEqual(over.classCeilingViolations, [{ offsetMs: 0, admissionClass: "batch", observed: 5, threshold: 4, reason: "class in-flight exceeded its granted concurrency ceiling" }]);
    assert.deepEqual(over.poolOverAllocations, [{ offsetMs: 0, observed: 5, threshold: 4, reason: "in-flight requests exceeded the pool concurrency grant" }]);
    assert.deepEqual([over.total, over.transferSafetyViolations], [2, 2]);
  });

  test("a ceiling granted above the nominal one is capacity that was created, in slots or in tokens", () => {
    const slots = capacityInvariantViolations([sampleAt(0, { batch: { limits: { ...NOMINAL_BATCH, maxConcurrent: 9 } } })]);
    assert.deepEqual(slots.ceilingOverAllocations, [{
      offsetMs: 0, admissionClass: "batch", observed: { maxConcurrent: 9, maxInFlightTokens: 4_000 }, threshold: { maxConcurrent: 4, maxInFlightTokens: 4_000 },
      reason: "granted ceiling exceeded the nominal ceiling",
    }]);
    const tokens = capacityInvariantViolations([sampleAt(0, { interactive: { limits: { ...NOMINAL_INTERACTIVE, maxInFlightTokens: 9_000 } } })]);
    assert.deepEqual(tokens.ceilingOverAllocations.map((row) => [row.admissionClass, row.observed.maxInFlightTokens]), [["interactive", 9_000]]);
  });

  test("work in flight above the pool's own grant is over-allocation, in requests or in tokens", () => {
    const requests = capacityInvariantViolations([sampleAt(0, { interactive: { inFlight: 3 }, batch: { inFlight: 2 } })]);
    assert.deepEqual(requests.poolOverAllocations, [{ offsetMs: 0, observed: 5, threshold: 4, reason: "in-flight requests exceeded the pool concurrency grant" }]);
    const tokens = capacityInvariantViolations([sampleAt(0, { interactive: { inFlightTokens: 2_500 }, batch: { inFlightTokens: 1_600 } })]);
    assert.deepEqual(tokens.poolOverAllocations, [{ offsetMs: 0, observed: 4_100, threshold: 4_000, reason: "in-flight tokens exceeded the pool token grant" }]);
  });

  test("protected floors that sum above the pool's grant are over-allocation too", () => {
    const slots = capacityInvariantViolations([sampleAt(0, { interactive: { limits: { ...NOMINAL_INTERACTIVE, protectedConcurrent: 4 } } })]);
    assert.deepEqual(slots.floorSumOverAllocations, [{ offsetMs: 0, observed: 5, threshold: 4, reason: "protected concurrency floors summed above the pool grant" }]);
    const tokens = capacityInvariantViolations([sampleAt(0, { batch: { limits: { ...NOMINAL_BATCH, protectedInFlightTokens: 1_700 } } })]);
    assert.deepEqual(tokens.floorSumOverAllocations, [{ offsetMs: 0, observed: 4_100, threshold: 4_000, reason: "protected token floors summed above the pool grant" }]);
  });
});

describe("capacityInvariantViolations on borrowing after protected demand returns, from the samples alone", () => {
  const growth = (samples: Parameters<typeof capacityInvariantViolations>[0]) => capacityInvariantViolations(samples).borrowGrowthAfterDemandReturn;

  test("borrowers already in flight when the owner returns may finish, but batch may not take more", () => {
    const rows = growth([
      sampleAt(0, { interactive: IDLE, batch: { inFlight: 1 } }),
      sampleAt(250, { interactive: DEMANDING, batch: { inFlight: 2 } }),
      sampleAt(500, { interactive: DEMANDING, batch: { inFlight: 3 } }),
      sampleAt(750, { interactive: DEMANDING, batch: { inFlight: 3 } }),
    ]);
    assert.deepEqual(rows, [{
      offsetMs: 500,
      admissionClass: "batch",
      observed: { batchInFlight: 3, encroachment: 2, grandfathered: 1, entitlementAfterAttrition: 1, interactiveReleasedConcurrent: 0, protectedDemandSince: 250, protectedDemandEvidence: "rejection" },
      threshold: "<= 1 while protected interactive demand is active",
      reason: "batch occupied more of interactive's nominal protected floor than the borrowers already in flight when interactive demand returned, and more than interactive currently has explicitly released",
    }]);
  });

  test("a slot a grandfathered borrower gives back is not refilled", () => {
    const rows = growth([
      sampleAt(0, { interactive: DEMANDING, batch: { inFlight: 3 } }),
      sampleAt(250, { interactive: DEMANDING, batch: { inFlight: 1 } }),
      sampleAt(500, { interactive: DEMANDING, batch: { inFlight: 3 } }),
    ]);
    assert.deepEqual(rows.map((row) => [row.offsetMs, row.observed.encroachment, row.observed.grandfathered, row.observed.entitlementAfterAttrition, row.threshold]),
      [[500, 2, 2, 0, "<= 0 while protected interactive demand is active"]]);
  });

  test("what interactive has explicitly released stays borrowable while it asks", () => {
    assert.deepEqual(growth([
      sampleAt(0, { interactive: DEMANDING, batch: { inFlight: 1 } }),
      sampleAt(250, { interactive: { ...DEMANDING, releasedConcurrent: 1 }, batch: { inFlight: 2 } }),
    ]), []);
  });

  test("once the owner goes idle, or the grant lapses, the next episode starts from a new baseline", () => {
    assert.deepEqual(growth([
      sampleAt(0, { interactive: DEMANDING, batch: { inFlight: 1 } }),
      sampleAt(250, { interactive: IDLE, batch: { inFlight: 3 } }),
      sampleAt(500, { interactive: DEMANDING, batch: { inFlight: 3 } }),
    ]), []);
    assert.deepEqual(growth([
      sampleAt(0, { interactive: DEMANDING, batch: { inFlight: 1 } }),
      leaseGapAt(250),
      sampleAt(500, { interactive: DEMANDING, batch: { inFlight: 3 } }),
    ]), []);
  });
});

describe("capacityInvariantViolations on borrowing after protected demand returns, with Tyr's admission provenance", () => {
  const admission = (sequence: number, offsetMs: number, more: Record<string, unknown> = {}) => ({
    schema: "tyr.admission-provenance.v1", sequence, admittedAt: at(offsetMs), admissionId: `batch-${sequence}`, priority: "normal",
    grant: { grantId: `g-${sequence}`, revision: 7 }, ...more,
  });
  const provenance = (events: unknown[], complete = true) => ({
    source: "tyr.stats.tyr.admissionProvenance", complete, reason: complete ? null : "retention_loss", events, droppedDelta: complete ? 0 : 1, captureFailuresDelta: 0,
  });
  /**
   * Demand returned at 900 ms. One sample later batch is one slot into the
   * interactive floor. `positions` are the provenance ring's next sequence
   * number at each sample, or "absent" for samples that do not record it.
   */
  const boundary = (positions: readonly [number | null, number | null] | "absent" = [10, 11], interactive: ManagedClassSample = {}) => {
    const position = (index: 0 | 1) => (positions === "absent" ? {} : { provenanceNextSequence: positions[index] });
    return [
      sampleAt(1_000, { ...position(0), interactive: { demandState: "demanding", demandStateSince: at(900), ...interactive }, batch: { inFlight: 1, admitted: 1 } }),
      sampleAt(1_250, { ...position(1), interactive: { demandState: "demanding", demandStateSince: at(900), ...interactive }, batch: { inFlight: 2, admitted: 2, borrowedConcurrent: 1 } }),
    ];
  };
  const check = (events: unknown[], samples = boundary(), complete = true) =>
    capacityInvariantViolations(samples, { startedAtEpochMs: RUN_START, admissionProvenance: provenance(events, complete) });

  test("growth seen one sample late is not a violation when the admission itself preceded the demand", () => {
    const result = check([admission(10, 850)]);
    assert.deepEqual(result.borrowGrowthAfterDemandReturn, []);
    assert.deepEqual(result.borrowOrderingBoundaryResolutions, [{
      offsetMs: 1_250, protectedDemandSince: 900, admittedDelta: 1,
      exactAdmissions: [{ admissionId: "batch-10", sequence: 10, admittedAt: at(850), atMs: 850, admissionClass: null, priority: "normal", grantId: "g-10", limitRevision: 7 }],
      // The record names no class, so the class counters attribute it: one batch admission and no interactive one.
      attribution: "class_admitted_counter_delta",
      resolution: "proven_admitted_before_protected_demand",
    }]);
    assert.deepEqual(result.admissionProvenance, { source: "tyr.stats.tyr.admissionProvenance", complete: true, reason: null, events: 1, droppedDelta: 0, captureFailuresDelta: 0 });
    assert.equal(result.total, 0);
  });

  test("an admission Tyr made after the demand returned is a violation, with the admission as evidence", () => {
    const result = check([admission(10, 950, { admissionClass: "batch", limitRevision: 9 })]);
    assert.deepEqual(result.borrowOrderingBoundaryResolutions, []);
    assert.deepEqual(result.borrowGrowthAfterDemandReturn, [{
      offsetMs: 1_250,
      admissionClass: "batch",
      observed: {
        batchInFlight: 2, encroachment: 1, grandfathered: 0, entitlementAfterAttrition: 0, interactiveReleasedConcurrent: 0, protectedDemandSince: 900,
        protectedDemandEvidence: "controller-state:demanding",
        exactAdmissionsAfterDemand: [{ admissionId: "batch-10", sequence: 10, admittedAt: at(950), atMs: 950, admissionClass: "batch", priority: "normal", grantId: "g-10", limitRevision: 9 }],
        exactAdmissionAttribution: "provenance.admissionClass",
      },
      threshold: "<= 0 while protected interactive demand is active",
      reason: "exact Tyr admission provenance places a batch admission after protected demand returned while sampled occupancy grew into interactive's nominal floor",
    }]);
    assert.deepEqual([result.total, result.transferSafetyViolations], [1, 0]);
  });

  test("an admission of another class in the interval does not stand in for the batch one", () => {
    // Both records are classified, so only the batch one is weighed, and it was after the demand.
    const result = check([admission(9, 840, { admissionClass: "interactive" }), admission(10, 950, { admissionClass: "batch" })], [
      sampleAt(1_000, { provenanceNextSequence: 9, interactive: { demandState: "demanding", demandStateSince: at(900) }, batch: { inFlight: 1, admitted: 1 } }),
      sampleAt(1_250, { provenanceNextSequence: 11, interactive: { demandState: "demanding", demandStateSince: at(900) }, batch: { inFlight: 2, admitted: 2 } }),
    ]);
    assert.deepEqual(result.borrowGrowthAfterDemandReturn.map((row) => row.observed.exactAdmissionsAfterDemand?.map((event) => event.sequence)), [[10]]);
  });

  test("incomplete provenance leaves the ordering unproved: neither a violation nor safe", () => {
    const result = check([], boundary(), false);
    assert.deepEqual(result.borrowGrowthAfterDemandReturn, []);
    assert.deepEqual(result.borrowOrderingIndeterminate, [{
      offsetMs: 1_250, protectedDemandSince: 900, admittedDelta: 1, provenanceComplete: false, provenanceReason: "retention_loss",
      // With no record in the interval, "every record names its class" holds of none of them.
      exactAdmissionsInInterval: [], exactBatchAdmissionsInInterval: [], exactBatchAttribution: "provenance.admissionClass", interactiveAdmittedDelta: 0,
      reason: "exact Tyr admission provenance was incomplete, so ordering cannot be proved",
    }]);
    assert.equal(result.admissionProvenance.complete, false);
  });

  test("complete provenance that cannot account for the admission is unproved as well", () => {
    const result = check([]);
    assert.deepEqual(result.borrowOrderingIndeterminate.map((row) => [row.provenanceComplete, row.reason]),
      [[true, "sampled encroachment grew but exact provenance could not uniquely account for the admission delta"]]);
    // Two unclassified records for one counted admission cannot be attributed either.
    const ambiguous = check([admission(10, 850), admission(11, 860)], boundary([10, 12]));
    assert.deepEqual(ambiguous.borrowOrderingIndeterminate.map((row) => [row.exactAdmissionsInInterval.length, row.exactBatchAdmissionsInInterval.length, row.exactBatchAttribution]), [[2, 0, null]]);
  });

  test("when the samples do not record ring positions, an admission is placed in an interval by its time", () => {
    // 850 ms is before the first sample, so it is not in the interval that ended at 1,250 ms.
    assert.equal(check([admission(10, 850)], boundary("absent")).borrowOrderingIndeterminate.length, 1);
    const inside = check([admission(10, 1_100)], boundary("absent"));
    assert.deepEqual(inside.borrowGrowthAfterDemandReturn.map((row) => row.observed.exactAdmissionsAfterDemand?.map((event) => event.atMs)), [[1_100]]);
  });

  test("a ring position recorded as null is read as position zero, not as missing", () => {
    // The window is then sequence 0 up to 0, which holds no admission, so nothing is placed by time either.
    const result = check([admission(10, 1_100)], boundary([null, null]));
    assert.deepEqual([result.borrowGrowthAfterDemandReturn.length, result.borrowOrderingIndeterminate.map((row) => row.exactAdmissionsInInterval.length)], [0, [0]]);
  });

  test("the episode starts at the sample when the controller's own timestamp is missing or later than it", () => {
    for (const demandStateSince of [undefined, "not a time", at(1_100)]) {
      const result = check([admission(10, 950)], boundary([10, 11], { demandStateSince }));
      assert.deepEqual(result.borrowOrderingBoundaryResolutions.map((row) => row.protectedDemandSince), [1_000]);
    }
  });

  test("a record that cannot be placed on the run's clock is not evidence", () => {
    const unplaced = check([{ sequence: 10, admittedAt: "not a time" }, null, "text", admission(10, 850)]);
    assert.equal(unplaced.admissionProvenance.events, 1);
    // A record without a usable sequence number is placed by its time instead.
    const unsequenced = check([{ admittedAt: at(1_100), sequence: "x" }]);
    assert.deepEqual(unsequenced.borrowGrowthAfterDemandReturn.map((row) => row.observed.exactAdmissionsAfterDemand), [[
      { admissionId: null, sequence: null, admittedAt: at(1_100), atMs: 1_100, admissionClass: null, priority: null, grantId: null, limitRevision: null },
    ]]);
  });

  test("a missing run start is read as the epoch, so every admission falls after the demand", () => {
    // The runner always passes the start. Without it an admission's offset is its wall-clock time.
    const result = capacityInvariantViolations(boundary(), { admissionProvenance: provenance([admission(10, 850)]) });
    assert.equal(result.admissionProvenance.events, 1);
    assert.deepEqual(result.borrowGrowthAfterDemandReturn.map((row) => [row.observed.protectedDemandSince, row.observed.exactAdmissionsAfterDemand?.map((event) => event.atMs)]),
      [[1_000, [RUN_START + 850]]]);
  });

  test("provenance that is not a list of records is read as none", () => {
    const result = capacityInvariantViolations(boundary(), { startedAtEpochMs: RUN_START, admissionProvenance: { complete: true } });
    assert.deepEqual([result.admissionProvenance, result.borrowOrderingIndeterminate.length],
      [{ source: null, complete: true, reason: null, events: 0, droppedDelta: null, captureFailuresDelta: null }, 1]);
  });
});
