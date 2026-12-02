import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ENFORCEABILITY_FRAMING,
  median,
  nonNegative,
  summarizeLatchfloRestorationEpisodes,
  summarizeTyrRestoration,
  summarizeUnlentFloorGauges,
} from "../demo/restoration-evidence-lib.ts";
import type { LatchfloRestorationEpisode, TyrPoolStats } from "../demo/restoration-evidence-lib.ts";

/** One pool's /stats payload as Tyr 0.30.0 reports a borrowed-slot deadline at work. */
const restoration = ({ deadlines = { noisy: 2500 }, released = 26, deadline = 20, manual = 4, cancel = 20, holds = 3 }: {
  deadlines?: Record<string, unknown>; released?: number; deadline?: number; manual?: number; cancel?: number; holds?: number;
} = {}): TyrPoolStats => ({ tyr: { restoration: {
  admissionSlots: { releaseMechanism: "deadline_abandonment", enforceability: "enforced", configuredDeadlinesMs: deadlines, released, releasedByCause: { deadline, manual } },
  upstreamCapacity: { releaseMechanism: "abort_signal", enforceability: "unverified", cancellationRequested: cancel, activeAccountingHolds: holds },
} } });

describe("the framing and the shared arithmetic", () => {
  test("the framing says which resource can be enforced and never restates a cancellation as reclaimed capacity", () => {
    assert.equal(ENFORCEABILITY_FRAMING,
      "Admission slots are Tyr-local and can be taken back from a borrower by an expiring deadline (enforced). " +
      "Upstream token capacity cannot be reclaimed once in flight at the provider: an unlent slice is withheld " +
      "before lending (allocation-enforced), and everything else is a wall-clock objective. " +
      "Tyr reports upstream cancellation as unverified and this benchmark never restates it as reclaimed capacity.");
  });

  test("a count that is not a positive number is zero", () => {
    assert.deepEqual([5, "7", 2.5].map(nonNegative), [5, 7, 2.5]);
    assert.deepEqual([null, undefined, 0, -2, NaN, "x", Infinity, {}].map(nonNegative), [0, 0, 0, 0, 0, 0, 0, 0]);
  });

  test("the median is taken to one decimal place", () => {
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([1, 2, 3, 4]), 2.5);
    assert.equal(median([1200, 800, 2000, 400]), 1000);
    assert.equal(median([0.33, 0.34]), 0.3);
    assert.equal(median([]), null);
  });
});

describe("summarizeTyrRestoration", () => {
  const twoPools = { "sim-deadline@r2": restoration(), "sim-deadline@r1": restoration({ deadlines: { noisy: 2500, premium: 4000 }, released: 4, deadline: 1, manual: 0, cancel: 1, holds: 0 }) };

  test("adds up every pool's counters and keeps the releases apart by cause", () => {
    const summary = summarizeTyrRestoration({ statsByPool: twoPools, tyrVersion: "0.30.0" });
    assert.deepEqual(summary, {
      status: "measured",
      framing: ENFORCEABILITY_FRAMING,
      admissionSlots: {
        releaseMechanism: "deadline_abandonment",
        enforceability: "enforced",
        configuredDeadlinesMs: { "sim-deadline@r2/noisy": 2500, "sim-deadline@r1/noisy": 2500, "sim-deadline@r1/premium": 4000 },
        released: 30,
        releasedByCause: { deadline: 21, manual: 4, unattributed: 5 },
        deadlineShare: 0.7,
      },
      upstreamCapacity: { releaseMechanism: "abort_signal", enforceability: "unverified", cancellationRequested: 21, activeAccountingHolds: 3, reclamation: "unverified" },
      pools: [
        { pool: "sim-deadline@r1", admissionSlotReleaseMechanism: "deadline_abandonment", admissionSlotEnforceability: "enforced", upstreamReleaseMechanism: "abort_signal",
          upstreamEnforceability: "unverified", configuredClasses: ["noisy", "premium"], released: 4, releasedByCause: { deadline: 1, manual: 0 }, cancellationRequested: 1, activeAccountingHolds: 0 },
        { pool: "sim-deadline@r2", admissionSlotReleaseMechanism: "deadline_abandonment", admissionSlotEnforceability: "enforced", upstreamReleaseMechanism: "abort_signal",
          upstreamEnforceability: "unverified", configuredClasses: ["noisy"], released: 26, releasedByCause: { deadline: 20, manual: 4 }, cancellationRequested: 20, activeAccountingHolds: 3 },
      ],
    });
    assert.ok(Object.isFrozen(summary) && Object.isFrozen(summary.admissionSlots) && Object.isFrozen(summary.upstreamCapacity) && Object.isFrozen(summary.pools));
  });

  test("an empty restoration block is a measurement of nothing, not a missing one", () => {
    const summary = summarizeTyrRestoration({ statsByPool: { p: { tyr: { restoration: {} } } }, tyrVersion: "0.30.0" });
    assert.equal(summary.status, "measured");
    assert.deepEqual(summary.admissionSlots, { releaseMechanism: "deadline_abandonment", enforceability: "enforced", configuredDeadlinesMs: {}, released: 0,
      releasedByCause: { deadline: 0, manual: 0, unattributed: 0 }, deadlineShare: null });
    assert.deepEqual(summary.pools, [{ pool: "p", admissionSlotReleaseMechanism: null, admissionSlotEnforceability: null, upstreamReleaseMechanism: null, upstreamEnforceability: null,
      configuredClasses: [], released: 0, releasedByCause: { deadline: 0, manual: 0 }, cancellationRequested: 0, activeAccountingHolds: 0 }]);
  });

  test("reads counters that arrive as text and treats anything else as zero", () => {
    const summary = summarizeTyrRestoration({ statsByPool: { p: { tyr: { restoration: {
      admissionSlots: { configuredDeadlinesMs: { noisy: "1500" }, released: "7", releasedByCause: { deadline: null, manual: -2 } },
      upstreamCapacity: { cancellationRequested: "x", activeAccountingHolds: 2 } } } } } });
    assert.deepEqual(summary.admissionSlots, { releaseMechanism: "deadline_abandonment", enforceability: "enforced", configuredDeadlinesMs: { "p/noisy": 1500 }, released: 7,
      releasedByCause: { deadline: 0, manual: 0, unattributed: 7 }, deadlineShare: 0 });
    assert.deepEqual([summary.upstreamCapacity?.cancellationRequested, summary.upstreamCapacity?.activeAccountingHolds], [0, 2]);
  });

  test("an older Tyr without the block is not instrumented", () => {
    const old = { status: "not-instrumented", framing: ENFORCEABILITY_FRAMING, admissionSlots: null, upstreamCapacity: null, pools: [] };
    assert.deepEqual(summarizeTyrRestoration({ statsByPool: { a: {}, b: null, c: { tyr: {} }, d: undefined, e: { tyr: null } }, tyrVersion: "0.29.9" }), old);
    assert.deepEqual(summarizeTyrRestoration({ tyrVersion: "0.29.0" }), old);
    assert.deepEqual(summarizeTyrRestoration(), old);
  });

  test("a Tyr that should report the block and does not is an error", () => {
    assert.throws(() => summarizeTyrRestoration({ statsByPool: {}, tyrVersion: "0.30.0" }),
      { message: "Tyr 0.30.0 claims borrowed-slot deadline support but no pool exposed tyr.restoration" });
    assert.throws(() => summarizeTyrRestoration({ statsByPool: { a: {} }, tyrVersion: "0.31.0" }),
      { message: "Tyr 0.31.0 claims borrowed-slot deadline support but no pool exposed tyr.restoration" });
  });

  test("refuses a cause split that exceeds the total", () => {
    assert.throws(() => summarizeTyrRestoration({ statsByPool: { p: restoration({ released: 5, deadline: 4, manual: 3 }) } }),
      { message: "Tyr restoration cause split (7) exceeds total slot releases (5)" });
  });
});

describe("summarizeLatchfloRestorationEpisodes", () => {
  const slots = (over = {}) => ({ releaseMechanism: "lease_safe_handoff", enforceability: "objective", sloMs: 15_000, target: 4, unlent: 0, ...over });
  const upstream = (over = {}) => ({ releaseMechanism: "unlent_floor", enforceability: "unlent_floor", sloMs: 15_000, target: 36_000, unlent: 18_000, ...over });
  const episode = (durationMs: unknown, over: LatchfloRestorationEpisode = {}): LatchfloRestorationEpisode =>
    ({ durationMs, resources: { admissionSlots: slots(), upstreamCapacity: upstream() }, resourceSloViolatedAt: {}, ...over });

  test("summarizes each resource and mechanism over the episodes that carry per-resource evidence", () => {
    const summary = summarizeLatchfloRestorationEpisodes({ latchfloVersion: "0.15.0", episodes: [episode(1200), episode(800),
      episode(2000, { resourceSloViolatedAt: { upstreamCapacity: "2026-09-01T00:00:00Z" } }), episode(400, { resourceSloViolatedAt: null }), { durationMs: 5 }, null] });
    assert.deepEqual(summary, { status: "measured", episodes: 4, resources: [
      { resource: "admissionSlots", releaseMechanism: "lease_safe_handoff", enforceability: "objective", sloMs: 15_000, episodes: 4, sloViolations: 0, targetTotal: 16, unlentTotal: 0,
        medianDurationMs: 1000, maxDurationMs: 2000 },
      { resource: "upstreamCapacity", releaseMechanism: "unlent_floor", enforceability: "unlent_floor", sloMs: 15_000, episodes: 4, sloViolations: 1, targetTotal: 144_000, unlentTotal: 72_000,
        medianDurationMs: 1000, maxDurationMs: 2000 },
    ] });
    assert.ok(Object.isFrozen(summary) && Object.isFrozen(summary.resources));
  });

  test("keeps mechanisms apart, takes an episode's resources as they come, and leaves out a duration that is not one", () => {
    const summary = summarizeLatchfloRestorationEpisodes({ episodes: [
      episode(100, { resources: { admissionSlots: slots() } }),
      episode(300, { resources: { upstreamCapacity: upstream({ releaseMechanism: "non_preemptive", enforceability: "objective", unlent: undefined }) } }),
      episode(-5), episode("250"),
    ] });
    assert.deepEqual(summary.resources?.map((row) => [row.resource, row.releaseMechanism, row.episodes, row.targetTotal, row.unlentTotal, row.medianDurationMs, row.maxDurationMs]), [
      ["admissionSlots", "lease_safe_handoff", 3, 12, 0, 175, 250],
      ["upstreamCapacity", "non_preemptive", 1, 36_000, 0, 300, 300],
      ["upstreamCapacity", "unlent_floor", 2, 72_000, 36_000, 250, 250],
    ]);
  });

  test("no episodes is not the same as episodes an older Latchflo could not describe", () => {
    assert.deepEqual(summarizeLatchfloRestorationEpisodes({ episodes: [], latchfloVersion: "0.15.0" }), { status: "no-episodes", episodes: 0, resources: null });
    assert.deepEqual(summarizeLatchfloRestorationEpisodes(), { status: "no-episodes", episodes: 0, resources: null });
    assert.deepEqual(summarizeLatchfloRestorationEpisodes({ episodes: [{ durationMs: 9 }], latchfloVersion: "0.14.0" }), { status: "not-instrumented", episodes: 0, resources: null });
  });

  test("episodes without per-resource evidence from a Latchflo that should give it are an error", () => {
    assert.throws(() => summarizeLatchfloRestorationEpisodes({ episodes: [{ durationMs: 9 }, {}], latchfloVersion: "0.15.0" }),
      { message: "Latchflo 0.15.0 returned 2 restoration episodes without per-resource evidence" });
  });

  test("refuses one mechanism reported with two strengths", () => {
    assert.throws(() => summarizeLatchfloRestorationEpisodes({ episodes: [episode(100), episode(200, { resources: { admissionSlots: slots({ enforceability: "enforced" }) } })] }),
      { message: "Latchflo reported admissionSlots/lease_safe_handoff as both objective and enforced" });
  });
});

describe("summarizeUnlentFloorGauges", () => {
  const gauges = [
    'latchflo_admission_class_unlent_protected_in_flight_tokens{pool="sim-unlent",admission_class="premium"} 4000',
    'latchflo_admission_class_unlent_protected_in_flight_tokens{pool="sim-unlent",admission_class="noisy"} 18000',
    'latchflo_admission_class_unlent_protected_in_flight_tokens{pool="sim-deadline",admission_class="noisy"} 18000',
    'latchflo_admission_class_unlent_protected_concurrent{pool="sim-unlent",admission_class="noisy"} 2',
    'latchflo_capacity_group_member_unlent_token_budget{capacity_group="g1",pool="sim-interactive"} 12000',
    'latchflo_capacity_group_member_unlent_concurrent{capacity_group="g1",pool="sim-interactive"} 3',
    'latchflo_capacity_group_member_unlent_token_budget{pool="sim-batch"} 500',
    "",
  ].join("\n");
  const tokensOnly = gauges.split("\n").filter((line) => !line.includes("concurrent")).join("\n");

  test("reads the unlent floors of every class and member in the scrape", () => {
    const summary = summarizeUnlentFloorGauges({ metricsTexts: [gauges], latchfloVersion: "0.16.0" });
    assert.deepEqual(summary, {
      status: "measured",
      concurrencyStatus: "measured",
      admissionClasses: [
        { pool: "sim-deadline", admissionClass: "noisy", unlentTokens: 18_000, unlentConcurrent: null },
        { pool: "sim-unlent", admissionClass: "noisy", unlentTokens: 18_000, unlentConcurrent: 2 },
        { pool: "sim-unlent", admissionClass: "premium", unlentTokens: 4000, unlentConcurrent: null },
      ],
      capacityGroupMembers: [
        { capacityGroup: "g1", pool: "sim-interactive", unlentTokens: 12_000, unlentConcurrent: 3 },
        { capacityGroup: "unknown", pool: "sim-batch", unlentTokens: 500, unlentConcurrent: null },
      ],
      totalUnlentTokens: 52_500,
      totalUnlentConcurrent: 5,
      concurrentSamples: 2,
    });
    assert.ok(Object.isFrozen(summary) && Object.isFrozen(summary.admissionClasses) && summary.admissionClasses.every((row) => Object.isFrozen(row)));
  });

  test("counts only the pools it is given, so one arm is not credited with another's floor", () => {
    const summary = summarizeUnlentFloorGauges({ metricsTexts: [gauges], latchfloVersion: "0.16.0", pools: ["sim-unlent"] });
    assert.deepEqual([summary.admissionClasses.map((row) => row.admissionClass), summary.capacityGroupMembers, summary.totalUnlentTokens, summary.totalUnlentConcurrent, summary.concurrentSamples],
      [["noisy", "premium"], [], 22_000, 2, 1]);
    assert.equal(summarizeUnlentFloorGauges({ metricsTexts: [gauges], pools: new Set(["sim-interactive"]) }).totalUnlentTokens, 12_000);
    assert.equal(summarizeUnlentFloorGauges({ metricsTexts: [gauges], pools: [] }).status, "not-instrumented");
  });

  test("a later scrape replaces an earlier one's value for the same gauge", () => {
    assert.equal(summarizeUnlentFloorGauges({ metricsTexts: [gauges, gauges.replace("} 4000", "} 4500")], pools: ["sim-unlent"] }).totalUnlentTokens, 22_500);
  });

  test("says whether a missing concurrency floor is not configured or not instrumented", () => {
    const at = (latchfloVersion: string) => summarizeUnlentFloorGauges({ metricsTexts: [tokensOnly], latchfloVersion, pools: ["sim-deadline"] });
    assert.deepEqual([at("0.15.0").status, at("0.15.0").concurrencyStatus, at("0.15.0").totalUnlentTokens, at("0.15.0").concurrentSamples], ["measured", "not-instrumented", 18_000, 0]);
    assert.equal(at("0.16.0").concurrencyStatus, "not-configured");
  });

  test("no gauges at all is judged by what the Latchflo version should expose", () => {
    const none = (latchfloVersion?: string) => { const summary = summarizeUnlentFloorGauges({ metricsTexts: [""], latchfloVersion }); return [summary.status, summary.concurrencyStatus]; };
    assert.deepEqual(none("0.14.0"), ["not-instrumented", "not-instrumented"]);
    assert.deepEqual(none("0.15.0"), ["not-configured", "not-instrumented"]);
    assert.deepEqual(none("0.16.0"), ["not-configured", "not-configured"]);
    assert.deepEqual(summarizeUnlentFloorGauges(), { status: "not-instrumented", concurrencyStatus: "not-instrumented", admissionClasses: [], capacityGroupMembers: [],
      totalUnlentTokens: 0, totalUnlentConcurrent: 0, concurrentSamples: 0 });
  });
});
