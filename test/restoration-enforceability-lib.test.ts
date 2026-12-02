import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  aggregateRestorationLadder,
  restorationEnforceabilityVerdict,
  summarizeBorrowedDeadlineCost,
} from "../demo/restoration-enforceability-lib.ts";
import type { RestorationClaim, ShedRequest } from "../demo/restoration-enforceability-lib.ts";
import {
  ENFORCEABILITY_FRAMING,
  summarizeLatchfloRestorationEpisodes,
  summarizeTyrRestoration,
  summarizeUnlentFloorGauges,
} from "../demo/restoration-evidence-lib.ts";
import type { TyrPoolStats } from "../demo/restoration-evidence-lib.ts";

const snapshot = (over: ShedRequest = {}): ShedRequest =>
  ({ admissionClass: "noisy", deadlineMs: 2500, localSlotReleased: true, upstreamReclamation: "unverified", outcome: "stream_destroyed", ...over });
/** A load summary in which 26 of 60 batch requests lost a borrowed slot. */
const loadSummary = { classes: { interactive: { success: 40, logical: 40 }, batch: { success: 30, logical: 60, borrowedDeadlineAbandoned: 26,
  borrowedDeadlineSnapshots: [...Array.from({ length: 20 }, () => snapshot()), ...Array.from({ length: 5 }, () => snapshot({ outcome: "gateway_timeout" })),
    snapshot({ outcome: undefined, deadlineMs: 1500, admissionClass: "premium" })] } } };

const pool = (deadlines: Record<string, unknown>, released: number, deadline: number, manual: number): TyrPoolStats => ({ tyr: { restoration: {
  admissionSlots: { releaseMechanism: "deadline_abandonment", enforceability: "enforced", configuredDeadlinesMs: deadlines, released, releasedByCause: { deadline, manual } },
  upstreamCapacity: { releaseMechanism: "abort_signal", enforceability: "unverified", cancellationRequested: deadline, activeAccountingHolds: 0 } } } });
const tyrMeasured = summarizeTyrRestoration({ statsByPool: { r1: pool({ noisy: 2500 }, 4, 1, 0), r2: pool({ noisy: 2500 }, 26, 20, 4) }, tyrVersion: "0.30.0" });
const tyrNoDeadlines = summarizeTyrRestoration({ statsByPool: { p: pool({}, 0, 0, 0) }, tyrVersion: "0.30.0" });
const tyrOld = summarizeTyrRestoration({ statsByPool: {}, tyrVersion: "0.29.0" });
const resources = { admissionSlots: { releaseMechanism: "lease_safe_handoff", enforceability: "objective", sloMs: 15_000, target: 4 },
  upstreamCapacity: { releaseMechanism: "unlent_floor", enforceability: "unlent_floor", sloMs: 15_000, target: 36_000, unlent: 18_000 } };
const episodesMeasured = summarizeLatchfloRestorationEpisodes({ episodes: [{ durationMs: 1200, resources }, { durationMs: 800, resources }], latchfloVersion: "0.15.0" });
const episodesNone = summarizeLatchfloRestorationEpisodes({ episodes: [], latchfloVersion: "0.15.0" });
const gaugesUnlent = summarizeUnlentFloorGauges({ latchfloVersion: "0.16.0", pools: ["sim-unlent"], metricsTexts: [
  'latchflo_admission_class_unlent_protected_in_flight_tokens{pool="sim-unlent",admission_class="premium"} 4000\n' +
  'latchflo_admission_class_unlent_protected_in_flight_tokens{pool="sim-unlent",admission_class="noisy"} 18000\n'] });
const gaugesNone = summarizeUnlentFloorGauges({ metricsTexts: [""], latchfloVersion: "0.16.0" });
const cost = summarizeBorrowedDeadlineCost(loadSummary);
const noCost = summarizeBorrowedDeadlineCost({ classes: { batch: { logical: 60 } } });
const claim = (upstream: "unlent_floor" | "objective"): RestorationClaim => ({
  contract: { upstreamCapacity: { releaseMechanism: upstream === "unlent_floor" ? "unlent_floor" : "non_preemptive" } },
  enforceability: { admissionSlots: "objective", upstreamCapacity: upstream },
});
const deadlineArm = { arm: "deadline", restorationClaim: claim("unlent_floor"), tyrRestoration: tyrMeasured, latchfloEpisodes: episodesMeasured, unlentGauges: gaugesUnlent, deadlineCost: cost };
const unlentArm = { arm: "unlent", restorationClaim: claim("unlent_floor"), tyrRestoration: tyrNoDeadlines, latchfloEpisodes: episodesMeasured, unlentGauges: gaugesUnlent, deadlineCost: noCost };
const objectiveArm = { arm: "adaptive", restorationClaim: claim("objective"), tyrRestoration: tyrOld, latchfloEpisodes: episodesMeasured, unlentGauges: gaugesNone, deadlineCost: noCost };

describe("summarizeBorrowedDeadlineCost", () => {
  test("counts the requests the client lost, by class and by what the caller saw", () => {
    assert.deepEqual(cost, {
      abandoned: 26,
      abandonedRate: 0.26,
      perClass: [{ workload: "batch", abandoned: 26, success: 30, logical: 60 }, { workload: "interactive", abandoned: 0, success: 40, logical: 40 }],
      byOutcome: { gateway_timeout: 5, stream_destroyed: 20, unattributed: 1 },
      silentTruncationRate: 0.7692,
      observedDeadlinesMs: [1500, 2500],
      admissionClasses: ["noisy", "premium"],
      localSlotReleasedAlways: true,
      upstreamReclamation: "unverified",
    });
    assert.ok(Object.isFrozen(cost) && Object.isFrozen(cost.perClass) && Object.isFrozen(cost.byOutcome));
  });

  test("a summary without shed requests costs nothing", () => {
    const nothing = { abandoned: 0, abandonedRate: null, perClass: [], byOutcome: { gateway_timeout: 0, stream_destroyed: 0, unattributed: 0 }, silentTruncationRate: null,
      observedDeadlinesMs: [], admissionClasses: [], localSlotReleasedAlways: true, upstreamReclamation: "unverified" };
    assert.deepEqual(summarizeBorrowedDeadlineCost(null), nothing);
    assert.deepEqual(summarizeBorrowedDeadlineCost(undefined), nothing);
    assert.deepEqual(summarizeBorrowedDeadlineCost({ classes: null }), nothing);
    assert.deepEqual(summarizeBorrowedDeadlineCost({ classes: { batch: { logical: 4, borrowedDeadlineAbandoned: 0, borrowedDeadlineSnapshots: [] } } }),
      { ...nothing, abandonedRate: 0, perClass: [{ workload: "batch", abandoned: 0, success: 0, logical: 4 }] });
  });

  test("reports a slot that was not released, and an outcome it does not know, as they are", () => {
    const result = summarizeBorrowedDeadlineCost({ classes: { batch: { logical: 0, borrowedDeadlineAbandoned: 2, borrowedDeadlineSnapshots: [
      snapshot({ localSlotReleased: null, upstreamReclamation: null, deadlineMs: null }), snapshot({ localSlotReleased: false, outcome: "new_outcome" })] } } });
    assert.deepEqual([result.abandonedRate, result.byOutcome, result.silentTruncationRate, result.observedDeadlinesMs, result.localSlotReleasedAlways],
      [null, { gateway_timeout: 0, stream_destroyed: 1, unattributed: 0, new_outcome: 1 }, 0.5, [2500], false]);
  });

  test("refuses a snapshot that claims reclaimed upstream capacity", () => {
    assert.throws(() => summarizeBorrowedDeadlineCost({ classes: { batch: { borrowedDeadlineSnapshots: [snapshot({ upstreamReclamation: "reclaimed" })] } } }),
      { message: 'borrowed-deadline response claimed upstream reclamation "reclaimed"; only "unverified" is a supported claim' });
  });
});

describe("restorationEnforceabilityVerdict", () => {
  test("a configured Tyr deadline makes admission slots enforced, and the bill is the requests shed", () => {
    const verdict = restorationEnforceabilityVerdict(deadlineArm);
    assert.deepEqual(verdict, {
      arm: "deadline",
      framing: ENFORCEABILITY_FRAMING,
      admissionSlots: { configuredEnforceability: "objective", effectiveEnforceability: "enforced", releaseMechanism: "deadline_abandonment", observed: true, deadlinesReleased: 21, requestsShed: 26 },
      upstreamCapacity: { configuredEnforceability: "unlent_floor", effectiveEnforceability: "unlent_floor", releaseMechanism: "unlent_floor", unlentTokens: 22_000, observed: true, reclamation: "not-claimed" },
      cost: { requestsShed: 26, shedRate: 0.26, tokensWithheldFromBorrowing: 22_000, controllerReportedDeadlineReleases: 21, clientAttributionGap: -5 },
    });
    assert.ok(Object.isFrozen(verdict) && Object.isFrozen(verdict.admissionSlots) && Object.isFrozen(verdict.upstreamCapacity) && Object.isFrozen(verdict.cost));
  });

  test("an unlent floor is allocation-enforced and is paid for in withheld tokens", () => {
    const verdict = restorationEnforceabilityVerdict(unlentArm);
    assert.deepEqual(verdict.admissionSlots, { configuredEnforceability: "objective", effectiveEnforceability: "objective", releaseMechanism: "lease_safe_handoff", observed: true, deadlinesReleased: 0, requestsShed: 0 });
    assert.deepEqual(verdict.upstreamCapacity, { configuredEnforceability: "unlent_floor", effectiveEnforceability: "unlent_floor", releaseMechanism: "unlent_floor", unlentTokens: 22_000, observed: true, reclamation: "not-claimed" });
    assert.deepEqual(verdict.cost, { requestsShed: 0, shedRate: 0, tokensWithheldFromBorrowing: 22_000, controllerReportedDeadlineReleases: 0, clientAttributionGap: 0 });
  });

  test("a wall-clock objective stays an objective, observed only when an episode exercised it", () => {
    const verdict = restorationEnforceabilityVerdict(objectiveArm);
    assert.deepEqual(verdict.upstreamCapacity, { configuredEnforceability: "objective", effectiveEnforceability: "objective", releaseMechanism: "non_preemptive", unlentTokens: 0, observed: true, reclamation: "not-claimed" });
    assert.deepEqual(verdict.cost, { requestsShed: 0, shedRate: 0, tokensWithheldFromBorrowing: 0, controllerReportedDeadlineReleases: 0, clientAttributionGap: 0 });
    const unexercised = restorationEnforceabilityVerdict({ ...objectiveArm, latchfloEpisodes: episodesNone });
    assert.deepEqual([unexercised.admissionSlots.observed, unexercised.upstreamCapacity.observed], [false, false]);
  });

  test("an arm with no lending claims nothing", () => {
    const nothing = { arm: null, framing: ENFORCEABILITY_FRAMING,
      admissionSlots: { configuredEnforceability: null, effectiveEnforceability: null, releaseMechanism: "lease_safe_handoff", observed: false, deadlinesReleased: 0, requestsShed: 0 },
      upstreamCapacity: { configuredEnforceability: null, effectiveEnforceability: null, releaseMechanism: null, unlentTokens: 0, observed: false, reclamation: "not-claimed" },
      cost: { requestsShed: 0, shedRate: null, tokensWithheldFromBorrowing: 0, controllerReportedDeadlineReleases: 0, clientAttributionGap: 0 } };
    assert.deepEqual(restorationEnforceabilityVerdict({}), nothing);
    assert.deepEqual(restorationEnforceabilityVerdict({ arm: "static", restorationClaim: null, tyrRestoration: null, latchfloEpisodes: null, unlentGauges: null, deadlineCost: null }), { ...nothing, arm: "static" });
  });

  test("refuses requests shed to a deadline that no pool configures", () => {
    assert.throws(() => restorationEnforceabilityVerdict({ restorationClaim: claim("objective"), tyrRestoration: tyrOld, deadlineCost: cost }),
      { message: "arm (unnamed) shed 26 requests to a borrowed-slot deadline but no pool in its Tyr stats configures one; the summary and the stats disagree" });
    assert.throws(() => restorationEnforceabilityVerdict({ arm: "x", restorationClaim: claim("objective"), tyrRestoration: tyrNoDeadlines, deadlineCost: cost }),
      { message: "arm x shed 26 requests to a borrowed-slot deadline but no pool in its Tyr stats configures one; the summary and the stats disagree" });
  });

  test("refuses unlent tokens on an arm that was not configured to withhold any", () => {
    assert.throws(() => restorationEnforceabilityVerdict({ arm: "x", restorationClaim: claim("objective"), unlentGauges: gaugesUnlent }),
      { message: "arm x is configured as objective but was given 22000 unlent tokens; scope the gauges to this arm's pools" });
    assert.throws(() => restorationEnforceabilityVerdict({ restorationClaim: { enforceability: { admissionSlots: "objective" } }, unlentGauges: gaugesUnlent }),
      { message: "arm (unnamed) is configured as non-lending but was given 22000 unlent tokens; scope the gauges to this arm's pools" });
  });
});

describe("aggregateRestorationLadder", () => {
  const deadline = restorationEnforceabilityVerdict(deadlineArm), unlent = restorationEnforceabilityVerdict(unlentArm);

  test("counts seeds per arm and averages only the bills", () => {
    const ladder = aggregateRestorationLadder([
      { restorationLadder: { deadline: { pool: "sim-deadline", verdict: deadline, deadlineCost: cost }, unlent: { pool: "sim-unlent", verdict: unlent, deadlineCost: noCost } } },
      { restorationLadder: { deadline: { pool: "sim-deadline", verdict: deadline, deadlineCost: { silentTruncationRate: 0.5 } }, unlent: { pool: "sim-unlent", verdict: unlent, deadlineCost: noCost } } },
      { restorationLadder: { unlent: { pool: "sim-unlent", verdict: unlent, deadlineCost: null }, deadline: undefined } },
      {},
      null,
    ]);
    assert.deepEqual(ladder, { framing: ENFORCEABILITY_FRAMING, arms: {
      deadline: { seeds: 2, pool: "sim-deadline", admissionSlotEnforceability: "enforced", upstreamEnforceability: "unlent_floor", seedsWithSlotDeadlineObserved: 2,
        seedsWithUnlentTokensObserved: 2, requestsShedTotal: 52, requestsShedMedian: 26, tokensWithheldFromBorrowing: 22_000, silentTruncationRateMedian: 0.6, upstreamReclamation: "not-claimed" },
      unlent: { seeds: 3, pool: "sim-unlent", admissionSlotEnforceability: "objective", upstreamEnforceability: "unlent_floor", seedsWithSlotDeadlineObserved: 3,
        seedsWithUnlentTokensObserved: 3, requestsShedTotal: 0, requestsShedMedian: 0, tokensWithheldFromBorrowing: 22_000, silentTruncationRateMedian: null, upstreamReclamation: "not-claimed" },
    } });
    assert.ok(ladder !== null && Object.isFrozen(ladder) && Object.isFrozen(ladder.arms) && Object.isFrozen(ladder.arms.deadline));
  });

  test("a sweep without a ladder has none", () => {
    assert.equal(aggregateRestorationLadder([]), null);
    assert.equal(aggregateRestorationLadder([{}, null, undefined]), null);
    assert.deepEqual(aggregateRestorationLadder([{ restorationLadder: {} }]), { framing: ENFORCEABILITY_FRAMING, arms: {} });
  });

  test("refuses an arm whose enforceability changed between seeds", () => {
    assert.throws(() => aggregateRestorationLadder([{ restorationLadder: { a: { pool: "p", verdict: deadline } } }, { restorationLadder: { a: { pool: "p", verdict: unlent } } }]),
      { message: "arm a reported different admission-slot enforceability across seeds: enforced, objective" });
  });
});
