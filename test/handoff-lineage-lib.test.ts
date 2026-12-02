import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { correlateHeadroomByGrant, restrictiveGrantLineage, selectRestorationHandoff } from "../demo/handoff-lineage-lib.ts";
import type { CapacityTimelineSample, PoolSnapshot, RestorationObservation } from "../demo/handoff-lineage-lib.ts";
import type { ControllerEvent, HandoffGrant } from "../types/grant-lineage.ts";

/** An ISO time `ms` after the start of the scenario. */
const T = (ms: number) => new Date(Date.parse("2026-08-19T16:00:00.000Z") + ms).toISOString();

function grant(grantId: string, pool: string, instanceId: string, role: string, concurrent: number, tokens: number, fromGrantId?: string): HandoffGrant {
  return { grantId, pool, instanceId, role, ...(fromGrantId === undefined ? {} : { fromGrantId }), limits: { maxConcurrent: concurrent, tokenBudget: { budget: tokens } } };
}

// Handoff h1 stages a batch grant of 6/44,000 and two interactive grants of
// 13/10,000: two slots and 4,000 tokens lent to batch. Later handoffs prepare
// drain successors of those grants, most of them deliberately invalid.
const staged = [
  grant("b1", "sim-batch", "inst-b", "staged", 6, 44_000),
  grant("i1", "sim-interactive", "inst-a", "staged", 13, 10_000),
  grant("i2", "sim-interactive", "inst-c", "staged", 13, 10_000),
];
const events: ControllerEvent[] = [
  { id: 1, type: "capacity_group.handoff_prepared", createdAt: T(0), payload: { handoffId: "h1", grants: staged } },
  { id: 2, type: "capacity_group.handoff_committed", createdAt: T(1_000), payload: { handoffId: "h1", grants: staged } },
  { id: 3, type: "capacity_group.lending_observed", createdAt: T(1_000), payload: {
    lenders: [{ pool: "sim-interactive", released: { maxConcurrent: 2, tokenBudget: 4_000 } }],
    borrowers: [{ pool: "sim-batch", borrowed: { maxConcurrent: 2, tokenBudget: 4_000 } }] } },
  { id: 4, type: "capacity_group.handoff_prepared", createdAt: T(2_000), payload: { handoffId: "h2", grants: [
    grant("b1-d1", "sim-batch", "inst-b", "drain", 3, 30_000, "b1"),
    grant("b2", "sim-batch", "inst-b", "staged", 4, 40_000),
    grant("i1-d1", "sim-interactive", "inst-a", "drain", 12, 9_000, "i1"),
    grant("i3", "sim-interactive", "inst-a", "staged", 14, 12_000)] } },
  { id: 5, type: "capacity_group.handoff_prepared", createdAt: T(3_000), payload: { handoffId: "h3", grants: [
    grant("b1-d2", "sim-batch", "inst-b", "drain", 2, 20_000, "b1-d1"),
    // None of these is a restrictive drain of b1 by the same owner.
    grant("b1-up", "sim-batch", "inst-b", "drain", 9, 20_000, "b1"),
    grant("b1-moved", "sim-batch", "inst-z", "drain", 1, 1_000, "b1"),
    grant("b1-otherpool", "sim-interactive", "inst-b", "drain", 1, 1_000, "b1"),
    grant("b1-staged", "sim-batch", "inst-b", "staged", 1, 1_000, "b1"),
    grant("orphan", "sim-batch", "inst-b", "drain", 1, 1_000, "missing"),
    grant("loop-a", "sim-batch", "inst-b", "drain", 1, 1_000, "loop-b"),
    grant("loop-b", "sim-batch", "inst-b", "drain", 1, 1_000, "loop-a"),
    { grantId: "bare", fromGrantId: "b1", role: "drain", pool: "sim-batch", instanceId: "inst-b" }] } },
  { id: 6, type: "capacity_group.handoff_prepared", createdAt: T(3_500), payload: { handoffId: "h4", grants: [
    grant("dup", "sim-batch", "inst-b", "drain", 1, 1_000, "b1"), grant("dup", "sim-batch", "inst-b", "drain", 1, 1_000, "b1")] } },
  { id: 7, type: "capacity_group.handoff_committed", createdAt: T(4_000), payload: { handoffId: "h2" } },
  { id: 8, type: "capacity_group.rebalanced", createdAt: T(5_000), payload: { handoffId: null, grants: null } },
  { id: 9, type: "other", createdAt: "not a date", payload: null },
];
const [prepared1, , lending, prepared2, prepared3] = events;

const b1Lineage = [
  { grantId: "b1-d1", rootGrantId: "b1", notBeforeAt: T(2_000) },
  { grantId: "b1-d2", rootGrantId: "b1", notBeforeAt: T(3_000) },
];

describe("restrictiveGrantLineage", () => {
  const COMMITTED = T(1_000);
  const lineage = (rootEntries: HandoffGrant[], committedAt: string | null | undefined, from = events) =>
    restrictiveGrantLineage({ rootEntries, events: from, committedAt });

  test("resolves a chain of restrictive drains back to the staged grant", () => {
    assert.deepEqual(lineage([staged[0]], COMMITTED), b1Lineage);
    assert.deepEqual(lineage([staged[1]], COMMITTED), [{ grantId: "i1-d1", rootGrantId: "i1", notBeforeAt: T(2_000) }]);
    assert.deepEqual(lineage(staged, COMMITTED), [b1Lineage[0], { grantId: "i1-d1", rootGrantId: "i1", notBeforeAt: T(2_000) }, b1Lineage[1]]);
  });

  test("a drain prepared before the commit does not count, nor does anything built on it", () => {
    assert.deepEqual(lineage([staged[0]], T(2_500)), []);
    assert.deepEqual(lineage([staged[0]], T(-1)), b1Lineage);
  });

  test("without a commit time, roots or events there is no lineage", () => {
    for (const committedAt of [null, undefined, "not a date"]) assert.deepEqual(lineage([staged[0]], committedAt), []);
    assert.deepEqual(lineage([], COMMITTED), []);
    assert.deepEqual(lineage([staged[0]], COMMITTED, []), []);
  });

  test("a root whose limits are not usable has no successors", () => {
    assert.deepEqual(lineage([{ ...staged[0], limits: null }], COMMITTED), []);
    assert.deepEqual(lineage([{ ...staged[0], limits: { maxConcurrent: -1, tokenBudget: { budget: 5 } } }], COMMITTED), []);
    assert.deepEqual(lineage([{ pool: "sim-batch", instanceId: "inst-b", limits: { maxConcurrent: 9, tokenBudget: { budget: 90_000 } } }], COMMITTED), []);
  });
});

describe("selectRestorationHandoff", () => {
  const candidates = [prepared1, prepared2, prepared3];
  const observation = (ids: (string | null)[], at = T(2_500)): RestorationObservation =>
    ({ firstObservedAt: at, batch: { grants: ids.map((grantId) => (grantId === null ? null : { grantId })) } });
  const select = (observed: RestorationObservation | null | undefined, options: { batchPool?: string; events?: ControllerEvent[] } = {}, pending: (ControllerEvent | null)[] = []) => {
    const selection = selectRestorationHandoff(candidates, pending, observed, { events, ...options });
    return [selection.status, selection.event?.id ?? null, selection.grantIds];
  };

  test("the restored batch grant names the handoff that issued it", () => {
    const selection = selectRestorationHandoff(candidates, [], observation(["b1"]), { events });
    assert.deepEqual(selection, { event: prepared1, source: "restoration_batch_grant_lineage", status: "matched", grantIds: ["b1"] });
    assert.deepEqual(select(observation(["b2"])), ["matched", 4, ["b2"]]);
    assert.deepEqual(select(observation(["b1", null, ""])), ["matched", 1, ["b1"]]);
    assert.deepEqual(select(observation(["i1"]), { batchPool: "sim-interactive" }), ["matched", 1, ["i1"]]);
    // The staged grant itself needs no events to be recognized.
    assert.deepEqual(select(observation(["b1"]), { events: [] }), ["matched", 1, ["b1"]]);
    const defaults = selectRestorationHandoff(candidates, [], observation(["b1"]));
    assert.deepEqual([defaults.status, defaults.event], ["matched", prepared1]);
  });

  test("a drain successor counts for its root from the moment it was prepared", () => {
    assert.deepEqual(select(observation(["b1-d1"])), ["matched", 1, ["b1-d1"]]);
    assert.deepEqual(select(observation(["b1-d2"], T(3_200))), ["matched", 1, ["b1-d2"]]);
    assert.deepEqual(select(observation(["b1-d1"], T(1_500))), ["missing_origin", null, ["b1-d1"]]);
  });

  test("grant ids that no single handoff issued have no origin, and are never guessed by time", () => {
    assert.deepEqual(select(observation(["unknown"])), ["missing_origin", null, ["unknown"]]);
    assert.deepEqual(select(observation(["b1", "b2"])), ["missing_origin", null, ["b1", "b2"]]);
    assert.deepEqual(select(observation(["b1"], "not a date")), ["missing_origin", null, ["b1"]]);
    assert.deepEqual(select(observation(["b1"]), { batchPool: "sim-interactive" }), ["missing_origin", null, ["b1"]]);
    assert.deepEqual(selectRestorationHandoff([], [], observation(["b1"])),
      { event: null, source: "restoration_batch_grant_lineage", status: "missing_origin", grantIds: ["b1"] });
  });

  test("older evidence without grant ids falls back to the latest handoff prepared by then", () => {
    const selection = selectRestorationHandoff(candidates, [], observation([]), { events });
    assert.deepEqual(selection, { event: prepared2, source: "legacy_restoration_time", status: "grant_lineage_unavailable", grantIds: [] });
    assert.deepEqual(select(observation([], T(2_100))), ["grant_lineage_unavailable", 4, []]);
    // With no usable time, or none prepared by then, every candidate is in play.
    for (const observed of [observation([], T(-5)), observation([], "not a date"), null, undefined, {}]) {
      assert.deepEqual(select(observed), ["grant_lineage_unavailable", 5, []]);
    }
  });

  test("the fallback prefers a handoff that is still pending", () => {
    assert.deepEqual(select(observation([]), {}, [prepared1]), ["grant_lineage_unavailable", 1, []]);
    assert.deepEqual(select(observation([]), {}, [null, { type: "x", payload: { handoffId: "h2" } }, { type: "x", payload: null }]), ["grant_lineage_unavailable", 4, []]);
    // A pending handoff that was not prepared by then is not in play.
    assert.deepEqual(select(observation([], T(500)), {}, [prepared2]), ["grant_lineage_unavailable", 1, []]);
  });
});

describe("correlateHeadroomByGrant", () => {
  const guarantees = { interactiveConcurrent: 28, interactiveTokens: 24_000, batchConcurrent: 4, batchTokens: 40_000 };
  const snapshot = (ids: string[], maxConcurrent: number, tokenBudget: number): PoolSnapshot =>
    ({ grants: ids.map((grantId) => ({ grantId })), maxConcurrent, tokenBudget });
  const batch = snapshot(["b1"], 6, 44_000);
  const timeline: CapacityTimelineSample[] = [
    { observedAt: T(500), interactive: snapshot(["i1", "i2"], 26, 20_000), batch },
    { observedAt: T(1_500), interactive: snapshot(["i1", "i2"], 25, 20_000), batch },
    { observedAt: T(2_500), interactive: snapshot(["i1-d1", "i2"], 25, 19_000), batch },
    { observedAt: T(2_600), interactive: snapshot(["i1", "i2"], 26, 20_000), batch },
  ];
  type Inputs = Parameters<typeof correlateHeadroomByGrant<CapacityTimelineSample>>[0];
  const correlate = (overrides: Partial<Inputs> = {}) =>
    correlateHeadroomByGrant({ event: lending, events, timeline, batchPool: "sim-batch", guarantees, withinRun: () => true, ...overrides });

  test("matches the loan to the first sample that shows its grants applied", () => {
    // The 500 ms sample is before the event and the 1,500 ms one reports 25 slots for grants worth 26.
    // At 2,500 ms the lender's first grant has drained to 12/9,000, and the snapshot agrees.
    assert.deepEqual(correlate(), {
      controllerEventId: 3,
      controllerObservedAt: T(1_000),
      authorityEventId: 2,
      handoffId: "h1",
      source: "latchflo.grant_lineage+tyr.stats.applied_limits",
      firstObservedAt: T(2_500),
      interactive: timeline[2].interactive,
      batch,
    });
    const reordered = { observedAt: T(1_500), interactive: snapshot(["i2", "i1"], 26, 20_000), batch };
    assert.equal(correlate({ timeline: [reordered] })?.firstObservedAt, T(1_500));
    assert.equal(correlate({ timeline: [null, { observedAt: "not a date" }, { observedAt: T(1_500) }, { observedAt: T(1_600), interactive: null, batch: null }, timeline[1], timeline[3]].flatMap((sample) => sample ? [sample] : []) })?.firstObservedAt, T(2_600));
  });

  test("orders events by id, whether the ids are numbers or text", () => {
    const textual = events.map((event) => ({ ...event, id: String(event.id) }));
    const correlation = correlate({ event: { ...lending, id: "3" }, events: textual });
    assert.deepEqual([correlation?.controllerEventId, correlation?.authorityEventId], ["3", "2"]);
  });

  test("only a sample inside the run and after the event counts", () => {
    assert.equal(correlate({ withinRun: () => false }), null);
    assert.equal(correlate({ withinRun: (at) => at > Date.parse(T(2_000)) })?.firstObservedAt, T(2_500));
    assert.equal(correlate({ timeline: [] }), null);
    assert.equal(correlate({ timeline: timeline.slice(0, 1) }), null);
  });

  test("the sampled grants must be the loan's own, or restrictive drains of the lender's", () => {
    const sample = (interactive: PoolSnapshot, at = T(2_500), batchSnapshot = batch) => correlate({ timeline: [{ observedAt: at, interactive, batch: batchSnapshot }] });
    assert.equal(sample(snapshot(["i1", "i1"], 26, 20_000)), null);
    assert.equal(sample({ ...snapshot(["i1", "i2"], 26, 20_000), grants: null }), null);
    // The drain was prepared at 2,000 ms, so a sample before that cannot rely on it.
    assert.equal(sample(snapshot(["i1-d1", "i2"], 25, 19_000), T(1_900)), null);
    // A borrower's grant may not be replaced by a drain.
    assert.equal(sample(snapshot(["i1", "i2"], 26, 20_000), T(2_500), snapshot(["b1-d1"], 3, 30_000)), null);
  });

  test("the controller's own figures must agree with the grants that issued the loan", () => {
    assert.equal(correlate({ guarantees: { ...guarantees, interactiveConcurrent: 27 } }), null);
    assert.equal(correlate({ guarantees: { ...guarantees, batchTokens: NaN } }), null);
    assert.equal(correlate({ batchPool: "other" }), null);
    assert.equal(correlate({ event: { ...lending, payload: { lenders: [], borrowers: lending.payload?.borrowers } } }), null);
    assert.equal(correlate({ event: { ...lending, payload: null } }), null);
  });

  test("without an authority event before it, a lending event correlates with nothing", () => {
    assert.equal(correlate({ events: events.slice(2) }), null);
    assert.equal(correlate({ event: { ...lending, id: 1 } }), null);
    assert.equal(correlate({ event: { ...lending, createdAt: null } }), null);
    assert.equal(correlate({ event: { ...lending, createdAt: T(500) } }), null);
  });
});
