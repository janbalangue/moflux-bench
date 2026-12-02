/**
 * Part of demo/verify-lending.ts: when headroom lent by a demanding pool counts
 * as proven, and which handoff a grant descends from.
 *
 * Each fixture is a controller history whose answer is known in advance. The
 * script passes in its `check`, which prints the verdict and remembers a
 * failure.
 */
import { readFileSync } from "node:fs";
import type { AppliedCapacity, AppliedCapacitySample } from "./handoff-evidence-lib.ts";
import { summarizeControllerLending } from "./lending-evidence-lib.ts";
import type { ControllerLendingInput } from "./lending-evidence-lib.ts";
import { dig } from "../load/json-lib.ts";
import type { Check } from "../types/check.ts";
import type { LendingMember } from "../types/grant-lineage.ts";

/** A grant as these checks build it: every part is there for a check to change. */
interface FixtureGrant {
  grantId: string;
  pool: string;
  instanceId: string;
  role: string;
  fromGrantId: string;
  limits: { maxConcurrent: number; tokenBudget: { budget: number } };
}

/** A controller event of a fixture. Its payload is always there, with a handoff's grants or a loan's members. */
interface FixtureEvent {
  id: number;
  type: string;
  entityType: string;
  entityId: string;
  createdAt: string;
  payload: {
    handoffId?: string;
    capacityGroup?: string;
    grants?: FixtureGrant[];
    lenders?: LendingMember[];
    borrowers?: LendingMember[];
  };
}

/** A pool's applied limits in a fixture sample. A check adds, changes or removes its grants. */
interface FixturePool {
  maxConcurrent: number;
  tokenBudget: number;
  grants?: { grantId: string }[];
}

/** A sample of Tyr in a fixture: both pools are there. */
type FixtureSample = Omit<AppliedCapacitySample, "interactive" | "batch"> & { interactive: FixturePool; batch: FixturePool };

/** The run retained from seed 2, as far as these checks change it. */
interface RetainedRun extends ControllerLendingInput {
  events: FixtureEvent[];
  appliedCapacity: Omit<AppliedCapacity, "restorationObservation" | "admissionProvenance"> & {
    restorationObservation: { batch: { grants: { grantId: string }[] } };
    admissionProvenance: { batch: { events: { admittedAt: string; port?: number; grant: { grantId: string } }[] } };
  };
}

/** What a search found. These fixtures always hold what a check looks for in them. */
function found<Item>(item: Item | null | undefined): Item {
  if (item === null || item === undefined) throw new TypeError("the fixture does not hold what the check looks for");
  return item;
}

/** Headroom proof needs a controller event and a matching, bounded split in Tyr's applied limits. */
export function checkHeadroomProof(check: Check): void {
  const rawHeadroomCandidate: Omit<AppliedCapacity, "timeline"> & { timeline: FixtureSample[] } = {
    observedHeadroomTransfer: true,
    headroomTransferObservation: {
      firstObservedAt: "2026-08-01T20:00:10.500Z",
      interactive: { maxConcurrent: 26, tokenBudget: 14000 },
      batch: { maxConcurrent: 6, tokenBudget: 48000 },
    },
    timeline: [{
      observedAt: "2026-08-01T20:00:10.500Z",
      interactive: { maxConcurrent: 26, tokenBudget: 14000 },
      batch: { maxConcurrent: 6, tokenBudget: 48000 },
      replicas: [],
    }],
  };
  const uncorrelatedHeadroom = summarizeControllerLending({
    events: [],
    batchGuaranteedMaxConcurrent: 4,
    batchGuaranteedTokenBudget: 40000,
    interactiveGuaranteedMaxConcurrent: 28,
    interactiveGuaranteedTokenBudget: 24000,
    appliedCapacity: rawHeadroomCandidate,
  });
  check(
    "a raw 26/6 data-plane split without a controller headroom event is not headroom proof",
    uncorrelatedHeadroom.handoff.appliedCapacity?.observedHeadroomTransfer === false,
  );
  check(
    "the uncorrelated data-plane candidate remains available as a diagnostic",
    uncorrelatedHeadroom.handoff.appliedCapacity?.rawHeadroomTransferCandidateObserved === true,
  );

  const demandingHeadroomPolicy = {
    demandingSustainMs: 3000,
    maxDemandingConcurrentLend: 2,
    maxDemandingTokenLend: 10000,
  };
  const headroomGrants = [
    { grantId: "headroom-interactive", instanceId: "tyr-r4", pool: "sim-interactive",
      limits: { maxConcurrent: 26, tokenBudget: { budget: 14000 } } },
    { grantId: "headroom-batch", instanceId: "tyr-r4", pool: "sim-batch",
      limits: { maxConcurrent: 6, tokenBudget: { budget: 50000 } } },
  ];
  const correlatedCandidate = structuredClone(rawHeadroomCandidate);
  correlatedCandidate.timeline[0].interactive.grants = [{ grantId: "headroom-interactive" }];
  correlatedCandidate.timeline[0].batch = {
    maxConcurrent: 6, tokenBudget: 50000, grants: [{ grantId: "headroom-batch" }],
  };
  const correlatedHeadroom = summarizeControllerLending({
    events: [{
      id: 89, type: "capacity_group.rebalanced", entityType: "capacity_group",
      entityId: "sim-workloads", createdAt: "2026-08-01T20:00:09.999Z",
      payload: { grants: headroomGrants },
    }, {
      id: 90,
      type: "capacity_group.lending_observed",
      entityType: "capacity_group",
      entityId: "sim-workloads",
      createdAt: "2026-08-01T20:00:10.000Z",
      payload: {
        lenders: [{
          pool: "sim-interactive",
          released: { maxConcurrent: 2, tokenBudget: 10000 },
          demandState: "demanding",
          reason: "headroom",
        }],
        borrowers: [{
          pool: "sim-batch",
          borrowed: { maxConcurrent: 2, tokenBudget: 10000 },
        }],
      },
    }],
    batchGuaranteedMaxConcurrent: 4,
    batchGuaranteedTokenBudget: 40000,
    interactiveGuaranteedMaxConcurrent: 28,
    interactiveGuaranteedTokenBudget: 24000,
    interactiveHeadroomLending: demandingHeadroomPolicy,
    loadgenStartedAtEpochMs: Date.parse("2026-08-01T20:00:00.000Z"),
    measuredRunDurationMs: 45000,
    appliedCapacity: correlatedCandidate,
  });
  check(
    "controller headroom plus a matching bounded Tyr split is correlated headroom proof",
    correlatedHeadroom.handoff.appliedCapacity?.observedHeadroomTransfer === true,
  );
  check(
    "correlated headroom proof records the controller event",
    correlatedHeadroom.handoff.appliedCapacity?.headroomTransferObservation?.controllerEventId === 90,
  );

  const protectedPostWorkload = summarizeControllerLending({
    events: [{
      id: 91,
      type: "capacity_group.lending_observed",
      entityType: "capacity_group",
      entityId: "sim-workloads",
      createdAt: "2026-08-01T20:00:50.000Z",
      payload: {
        lenders: [{
          pool: "sim-interactive",
          released: { maxConcurrent: 24, tokenBudget: 20000 },
          demandState: "protected",
          reason: "headroom",
        }],
        borrowers: [{
          pool: "sim-batch",
          borrowed: { maxConcurrent: 24, tokenBudget: 20000 },
        }],
      },
    }],
    batchGuaranteedMaxConcurrent: 4,
    batchGuaranteedTokenBudget: 40000,
    interactiveGuaranteedMaxConcurrent: 28,
    interactiveGuaranteedTokenBudget: 24000,
    interactiveHeadroomLending: demandingHeadroomPolicy,
    loadgenStartedAtEpochMs: Date.parse("2026-08-01T20:00:00.000Z"),
    measuredRunDurationMs: 45000,
    appliedCapacity: {
      observedHeadroomTransfer: true,
      headroomTransferObservation: {
        firstObservedAt: "2026-08-01T20:00:50.500Z",
        interactive: { maxConcurrent: 4, tokenBudget: 4000 },
        batch: { maxConcurrent: 28, tokenBudget: 60000 },
      },
      timeline: [{
        observedAt: "2026-08-01T20:00:50.500Z",
        interactive: { maxConcurrent: 4, tokenBudget: 4000 },
        batch: { maxConcurrent: 28, tokenBudget: 60000 },
        replicas: [],
      }],
    },
  });
  check(
    "post-workload protected lending remains a diagnostic candidate",
    protectedPostWorkload.headroomCandidateLendingObserved === true,
  );
  check(
    "post-workload protected lending is not demanding-state headroom proof",
    protectedPostWorkload.headroomLendingObserved === false &&
      protectedPostWorkload.handoff.appliedCapacity?.observedHeadroomTransfer === false,
  );
  check(
    "headroom evidence window records the measured workload boundary",
    protectedPostWorkload.headroomEvidenceWindow.measuredRunEndedAt === "2026-08-01T20:00:45.000Z",
  );

  const rejectedDemandingVariants = [
    {
      label: "protected in-window lending",
      createdAt: "2026-08-01T20:00:20.000Z",
      demandState: "protected",
      released: { maxConcurrent: 2, tokenBudget: 8000 },
      borrowed: { maxConcurrent: 2, tokenBudget: 8000 },
    },
    {
      label: "over-cap demanding lending",
      createdAt: "2026-08-01T20:00:20.000Z",
      demandState: "demanding",
      released: { maxConcurrent: 3, tokenBudget: 12000 },
      borrowed: { maxConcurrent: 3, tokenBudget: 12000 },
    },
  ];
  for (const variant of rejectedDemandingVariants) {
    const result = summarizeControllerLending({
      events: [{
        id: 92,
        type: "capacity_group.lending_observed",
        entityType: "capacity_group",
        entityId: "sim-workloads",
        createdAt: variant.createdAt,
        payload: {
          lenders: [{
            pool: "sim-interactive",
            released: variant.released,
            demandState: variant.demandState,
            reason: "headroom",
          }],
          borrowers: [{ pool: "sim-batch", borrowed: variant.borrowed }],
        },
      }],
      batchGuaranteedMaxConcurrent: 4,
      batchGuaranteedTokenBudget: 40000,
      interactiveGuaranteedMaxConcurrent: 28,
      interactiveGuaranteedTokenBudget: 24000,
      interactiveHeadroomLending: demandingHeadroomPolicy,
      loadgenStartedAtEpochMs: Date.parse("2026-08-01T20:00:00.000Z"),
      measuredRunDurationMs: 45000,
      appliedCapacity: rawHeadroomCandidate,
    });
    check(
      `${variant.label} remains diagnostic but cannot satisfy strict headroom proof`,
      result.headroomCandidateLendingObserved === true && result.headroomLendingObserved === false,
    );
  }
}

// Seed 4 regression: two handoffs fit between sampled batch-floor observations.
// Controller history below is synthetic; the seed's actual history was not saved.
export function checkOverlappingHandoffs(check: Check): void {
  const at = (ms: number) => new Date(Date.parse("2026-09-23T04:05:00Z") + ms).toISOString();
  const event = (id: number, type: string, ms: number, payload: FixtureEvent["payload"]): FixtureEvent => ({
    id, type: `capacity_group.${type}`, entityType: "capacity_group",
    entityId: "sim-workloads", createdAt: at(ms), payload,
  });
  const grant = (grantId: string, pool: string, instanceId: string, maxConcurrent: number, tokens: number, role: string, fromGrantId: string): FixtureGrant => ({
    grantId, pool, instanceId, role, fromGrantId,
    limits: { maxConcurrent, tokenBudget: { budget: tokens } },
  });
  const original = [
    grant("i1", "sim-interactive", "tyr-r1", 7, 3956, "drain", "old-i1"),
    grant("i2", "sim-interactive", "tyr-r2", 7, 3956, "drain", "old-i2"),
    grant("i3", "sim-interactive", "tyr-r3", 6, 3955, "drain", "old-i3"),
    grant("i4", "sim-interactive", "tyr-r4", 6, 3955, "drain", "old-i4"),
    grant("batch-591", "sim-batch", "tyr-r4", 6, 48178, "staged", "old-batch"),
  ];
  const adjustment = [
    grant("next-i1", "sim-interactive", "tyr-r1", 7, 3581, "drain", "i1"),
    grant("next-i2", "sim-interactive", "tyr-r2", 7, 3580, "drain", "i2"),
    grant("next-i3", "sim-interactive", "tyr-r3", 6, 3580, "drain", "i3"),
    grant("next-i4", "sim-interactive", "tyr-r4", 6, 3580, "drain", "i4"),
    grant("next-batch", "sim-batch", "tyr-r4", 6, 49679, "staged", "batch-591"),
  ];
  const events = [
    event(280, "handoff_prepared", 31553, { handoffId: "origin", grants: original }),
    event(281, "floor_restore_pending", 31554, { handoffId: "origin" }),
    ...original.slice(0, 4).map((g, index) => ({
      ...event(290 + index, "handoff_grant_applied", 32000 + index, {
        handoffId: "origin", capacityGroup: "sim-workloads",
      }), entityType: "grant", entityId: g.grantId,
    })),
    event(299, "handoff_committed", 32604, { handoffId: "origin", grants: original }),
    event(300, "lending_observed", 32605, {
      lenders: [{ pool: "sim-interactive", released: { maxConcurrent: 2, tokenBudget: 8178 },
        demandState: "demanding", reason: "headroom" }],
      borrowers: [{ pool: "sim-batch", borrowed: { maxConcurrent: 2, tokenBudget: 8178 } }],
    }),
    event(301, "handoff_prepared", 33208, { handoffId: "adjustment", grants: adjustment }),
    event(302, "floor_restore_pending", 33209, { handoffId: "adjustment" }),
  ];
  const sample: FixtureSample = {
    observedAt: at(33463),
    interactive: { maxConcurrent: 26, tokenBudget: 15447,
      grants: ["i1", "i2", "i3", "next-i4"].map((grantId) => ({ grantId })) },
    batch: { maxConcurrent: 6, tokenBudget: 48178, grants: [{ grantId: "batch-591" }] },
  };
  const admission = { admittedAt: at(33361), port: 8104, grant: { grantId: "batch-591" } };
  const input = {
    events,
    grants: original.map((g) => ({ ...g, expiresAt: at(151553), secretToken: "must-not-persist" })),
    batchGuaranteedMaxConcurrent: 4, batchGuaranteedTokenBudget: 40000,
    interactiveGuaranteedMaxConcurrent: 28, interactiveGuaranteedTokenBudget: 24000,
    interactiveHeadroomLending: { maxDemandingConcurrentLend: 2, maxDemandingTokenLend: 10000 },
    loadgenStartedAtEpochMs: Date.parse(at(2715)), measuredRunDurationMs: 45000,
    appliedCapacity: {
      observedRestoredPartition: true, observedHeadroomTransfer: true,
      restorationObservation: { ...sample, firstObservedAt: sample.observedAt },
      headroomTransferObservation: { ...sample, firstObservedAt: sample.observedAt },
      timeline: [sample],
      admissionProvenance: { batch: { complete: true,
        source: "tyr.stats.tyr.admissionProvenance", events: [admission], firstEventsByReplica: [admission] } },
    },
  };
  const proof = summarizeControllerLending(input);
  check("overlapping handoff is selected by the restored batch grant's issuer", proof.handoff.handoffId === "origin");
  check("valid origin admissions are not classified against the later handoff", proof.handoff.exactAdmissionProof.proven === true);
  check("a restrictive descendant lender grant preserves the original headroom proof", proof.handoff.appliedCapacity?.observedHeadroomTransfer === true);
  check("headroom proof names its authority event", proof.handoff.appliedCapacity?.headroomTransferObservation?.authorityEventId === 299);
  check("controller handoff history is retained for reanalysis", proof.controllerEvidence?.events.some((e) => e.id === 280) === true);
  check("retained grants omit credential fields", !JSON.stringify(proof.controllerEvidence ?? {}).includes("must-not-persist"));

  const missing = structuredClone(input);
  missing.events = missing.events.filter((e) => e.payload.handoffId !== "origin");
  const missingProof = summarizeControllerLending(missing);
  check("missing origin is inconclusive rather than falling back to the later handoff", missingProof.handoff.observed === false);
  check("missing authority cannot produce headroom proof", missingProof.handoff.appliedCapacity?.observedHeadroomTransfer === false);

  const ambiguous = structuredClone(input);
  ambiguous.events.push(event(303, "handoff_prepared", 33210, { handoffId: "duplicate-origin", grants: original }));
  check("ambiguous issuing handoffs cannot produce an exact ordering pass", summarizeControllerLending(ambiguous).handoff.exactAdmissionProof.proven === false);

  const unsafe = structuredClone(input);
  unsafe.appliedCapacity.admissionProvenance.batch.events.unshift({
    admittedAt: at(32050), port: 8104, grant: { grantId: "old-batch" },
  });
  check("real predecessor admissions still fail the selected originating handoff", summarizeControllerLending(unsafe).handoff.exactAdmissionProof.violated === true);

  const unrelated = structuredClone(input);
  found(unrelated.appliedCapacity.timeline[0].interactive.grants)[3].grantId = "unrelated-i4";
  check("matching aggregates from an unrelated lender grant do not prove headroom", summarizeControllerLending(unrelated).handoff.appliedCapacity?.observedHeadroomTransfer === false);
  const unrelatedBatch = structuredClone(input);
  found(unrelatedBatch.appliedCapacity.timeline[0].batch.grants)[0].grantId = "unrelated-batch";
  check("matching aggregates from another borrower episode do not prove headroom", summarizeControllerLending(unrelatedBatch).handoff.appliedCapacity?.observedHeadroomTransfer === false);

  const expanding = structuredClone(input);
  found(found(expanding.events.find((e) => e.id === 301)).payload.grants)[3].limits.tokenBudget.budget = 4100;
  expanding.appliedCapacity.timeline[0].interactive.tokenBudget = 15967;
  check("an expanding descendant cannot stand in for a restrictive lender grant", summarizeControllerLending(expanding).handoff.appliedCapacity?.observedHeadroomTransfer === false);

  const future = structuredClone(input);
  found(future.events.find((e) => e.id === 301)).createdAt = at(34000);
  check("future drain grants cannot justify earlier applied capacity", summarizeControllerLending(future).handoff.appliedCapacity?.observedHeadroomTransfer === false);

  const noLineage = structuredClone(input);
  delete noLineage.appliedCapacity.timeline[0].interactive.grants;
  delete noLineage.appliedCapacity.timeline[0].batch.grants;
  check("aggregate-only samples remain diagnostic rather than exact headroom proof", summarizeControllerLending(noLineage).handoff.appliedCapacity?.observedHeadroomTransfer === false);
}

// Retained seed 2 evidence from the 20260923T184716Z sweep. The first batch
// admission used a drain successor of a committed expansion (561 -> 571).
export function checkRestrictiveSuccessor(check: Check): void {
  const input: RetainedRun = JSON.parse(readFileSync(new URL("./fixtures/restrictive-batch-successor.json", import.meta.url), "utf8"));
  const rootId = "9797ef47-b66e-417c-a44d-f91b0d410729";
  const drainId = "8b8bf10f-66bf-41a3-8fdf-9f719b383a61";
  const originId = "530d403d-6a46-472f-9f22-4100ccd6e0b8";
  const proof = summarizeControllerLending(input);
  check("recorded seed 2 selects the committed expansion ancestor", proof.handoff.handoffId === originId);
  check("recorded seed 2 proves admissions under its restrictive batch successor", proof.handoff.exactAdmissionProof.proven === true);
  check("recorded seed 2 keeps original admission grant IDs", dig(proof.handoff.exactAdmissionProof.firstEvents[0], "grant", "grantId") === drainId);
  check("recorded seed 2 records the successor's expansion root", proof.handoff.exactAdmissionProof.successorGrantLineage?.[0]?.rootGrantId === rootId);
  check("recorded seed 2 retains the safe origin ACK barrier", proof.handoff.safeEventOrder === true);

  const mutate = (change: (copy: RetainedRun) => void) => { const copy = structuredClone(input); change(copy); return summarizeControllerLending(copy); };
  const child = (copy: RetainedRun) => found(found(found(copy.events.find((e) => e.id === 317)).payload.grants).find((g) => g.grantId === drainId));
  const rejections: [string, (copy: RetainedRun) => void][] = [
    ["expanding token limit", (copy) => { child(copy).limits.tokenBudget.budget = 50000; }],
    ["expanding concurrency", (copy) => { child(copy).limits.maxConcurrent = 7; }],
    ["different owner", (copy) => { child(copy).instanceId = "tyr-r1"; }],
    ["different pool", (copy) => { child(copy).pool = "sim-interactive"; }],
    ["missing parent", (copy) => { child(copy).fromGrantId = "missing"; }],
    ["cyclic lineage", (copy) => { child(copy).fromGrantId = drainId; }],
    ["missing origin commit", (copy) => { copy.events = copy.events.filter((e) => e.id !== 315); }],
    ["future origin commit", (copy) => { found(copy.events.find((e) => e.id === 315)).createdAt = "2026-09-23T18:55:17Z"; }],
    ["duplicate descendant", (copy) => { found(found(copy.events.find((e) => e.id === 317)).payload.grants).push(structuredClone(child(copy))); }],
  ];
  for (const [label, change] of rejections) {
    check(`restrictive batch proof rejects ${label}`, mutate(change).handoff.exactAdmissionProof.proven === false);
  }
  const chained = mutate((copy) => {
    const next = structuredClone(child(copy));
    next.fromGrantId = drainId;
    next.grantId = "second-restrictive-successor";
    copy.events.push({
      id: 325, type: "capacity_group.handoff_prepared", entityType: "capacity_group",
      entityId: "sim-workloads", createdAt: "2026-09-23T18:55:16.590Z",
      payload: { handoffId: "restrictive-chain", grants: [next] },
    });
    copy.appliedCapacity.restorationObservation.batch.grants[0].grantId = next.grantId;
    for (const event of copy.appliedCapacity.admissionProvenance.batch.events) event.grant.grantId = next.grantId;
  });
  check("multiple restrictive successors resolve to the original expansion", chained.handoff.handoffId === originId && chained.handoff.exactAdmissionProof.proven === true);
  const early = mutate((copy) => {
    copy.appliedCapacity.admissionProvenance.batch.events[0].admittedAt = "2026-09-23T18:55:16.300Z";
  });
  check("admission before descendant preparation cannot use its later authority", early.handoff.exactAdmissionProof.status === "inconclusive_successor_lineage_timing");
  const predecessor = mutate((copy) => {
    copy.appliedCapacity.admissionProvenance.batch.events.unshift({
      admittedAt: "2026-09-23T18:55:15Z", port: 8104,
      grant: { grantId: "08352785-c264-489c-ae24-b02b465b9a49" },
    });
  });
  check("real predecessor violation survives descendant admission proof", predecessor.handoff.exactAdmissionProof.violated === true);
}
