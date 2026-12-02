/**
 * Part of demo/verify-local-contention.ts: which capacity handoffs are safe, which are
 * unsafe, and which leave the question open.
 */
import assert from "node:assert/strict";

import { summarizeClassHandoffSafety } from "./local-contention-lending-lib.ts";

/** What the proofs are handed: five summaries of a handoff log. */
export type HandoffChecks = ReturnType<typeof checkHandoffSafety>;

export function checkHandoffSafety() {
  // ---------------------------------------------------------------------------
  // Handoff safety
  // ---------------------------------------------------------------------------

  const safeHandoff = summarizeClassHandoffSafety(
    [
      { type: "admission_class.handoff_prepared", entityId: "local-moflux", payload: { handoffId: "h1" } },
      { type: "admission_class.handoff_grant_applied", entityId: "g1", payload: { handoffId: "h1", pool: "local-moflux" } },
      { type: "admission_class.handoff_committed", entityId: "local-moflux", payload: { handoffId: "h1" } },
      { type: "pool.rebalanced", entityId: "local-moflux" },
    ],
    "local-moflux",
  );
  assert.equal(safeHandoff.unsafeHandoffs, 0);
  assert.equal(safeHandoff.committed, 1);
  assert.equal(safeHandoff.events, 3, "only handoff events belong in a handoff summary");

  const unacknowledged = summarizeClassHandoffSafety(
    [{ type: "admission_class.handoff_committed", entityId: "local-moflux", payload: { handoffId: "h2" } }],
    "local-moflux",
  );
  assert.equal(unacknowledged.committedWithoutAck, 1);
  assert.equal(unacknowledged.unsafeHandoffs, 1);

  // Higher-resolution H4a proof joins one handoff by handoffId, requires the
  // first ACK for every drain grant named by the prepare event, and orders those
  // ACKs against commit by controller event time (event id breaks equal-time ties).
  const handoffAt = (ms: number) => new Date(Date.parse("2026-09-09T00:00:00.000Z") + ms).toISOString();
  const correlatedSafeHandoff = summarizeClassHandoffSafety(
    [
      {
        id: 10,
        createdAt: handoffAt(100),
        type: "admission_class.handoff_prepared",
        entityId: "local-moflux",
        payload: {
          handoffId: "hc1",
          grants: [
            { role: "drain", grantId: "d1" },
            { role: "drain", grantId: "d2" },
          ],
        },
      },
      {
        id: 11,
        createdAt: handoffAt(120),
        type: "admission_class.handoff_grant_applied",
        entityId: "d1",
        payload: { handoffId: "hc1", pool: "local-moflux" },
      },
      {
        id: 12,
        createdAt: handoffAt(140),
        type: "admission_class.handoff_grant_applied",
        entityId: "d2",
        payload: { handoffId: "hc1", pool: "local-moflux" },
      },
      {
        id: 13,
        createdAt: handoffAt(160),
        type: "admission_class.handoff_committed",
        entityId: "local-moflux",
        payload: { handoffId: "hc1" },
      },
    ],
    "local-moflux",
    {
      startedAtMs: Date.parse("2026-09-09T00:00:00.000Z"),
      eventWindow: { limit: 1000, returned: 4, completeForArm: true },
    },
  );
  assert.equal(correlatedSafeHandoff.unsafeHandoffs, 0);
  assert.equal(correlatedSafeHandoff.indeterminateHandoffs, 0);
  assert.equal(correlatedSafeHandoff.timelines[0].allRequiredAcks, true);
  assert.equal(correlatedSafeHandoff.timelines[0].ackBarrierOffsetMs, 140);
  assert.equal(correlatedSafeHandoff.timelines[0].committedOffsetMs, 160);
  assert.equal(correlatedSafeHandoff.timelines[0].commitAfterAckBarrier, true);

  const commitBeforeAck = summarizeClassHandoffSafety(
    [
      {
        id: 20,
        createdAt: handoffAt(100),
        type: "admission_class.handoff_prepared",
        entityId: "local-moflux",
        payload: { handoffId: "hc2", grants: [{ role: "drain", grantId: "d3" }] },
      },
      {
        id: 21,
        createdAt: handoffAt(120),
        type: "admission_class.handoff_committed",
        entityId: "local-moflux",
        payload: { handoffId: "hc2" },
      },
      {
        id: 22,
        createdAt: handoffAt(140),
        type: "admission_class.handoff_grant_applied",
        entityId: "d3",
        payload: { handoffId: "hc2", pool: "local-moflux" },
      },
    ],
    "local-moflux",
    { eventWindow: { limit: 1000, returned: 3, completeForArm: true } },
  );
  assert.equal(commitBeforeAck.unsafeHandoffs, 1);
  assert.equal(commitBeforeAck.timelines[0].status, "unsafe_commit_before_ack");

  const truncatedHandoffWindow = summarizeClassHandoffSafety(
    [
      {
        id: 30,
        createdAt: handoffAt(300),
        type: "admission_class.handoff_committed",
        entityId: "local-moflux",
        payload: { handoffId: "hc3" },
      },
    ],
    "local-moflux",
    { eventWindow: { limit: 1000, returned: 1000, completeForArm: false } },
  );
  assert.equal(truncatedHandoffWindow.unsafeHandoffs, 0);
  assert.equal(truncatedHandoffWindow.indeterminateHandoffs, 1);
  assert.equal(truncatedHandoffWindow.proofComplete, false);
  assert.equal(truncatedHandoffWindow.timelines[0].status, "indeterminate_event_window");

  const completeMissingPrepare = summarizeClassHandoffSafety(
    [
      {
        id: 31,
        createdAt: handoffAt(300),
        type: "admission_class.handoff_committed",
        entityId: "local-moflux",
        payload: { handoffId: "hc4" },
      },
    ],
    "local-moflux",
    { eventWindow: { limit: 1000, returned: 1, completeForArm: true } },
  );
  assert.equal(completeMissingPrepare.unsafeHandoffs, 1);
  assert.equal(completeMissingPrepare.indeterminateHandoffs, 0);

  // An abort is the control plane declining a reallocation whose preconditions
  // lapsed. It is the safe outcome, it is priced as slower restoration, and it
  // must not fail a safety gate — a measured run against Latchflo 0.15.0 with a
  // short lease produces them routinely.
  const abortedOnly = summarizeClassHandoffSafety(
    [
      {
        type: "admission_class.handoff_aborted",
        entityId: "local-moflux",
        payload: { handoffId: "h3", reason: "source_lease_unavailable" },
      },
    ],
    "local-moflux",
  );
  assert.equal(abortedOnly.aborted, 1);
  assert.equal(abortedOnly.unsafeHandoffs, 0);
  assert.equal(abortedOnly.abortReasons.source_lease_unavailable, 1);
  // One control plane serves both arms; the other arm's events are not this one's.
  assert.equal(
    summarizeClassHandoffSafety(
      [{ type: "admission_class.handoff_aborted", entityId: "local-static", payload: { handoffId: "h4" } }],
      "local-moflux",
    ).events,
    0,
  );

  // An aborted handoff plus borrow growth at a suspect instant is the shape that
  // 0.33.x reported as "unsafe capacity handoff". It is not one: the abort was
  // the control plane declining a reallocation whose preconditions lapsed, and
  // the borrow growth is a timing failure. 0.34.0 must name the second and clear
  // the first.
  const abortedWithBorrowGrowth = summarizeClassHandoffSafety(
    [
      { type: "admission_class.handoff_prepared", entityId: "local-moflux", payload: { handoffId: "h5" } },
      {
        type: "admission_class.handoff_aborted",
        entityId: "local-moflux",
        payload: { handoffId: "h5", reason: "source_lease_unavailable" },
      },
    ],
    "local-moflux",
  );
  assert.equal(abortedWithBorrowGrowth.aborted, 1);
  assert.equal(
    abortedWithBorrowGrowth.unsafeHandoffs,
    0,
    "an aborted handoff is a safe refusal to reallocate and must never be called unsafe",
  );
  return { safeHandoff, unacknowledged, correlatedSafeHandoff, truncatedHandoffWindow, abortedOnly };
}
