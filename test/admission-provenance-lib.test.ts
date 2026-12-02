import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { proveAdmissionUsesSuccessorGrant, summarizeAdmissionProvenance } from "../demo/admission-provenance-lib.ts";
import type { ProvenanceEvidence, ProvenanceRecord, ProvenanceSample } from "../demo/admission-provenance-lib.ts";

const SOURCE = "tyr.stats.tyr.admissionProvenance";

/** A provenance ring as Tyr's stats report it. */
function ring({ nextSequence, dropped = 0, captureFailures = 0, events = [] }: {
  nextSequence: number; dropped?: number | string; captureFailures?: number; events?: unknown[];
}) {
  return { capacity: 512, retained: events.length, dropped, captureFailures, nextSequence, events };
}

function batchEvent({ sequence, grantId, revision = 7, admittedAt = null }: {
  sequence: number; grantId: string; revision?: number; admittedAt?: string | null;
}): ProvenanceRecord {
  return {
    schema: "tyr.admission-provenance.v1",
    sequence,
    admittedAt: admittedAt ?? `2026-08-19T16:26:54.${String(400 + sequence).padStart(3, "0")}Z`,
    admissionId: `admission-${sequence}`,
    pool: "sim-batch",
    limitRevision: revision,
    grant: { source: "latchflo", grantId, controllerEpoch: 3, revision },
  };
}

const successor = batchEvent({ sequence: 5, grantId: "batch-successor" });
const renewal = batchEvent({ sequence: 6, grantId: "later-renewal", revision: 8 });

/** Three reads of two replicas. Only port 8104 has a ring, whose next sequence was 5 before the run. */
const samples = (first = "batch-successor", lastRing: Parameters<typeof ring>[0] = { nextSequence: 7 }): ProvenanceSample[] => [
  { observedAt: "2026-08-19T16:26:53.900Z", replicas: [
    { port: 8101, batch: { admissionProvenance: null } },
    { port: 8104, batch: { admissionProvenance: ring({ nextSequence: 5 }) } }] },
  { observedAt: "2026-08-19T16:26:54.650Z", replicas: [
    { port: 8101, batch: { admissionProvenance: null } },
    { port: 8104, batch: { admissionProvenance: ring({ nextSequence: 6, events: [
      batchEvent({ sequence: 5, grantId: first }),
      // History from before the run, and rows that are not admission records.
      batchEvent({ sequence: 3, grantId: "old" }), null, "text", 7, [], { sequence: "not a number" }, { sequence: -1 }, { grant: { grantId: "no-sequence" } },
    ] }) } }] },
  { observedAt: "2026-08-19T16:26:55.150Z", replicas: [
    { port: 8104, batch: { admissionProvenance: ring({ ...lastRing, events: [batchEvent({ sequence: 5, grantId: first }), renewal] }) } }] },
];

const observed = (event: ProvenanceRecord, firstObservedAt: string, port = 8104) => ({ ...event, port, firstObservedAt });

describe("summarizeAdmissionProvenance", () => {
  test("keeps the admissions recorded since the baseline, once each", () => {
    const summary = summarizeAdmissionProvenance(samples(), { pool: "batch" });
    assert.deepEqual(summary, {
      source: SOURCE,
      schema: "tyr.admission-provenance.v1",
      pool: "batch",
      complete: true,
      reason: null,
      replicas: [{ port: 8104, baselineNextSequence: 5, baselineDropped: 0, baselineCaptureFailures: 0, droppedDelta: 0, captureFailuresDelta: 0 }],
      firstEventsByReplica: [observed(successor, "2026-08-19T16:26:54.650Z")],
      events: [observed(successor, "2026-08-19T16:26:54.650Z"), observed(renewal, "2026-08-19T16:26:55.150Z")],
      droppedDelta: 0,
      captureFailuresDelta: 0,
    });
    assert.deepEqual(Object.keys(summary.events[0]), ["schema", "sequence", "admittedAt", "admissionId", "pool", "limitRevision", "grant", "port", "firstObservedAt"]);
    assert.deepEqual(summarizeAdmissionProvenance(samples()), summary);
  });

  test("the first sample is the baseline, whatever it is", () => {
    const all = samples();
    const fromSecond = summarizeAdmissionProvenance(all.slice(1));
    assert.deepEqual([fromSecond.replicas[0].baselineNextSequence, fromSecond.events.map((event) => event.sequence)], [6, [6]]);
    const backward = summarizeAdmissionProvenance([...all].reverse());
    assert.deepEqual([backward.replicas[0].baselineNextSequence, backward.events], [7, []]);
    assert.deepEqual(summarizeAdmissionProvenance([all[0]]).events, []);
  });

  test("orders one replica's events by sequence, and replicas by admission time or else by port", () => {
    /** Two replicas with rings; the second event of port 8101 was admitted at `secondAt`. */
    const twoReplicas = (secondAt: string) => {
      const two = samples();
      two[0].replicas = [{ port: 8101, batch: { admissionProvenance: ring({ nextSequence: 1 }) } }, { port: 8104, batch: { admissionProvenance: ring({ nextSequence: 5 }) } }];
      two[1].replicas?.splice(0, 1, { port: 8101, batch: { admissionProvenance: ring({ nextSequence: 3, events: [
        batchEvent({ sequence: 2, grantId: "x", admittedAt: secondAt }),
        batchEvent({ sequence: 1, grantId: "batch-successor", admittedAt: "2026-08-19T16:26:54.300Z" })] }) } });
      return summarizeAdmissionProvenance(two);
    };
    const summary = twoReplicas("not a date");
    assert.deepEqual(summary.replicas.map((replica) => [replica.port, replica.baselineNextSequence]), [[8101, 1], [8104, 5]]);
    assert.deepEqual(summary.events.map((event) => [event.port, event.sequence]), [[8101, 1], [8101, 2], [8104, 5], [8104, 6]]);
    assert.deepEqual(summary.firstEventsByReplica.map((event) => [event.port, event.sequence]), [[8101, 1], [8104, 5]]);
    // Port 8104 admitted at .405 and .406: an 8101 admission after both sorts after them.
    assert.deepEqual(twoReplicas("2026-08-19T16:26:54.500Z").events.map((event) => [event.port, event.sequence]), [[8101, 1], [8104, 5], [8104, 6], [8101, 2]]);
  });

  test("a lost or uncaptured record makes the evidence incomplete", () => {
    const dropped = summarizeAdmissionProvenance(samples("batch-successor", { nextSequence: 7, dropped: 1 }));
    assert.deepEqual([dropped.complete, dropped.reason, dropped.droppedDelta, dropped.replicas[0].droppedDelta], [false, "retention_loss", 1, 1]);
    const uncaptured = summarizeAdmissionProvenance(samples("batch-successor", { nextSequence: 7, captureFailures: 2 }));
    assert.deepEqual([uncaptured.complete, uncaptured.reason, uncaptured.captureFailuresDelta], [false, "capture_failure", 2]);
    const unreadable = samples();
    unreadable[0].replicas = [{ port: 8104, batch: { admissionProvenance: ring({ nextSequence: 5, dropped: "many" }) } }];
    const invalid = summarizeAdmissionProvenance(unreadable);
    assert.deepEqual([invalid.complete, invalid.reason, invalid.droppedDelta, invalid.replicas[0].baselineDropped], [false, "invalid_provenance_counters", null, null]);
  });

  test("another pool, or samples without rings, has no baseline", () => {
    const other = summarizeAdmissionProvenance(samples(), { pool: "interactive" });
    assert.deepEqual([other.pool, other.complete, other.reason, other.replicas, other.droppedDelta], ["interactive", false, "no_provenance_baseline", [], 0]);
    const empty = summarizeAdmissionProvenance([null, {}, { replicas: null }, { replicas: [null, {}, { batch: null }, { batch: "text" }, { batch: { admissionProvenance: "text" } }, { batch: { admissionProvenance: {} } }] }].flatMap((sample) => sample ? [sample] : []));
    assert.deepEqual([empty.complete, empty.reason], [false, "no_provenance_baseline"]);
  });

  test("a replica that reports no port still gets a baseline, but its events cannot be matched to it", () => {
    const summary = summarizeAdmissionProvenance([
      { replicas: [{ batch: { admissionProvenance: ring({ nextSequence: 0 }) } }] },
      { replicas: [{ batch: { admissionProvenance: ring({ nextSequence: 1, events: [batchEvent({ sequence: 0, grantId: "g" })] }) } }] },
    ]);
    assert.deepEqual(summary.replicas, [{ port: undefined, baselineNextSequence: 0, baselineDropped: 0, baselineCaptureFailures: 0, droppedDelta: 0, captureFailuresDelta: 0 }]);
    assert.deepEqual([summary.complete, summary.events], [true, []]);
  });

  test("no samples is no evidence", () => {
    const none = {
      source: SOURCE, schema: "tyr.admission-provenance.v1", pool: "batch", complete: false, reason: "no_samples",
      replicas: [], firstEventsByReplica: [], events: [], droppedDelta: null, captureFailuresDelta: null,
    };
    assert.deepEqual(summarizeAdmissionProvenance([]), none);
    assert.deepEqual(summarizeAdmissionProvenance(null), none);
    assert.deepEqual(summarizeAdmissionProvenance(undefined, { pool: "x" }), { ...none, pool: "x" });
  });
});

describe("proveAdmissionUsesSuccessorGrant", () => {
  const summary = summarizeAdmissionProvenance(samples());
  const prove = (overrides: Parameters<typeof proveAdmissionUsesSuccessorGrant>[0] = {}) => proveAdmissionUsesSuccessorGrant({
    provenance: summary, successorGrantIds: ["batch-successor"], predecessorGrantIds: ["batch-predecessor"], ...overrides,
  });
  const scoped: ProvenanceEvidence = { ...summary, events: [
    batchEvent({ sequence: 4, grantId: "batch-predecessor", admittedAt: "2026-08-19T16:26:53.500Z" }),
    batchEvent({ sequence: 5, grantId: "unrelated-renewal", admittedAt: "2026-08-19T16:26:54.200Z" }),
    batchEvent({ sequence: 6, grantId: "batch-successor", admittedAt: "2026-08-19T16:26:54.600Z" }),
  ] };
  const descendant = { ...batchEvent({ sequence: 9, grantId: "drain-1", admittedAt: "2026-08-19T16:26:56.000Z" }), port: 8104 };
  const viaDescendant: ProvenanceEvidence = { ...summary, events: [descendant] };
  const drain = (notBeforeAt: string, rootGrantId = "batch-successor") => ({ grantId: "drain-1", rootGrantId, notBeforeAt });

  test("a first admission under the successor grant proves post-commit authority", () => {
    const proof = prove();
    assert.deepEqual(proof, {
      proven: true,
      violated: false,
      status: "proven_after_commit_by_successor_grant",
      source: SOURCE,
      firstEvents: [summary.events[0]],
      successorGrantIds: ["batch-successor"],
      successorGrantLineage: [],
    });
    assert.deepEqual(Object.keys(proof), ["proven", "violated", "status", "source", "firstEvents", "successorGrantIds", "successorGrantLineage"]);
    assert.deepEqual(prove({ successorGrantIds: ["batch-successor", "later-renewal", null, "", "batch-successor"] }).successorGrantIds, ["batch-successor", "later-renewal"]);
    assert.equal(prove({ successorGrantIds: ["later-renewal"] }).firstEvents[0], summary.events[1]);
  });

  test("an admission under the predecessor grant is a proven violation", () => {
    const predecessor = summarizeAdmissionProvenance(samples("batch-predecessor"));
    const proof = prove({ provenance: predecessor });
    assert.deepEqual(proof, {
      proven: false, violated: true, status: "proven_before_commit_by_predecessor_grant", source: SOURCE,
      firstEvents: [predecessor.events[0]], violatingEvent: predecessor.events[0],
    });
  });

  test("admissions before the handoff are out of scope, and unrelated grants are ignored", () => {
    for (const notBeforeAt of ["2026-08-19T16:26:54.000Z", Date.parse("2026-08-19T16:26:54.000Z")]) {
      const proof = prove({ provenance: scoped, notBeforeAt });
      assert.deepEqual([proof.status, proof.firstEvents], ["proven_after_commit_by_successor_grant", [scoped.events?.[2]]]);
    }
    // Without a usable start time, the predecessor's earlier admission is in scope.
    for (const notBeforeAt of [undefined, "not a date"]) {
      assert.deepEqual([prove({ provenance: scoped, notBeforeAt }).status, prove({ provenance: scoped, notBeforeAt }).violated], ["proven_before_commit_by_predecessor_grant", true]);
    }
    assert.equal(prove({ provenance: scoped, notBeforeAt: "2026-08-19T16:27:00.000Z" }).status, "unobserved");
  });

  test("a restrictive drain of the successor counts from the time it was prepared", () => {
    const proof = prove({ provenance: viaDescendant, successorGrantLineage: [drain("2026-08-19T16:26:55.000Z")] });
    assert.deepEqual([proof.status, proof.firstEvents, proof.successorGrantLineage], ["proven_after_commit_by_successor_grant", [descendant], [drain("2026-08-19T16:26:55.000Z")]]);
    const early = prove({ provenance: viaDescendant, successorGrantLineage: [drain("2026-08-19T16:26:57.000Z")] });
    assert.deepEqual(early, { proven: false, violated: false, status: "inconclusive_successor_lineage_timing", source: SOURCE, firstEvents: [descendant] });
    // A lineage entry for another root, or with no usable time, is not lineage.
    assert.equal(prove({ provenance: viaDescendant, successorGrantLineage: [drain("2026-08-19T16:26:55.000Z", "another-root")] }).status, "unobserved");
    assert.equal(prove({ provenance: viaDescendant, successorGrantLineage: [drain("not a date")] }).status, "unobserved");
  });

  test("incomplete provenance is inconclusive, never silently proven", () => {
    const lost = (reason: string) => prove({ provenance: { ...summary, complete: false, reason } });
    assert.deepEqual([lost("retention_loss").status, lost("capture_failure").status], ["inconclusive_provenance_loss", "inconclusive_provenance_loss"]);
    assert.equal(lost("invalid_provenance_counters").status, "inconclusive_provenance_unavailable");
    assert.deepEqual(lost("retention_loss"), { proven: false, violated: false, status: "inconclusive_provenance_loss", source: SOURCE, firstEvents: [summary.events[0]] });
    for (const provenance of [null, undefined]) {
      assert.deepEqual(prove({ provenance }), { proven: false, violated: false, status: "inconclusive_provenance_unavailable", source: SOURCE, firstEvents: [] });
    }
    assert.equal(proveAdmissionUsesSuccessorGrant().status, "inconclusive_provenance_unavailable");
    assert.equal(proveAdmissionUsesSuccessorGrant({}).status, "inconclusive_provenance_unavailable");
  });

  test("with no admission in scope there is nothing to prove", () => {
    assert.deepEqual(prove({ successorGrantIds: [] }), { proven: false, violated: false, status: "unobserved", source: SOURCE, firstEvents: [] });
    assert.equal(prove({ successorGrantIds: ["other"] }).status, "unobserved");
    assert.equal(proveAdmissionUsesSuccessorGrant({ provenance: summary }).status, "unobserved");
    assert.deepEqual(prove({ provenance: { complete: true } }), { proven: false, violated: false, status: "unobserved", source: undefined, firstEvents: [] });
  });

  test("reads a saved summary that kept only each replica's first event", () => {
    const saved = prove({ provenance: { complete: true, events: [], firstEventsByReplica: summary.firstEventsByReplica } });
    assert.deepEqual([saved.status, saved.source, saved.firstEvents], ["proven_after_commit_by_successor_grant", undefined, [summary.events[0]]]);
    assert.equal(prove({ provenance: { complete: true, source: "saved", events: null, firstEventsByReplica: null } }).source, "saved");
  });

  test("takes the first in-scope admission of each replica, and skips rows without a grant", () => {
    const elsewhere = { ...summary.events[1], grant: { grantId: "batch-successor" }, port: 9 };
    const proof = prove({ provenance: { ...summary, events: [{ ...summary.events[0], grant: null }, elsewhere] } });
    assert.deepEqual([proof.status, proof.firstEvents], ["proven_after_commit_by_successor_grant", [elsewhere]]);
    const mixed = prove({ provenance: { ...summary, events: [{ grant: "text" }, { grant: { grantId: 5 } }, summary.events[0]] } });
    assert.deepEqual(mixed.firstEvents, [summary.events[0]]);
    // The first admission is the earliest by time, whatever order the events are listed in.
    const later = { ...batchEvent({ sequence: 8, grantId: "batch-successor", admittedAt: "2026-08-19T16:26:58.000Z" }), port: 8104 };
    const untimed = { ...batchEvent({ sequence: 7, grantId: "batch-successor", admittedAt: "not a date" }), port: 8104 };
    assert.deepEqual(prove({ provenance: { ...summary, events: [later, summary.events[0]] } }).firstEvents, [summary.events[0]]);
    assert.deepEqual(prove({ provenance: { ...summary, events: [untimed, later] }, notBeforeAt: "not a date" }).firstEvents, [later]);
  });
});
