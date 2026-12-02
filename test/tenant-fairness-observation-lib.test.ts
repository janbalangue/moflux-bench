import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { LATCHFLO_VERSION, TYR_VERSION } from "../demo/env-lib.ts";
import { summarizeLatchfloRestorationEpisodes, summarizeUnlentFloorGauges } from "../demo/restoration-evidence-lib.ts";
import { summarizeAdaptiveClassHandoff, summarizeAdaptiveLendingSamples } from "../demo/tenant-fairness-evidence-lib.ts";
import { tenantFleet } from "../demo/tenant-fairness-fleet-lib.ts";
import { compactAdaptiveStatus, tenantObservation } from "../demo/tenant-fairness-observation-lib.ts";
import type { TenantObservationOptions } from "../demo/tenant-fairness-observation-lib.ts";
import type { ControllerEvent, HandoffGrant } from "../types/grant-lineage.ts";
import {
  ADMIN_TOKEN, demandStatus, episode, ladderArmSummary, ladderPoolStats, ladderRowOf, lentLimits, poolStats, replicaLimits, standInFleet, UNLENT_METRICS,
} from "./tenant-fairness-support.ts";
import type { FleetStandIn } from "./tenant-fairness-support.ts";

// Every expected value, message and request here was recorded from the code as it stood in the JavaScript tenant-fairness script at v0.54.0.
// The stand-ins are on ports of their own, so the addresses in a message are theirs where the script's were fixed.

const floor = (protectedConcurrent: number, protectedInFlightTokens: number) => ({ protectedConcurrent, protectedInFlightTokens });
const LENT_APPLIED = {
  premium: { protectedConcurrent: 0, maxConcurrent: 8, protectedInFlightTokens: 0, maxInFlightTokens: 64_000 },
  noisy: { protectedConcurrent: 0, maxConcurrent: 24, protectedInFlightTokens: 0, maxInFlightTokens: 64_000 },
};
const RESTORED_APPLIED = {
  premium: { protectedConcurrent: 4, maxConcurrent: 8, protectedInFlightTokens: 8000, maxInFlightTokens: 64_000 },
  noisy: { protectedConcurrent: 4, maxConcurrent: 24, protectedInFlightTokens: 36_000, maxInFlightTokens: 64_000 },
};
const PREMIUM_KEPT = { admissionClass: "premium", demand: { state: "idle", inFlight: 0, recentAdmissions: 0, recentRejections: 0 }, nominal: floor(4, 8000), active: floor(0, 0), released: floor(4, 8000), restorationPending: false };
const LENT_KEPT = {
  pool: "sim-adaptive", enabled: true, floorRestorationDeadline: null,
  classes: [
    { admissionClass: "noisy", demand: { state: "idle", inFlight: 0, recentAdmissions: 0, recentRejections: 0 }, nominal: floor(4, 36_000), active: floor(0, 0), released: floor(4, 36_000), restorationPending: false },
    PREMIUM_KEPT,
  ],
};

/** The watch as the runner builds it, at the stand-ins, on an arm of 300 ms that is sampled every 20 ms and followed for 150 ms more. */
function watchOf(stand: FleetStandIn, change: Partial<TenantObservationOptions> = {}) {
  const { readTyrStats } = tenantFleet({
    latchfloUrl: stand.latchfloUrl, tyrPorts: stand.tyrPorts, tyrServices: [], operatorToken: () => "operator-token", compose: () => {}, enrollmentTtlMs: 3000, steadyTtlMs: 240_000,
  });
  return tenantObservation({
    latchfloUrl: stand.latchfloUrl, readTyrStats, durationMs: 300, adaptive: { observeIntervalMs: 20, postRunObserveMs: 150, restorationObserveTimeoutMs: 2000 }, ...change,
  });
}
/** Puts the adaptive pool in a phase: what Latchflo reports of it, and what every replica has applied. */
function phase(stand: FleetStandIn, name: "lent" | "pending" | "restored") {
  stand.answers.status = demandStatus(name);
  stand.answers.tyrPools = () => ({
    "sim-shared": poolStats(),
    "sim-ceilings": poolStats(replicaLimits("ceilings")),
    "sim-protected": poolStats(replicaLimits("protected")),
    "sim-adaptive": poolStats(name === "restored" ? replicaLimits("adaptive") : lentLimits()),
  });
}
const message = async (run: () => Promise<unknown>): Promise<string> => {
  try { await run(); } catch (error) { assert.ok(error instanceof Error); return error.message; }
  return assert.fail("expected a rejection");
};
const REBALANCE = "latchflo POST /v1/pools/sim-adaptive/rebalance";
const DEMAND = "latchflo GET /v1/admission-class-demand?pool=sim-adaptive";

describe("compactAdaptiveStatus", () => {
  test("keeps the pool, whether lending is on, the deadline, and each class's demand and floors", () => {
    assert.deepEqual(compactAdaptiveStatus(demandStatus("lent")), LENT_KEPT);
    assert.deepEqual(compactAdaptiveStatus(demandStatus("pending")), {
      pool: "sim-adaptive", enabled: true, floorRestorationDeadline: "2026-12-01T00:04:00.000Z",
      classes: [
        { admissionClass: "noisy", demand: { state: "demanding", inFlight: 3, recentAdmissions: 5, recentRejections: 2 }, nominal: floor(4, 36_000), active: floor(0, 0), released: floor(0, 0), restorationPending: true },
        PREMIUM_KEPT,
      ],
    });
  });

  test("what a status leaves out reads as off, unknown or zero, and a count is read as a number", () => {
    const absent = { admissionClass: "", demand: { state: "unknown", inFlight: 0, recentAdmissions: 0, recentRejections: 0 }, nominal: floor(0, 0), active: floor(0, 0), released: floor(0, 0), restorationPending: false };
    assert.deepEqual(compactAdaptiveStatus({}), { pool: "sim-adaptive", enabled: false, floorRestorationDeadline: null, classes: [] });
    assert.deepEqual(compactAdaptiveStatus({ pool: "p", enabled: "yes", classes: [null, undefined, {}, { demand: null, nominal: null, restorationPending: "true" }] }),
      { pool: "p", enabled: false, floorRestorationDeadline: null, classes: [absent, absent, absent, absent] });
    assert.deepEqual(compactAdaptiveStatus({ classes: [{ admissionClass: "noisy", demand: { state: "idle", inFlight: "3" }, released: { protectedConcurrent: "4" } }] })?.classes, [
      { ...absent, admissionClass: "noisy", demand: { state: "idle", inFlight: 3, recentAdmissions: 0, recentRejections: 0 }, released: floor(4, 0) },
    ]);
  });

  test("no status is null", () => {
    assert.equal(compactAdaptiveStatus(null), null);
    assert.equal(compactAdaptiveStatus(undefined), null);
  });
});

describe("tenantObservation", () => {
  describe("readAdaptiveLendingSample", () => {
    test("is Latchflo's demand status, cut down, beside the class limits the replicas add up to, at its offset from the start", async (t) => {
      const stand = await standInFleet(t);
      const before = Date.now();
      const sample = await watchOf(stand).readAdaptiveLendingSample(ADMIN_TOKEN, before - 1000);
      assert.deepEqual({ ...sample, offsetMs: 0, observedAtMs: 0 }, { offsetMs: 0, observedAtMs: 0, controller: LENT_KEPT, applied: LENT_APPLIED });
      assert.deepEqual(Object.keys(sample), ["offsetMs", "observedAtMs", "controller", "applied"]);
      assert.ok(sample.offsetMs >= 1000 && sample.offsetMs < 2000 && sample.observedAtMs >= before && sample.observedAtMs <= Date.now());
      assert.deepEqual(stand.routes().sort(), [DEMAND, "tyr-1 GET /stats", "tyr-2 GET /stats", "tyr-3 GET /stats", "tyr-4 GET /stats"]);
      assert.equal(stand.asked.find((request) => request.to === "latchflo")?.authorization, `Bearer ${ADMIN_TOKEN}`);
    });

    test("without a start it is its own, and a status Latchflo does not give is null", async (t) => {
      const stand = await standInFleet(t);
      stand.answers.status = undefined;
      const sample = await watchOf(stand).readAdaptiveLendingSample(ADMIN_TOKEN);
      assert.equal(sample.controller, null);
      assert.ok(sample.offsetMs >= 0 && sample.offsetMs < 1000);
    });
  });

  describe("waitForAdaptiveNoisyFloorLent", () => {
    test("asks for a rebalance, and returns the sample that shows the noisy floor lent", async (t) => {
      const stand = await standInFleet(t);
      const sample = await watchOf(stand).waitForAdaptiveNoisyFloorLent(ADMIN_TOKEN);
      assert.deepEqual([sample.controller, sample.applied], [LENT_KEPT, LENT_APPLIED]);
      assert.equal(stand.routes()[0], REBALANCE);
      assert.equal(stand.routes().filter((route) => route === REBALANCE || route === DEMAND).length, 2);
    });

    test("keeps asking until the floor is lent", async (t) => {
      const stand = await standInFleet(t);
      phase(stand, "restored");
      setTimeout(() => phase(stand, "lent"), 100);
      const sample = await watchOf(stand).waitForAdaptiveNoisyFloorLent(ADMIN_TOKEN, 5000);
      assert.deepEqual(sample.applied, LENT_APPLIED);
      assert.ok(stand.routes().filter((route) => route === REBALANCE).length >= 2);
    });

    test("a floor that is not lent in time is an error with the last sample, or with why there was none", async (t) => {
      const stand = await standInFleet(t);
      phase(stand, "restored");
      const timedOut = await message(() => watchOf(stand).waitForAdaptiveNoisyFloorLent(ADMIN_TOKEN, 100));
      assert.match(timedOut, /^timed out waiting for sim-adaptive noisy floor to be lent before workload start: \{"offsetMs":\d+,"observedAtMs":\d+,"controller":\{"pool":"sim-adaptive","enabled":true,/);
      assert.ok(timedOut.endsWith(`,"applied":${JSON.stringify(RESTORED_APPLIED)}}`), timedOut);
      stand.answers.status = new Error("demand unavailable");
      assert.equal(await message(() => watchOf(stand).waitForAdaptiveNoisyFloorLent(ADMIN_TOKEN, 100)),
        `timed out waiting for sim-adaptive noisy floor to be lent before workload start: {"error":"GET ${stand.latchfloUrl}/v1/admission-class-demand?pool=sim-adaptive returned HTTP 500: demand unavailable"}`);
      assert.equal(await message(() => watchOf(stand).waitForAdaptiveNoisyFloorLent(ADMIN_TOKEN, -1)),
        "timed out waiting for sim-adaptive noisy floor to be lent before workload start: null");
    });
  });

  describe("observeAdaptiveLending", () => {
    test("samples the arm until its workload and the time after it are over, starting from the sample it is given", async (t) => {
      const stand = await standInFleet(t);
      const watch = watchOf(stand);
      const first = await watch.readAdaptiveLendingSample(ADMIN_TOKEN, Date.now() - 77);
      setTimeout(() => phase(stand, "pending"), 100);
      setTimeout(() => phase(stand, "restored"), 250);
      const started = Date.now();
      const { summary, samples } = await watch.observeAdaptiveLending(ADMIN_TOKEN, started, first);
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= 450 && elapsed < 2000, `it watched for ${elapsed} ms`);
      assert.deepEqual(samples[0], { ...first, offsetMs: 0 }, "the first sample is the one given, at offset zero");
      assert.ok(samples.length >= 4);
      assert.deepEqual(samples.map((sample) => sample.offsetMs), samples.map((sample) => sample.offsetMs).sort((a, b) => a - b));
      assert.deepEqual(summary, summarizeAdaptiveLendingSamples(samples));
      assert.deepEqual(
        [summary.noisyFloorLent, summary.noisyDemandObservedAfterLending, summary.noisyRestorationPendingObserved, summary.noisyFloorRestored, summary.hardCeilingsPreservedWhileLent, summary.lentAtMs],
        [true, true, true, true, true, 0],
      );
      assert.equal(stand.routes().includes(REBALANCE), false, "watching does not ask for a rebalance");
    });

    test("without a first sample it starts from its own, and a sample that fails is kept as its error", async (t) => {
      const stand = await standInFleet(t);
      setTimeout(() => { stand.answers.status = new Error("demand unavailable"); }, 60);
      setTimeout(() => phase(stand, "lent"), 140);
      const { summary, samples } = await watchOf(stand, { durationMs: 150, adaptive: { observeIntervalMs: 20, postRunObserveMs: 100, restorationObserveTimeoutMs: 2000 } }).observeAdaptiveLending(ADMIN_TOKEN, Date.now());
      const failed = samples.filter((sample) => "error" in sample);
      assert.ok(failed.length >= 1 && failed.length < samples.length);
      assert.deepEqual(Object.keys(failed[0]), ["offsetMs", "error"]);
      assert.deepEqual([...new Set(failed.map((sample) => ("error" in sample ? sample.error : "")))], [`GET ${stand.latchfloUrl}/v1/admission-class-demand?pool=sim-adaptive returned HTTP 500: demand unavailable`]);
      assert.equal(summary.sampleCount, samples.length);
      assert.equal(summary.noisyFloorLent, true);
    });
  });

  describe("waitForAdaptiveNoisyFloorRestored", () => {
    test("an observation that already shows the floor back is returned as it is, with nothing asked", async (t) => {
      const stand = await standInFleet(t);
      const watch = watchOf(stand);
      const lent = { ...(await watch.readAdaptiveLendingSample(ADMIN_TOKEN)), offsetMs: 0 };
      phase(stand, "pending");
      const pending = { ...(await watch.readAdaptiveLendingSample(ADMIN_TOKEN)), offsetMs: 500 };
      phase(stand, "restored");
      const restored = { ...(await watch.readAdaptiveLendingSample(ADMIN_TOKEN)), offsetMs: 900 };
      const samples = [lent, pending, restored];
      stand.asked.length = 0;
      const result = await watch.waitForAdaptiveNoisyFloorRestored(ADMIN_TOKEN, Date.now(), { summary: summarizeAdaptiveLendingSamples(samples), samples });
      assert.deepEqual(result, { summary: summarizeAdaptiveLendingSamples(samples), samples, restorationWaitTimedOut: false, postRunRestorationWaitMs: 0 });
      assert.deepEqual(Object.keys(result), ["summary", "samples", "restorationWaitTimedOut", "postRunRestorationWaitMs"]);
      assert.equal(result.summary.restorationLatencyMs, 400);
      assert.deepEqual(stand.routes(), []);
    });

    test("otherwise it rebalances and samples until the floor is back, and says how long that took", async (t) => {
      const stand = await standInFleet(t);
      const watch = watchOf(stand);
      const lent = { ...(await watch.readAdaptiveLendingSample(ADMIN_TOKEN)), offsetMs: 0 };
      phase(stand, "pending");
      const pending = await watch.readAdaptiveLendingSample(ADMIN_TOKEN, Date.now() - 500);
      const samples = [lent, pending];
      setTimeout(() => phase(stand, "restored"), 80);
      stand.asked.length = 0;
      const result = await watch.waitForAdaptiveNoisyFloorRestored(ADMIN_TOKEN, Date.now() - 600, { summary: summarizeAdaptiveLendingSamples(samples), samples });
      assert.deepEqual([result.restorationWaitTimedOut, result.summary.noisyFloorRestored], [false, true]);
      assert.ok(result.postRunRestorationWaitMs >= 80 && result.postRunRestorationWaitMs < 2000);
      assert.deepEqual(result.samples.slice(0, 2), samples);
      assert.ok(result.samples.length > 2);
      assert.deepEqual(result.summary, summarizeAdaptiveLendingSamples(result.samples));
      assert.equal(stand.routes()[0], REBALANCE);
      assert.equal(samples.length, 2, "the observation's own samples are left as they were");
    });

    test("a floor that does not come back in time is reported as timed out, with the samples that failed among the rest", async (t) => {
      const stand = await standInFleet(t);
      const watch = watchOf(stand, { adaptive: { observeIntervalMs: 20, postRunObserveMs: 150, restorationObserveTimeoutMs: 150 } });
      const samples = [{ ...(await watch.readAdaptiveLendingSample(ADMIN_TOKEN)), offsetMs: 0 }];
      phase(stand, "pending");
      setTimeout(() => { stand.answers.status = new Error("demand unavailable"); }, 70);
      const result = await watch.waitForAdaptiveNoisyFloorRestored(ADMIN_TOKEN, Date.now(), { summary: summarizeAdaptiveLendingSamples(samples), samples });
      assert.deepEqual([result.restorationWaitTimedOut, result.summary.noisyFloorRestored, result.summary.noisyRestorationPendingObserved], [true, false, true]);
      assert.ok(result.postRunRestorationWaitMs >= 150 && result.postRunRestorationWaitMs < 2000);
      assert.ok(result.samples.some((sample) => "error" in sample));
    });
  });

  describe("collectAdaptiveClassHandoff", () => {
    const T0 = 1_000_000;
    const at = (ms: number) => new Date(T0 + ms).toISOString();
    const sources: HandoffGrant[] = [1, 2, 3, 4].map((index) => ({ grantId: `source-${index}`, pool: "sim-adaptive", expiresAt: at(120_000 + index) }));
    const drains: HandoffGrant[] = [1, 2, 3, 4].map((index) => ({
      grantId: `drain-${index}`, instanceId: `tyr-r${index}`, role: "drain", fromGrantId: `source-${index}`, pool: "sim-adaptive",
      limits: { admissionClasses: { noisy: { protectedConcurrent: 1, maxConcurrent: 6, protectedInFlightTokens: 9000, maxInFlightTokens: 16_000 } } },
    }));
    const prepared: ControllerEvent = { id: 10, type: "admission_class.handoff_prepared", entityId: "sim-adaptive", createdAt: at(5600), payload: { handoffId: "handoff-1", grants: drains } };
    const acks: ControllerEvent[] = [1, 2, 3, 4].map((index) => ({ id: 10 + index, type: "admission_class.handoff_grant_applied", entityId: `drain-${index}`, createdAt: at(5700 + index), payload: { handoffId: "handoff-1", pool: "sim-adaptive" } }));
    const committed: ControllerEvent = { id: 20, type: "admission_class.handoff_committed", entityId: "sim-adaptive", createdAt: at(6000), payload: { handoffId: "handoff-1" } };
    const groupCommitted: ControllerEvent = { id: 21, type: "floor_restoration.handoff_committed", entityId: "the-group", createdAt: at(6000), payload: { handoffId: "handoff-1" } };
    const elsewhere: ControllerEvent = { id: 5, type: "admission_class.handoff_prepared", entityId: "sim-other", createdAt: at(5000), payload: { handoffId: "handoff-9" } };
    const demand: ControllerEvent = { id: 6, type: "admission_class.demand_changed", entityId: "sim-adaptive", createdAt: at(5500), payload: {} };
    const unrelated: HandoffGrant = { grantId: "another-grant", pool: "sim-adaptive", expiresAt: at(240_000) };

    test("rebalances, reads Latchflo's events and grants, and keeps the handoff's events and the grants they name", async (t) => {
      const stand = await standInFleet(t);
      const events = [groupCommitted, committed, ...acks, prepared, demand, elsewhere];
      const grants = [...sources, unrelated, ...drains];
      Object.assign(stand.answers, { events, grants });
      const collected = await watchOf(stand).collectAdaptiveClassHandoff(ADMIN_TOKEN, T0);
      assert.deepEqual(collected.summary, summarizeAdaptiveClassHandoff(events, grants, T0));
      assert.deepEqual(
        [collected.summary.handoffId, collected.summary.handoffCommitted, collected.summary.allDrainAcksApplied, collected.summary.sourceGrantCount, collected.summary.leaseAvoidedMs],
        ["handoff-1", true, true, 4, 114_004],
      );
      assert.deepEqual(collected.events, [groupCommitted, committed, ...acks, prepared]);
      assert.deepEqual(collected.grants, [...sources, ...drains]);
      assert.deepEqual(Object.keys(collected), ["summary", "events", "grants"]);
      assert.equal(stand.routes()[0], REBALANCE);
      assert.deepEqual(stand.routes().slice(1).sort(), ["latchflo GET /v1/events?limit=1000", "latchflo GET /v1/grants?pool=sim-adaptive&limit=1000"]);
      assert.deepEqual([...new Set(stand.asked.map((request) => request.authorization))], [`Bearer ${ADMIN_TOKEN}`]);
    });

    test("with no handoff among the events there is nothing to keep", async (t) => {
      const stand = await standInFleet(t);
      Object.assign(stand.answers, { events: [demand, elsewhere], grants: [...sources, unrelated] });
      const collected = await watchOf(stand).collectAdaptiveClassHandoff(ADMIN_TOKEN, T0);
      assert.deepEqual([collected.summary.handoffPrepared, collected.summary.handoffId, collected.events, collected.grants], [false, null, [], []]);
    });

    test("events and grants that Latchflo does not list are read as none", async (t) => {
      const stand = await standInFleet(t);
      Object.assign(stand.answers, { events: null, grants: null });
      const collected = await watchOf(stand).collectAdaptiveClassHandoff(ADMIN_TOKEN, T0);
      assert.deepEqual(collected, { summary: summarizeAdaptiveClassHandoff([], [], T0), events: [], grants: [] });
    });
  });

  describe("collectRestorationLadder", () => {
    const EPISODES = [episode(869), episode(902)];
    /** A fleet whose replicas report the two ladder pools: the unlent one released nothing, the deadline one twelve slots on its first replica. */
    async function ladderFleet(t: Parameters<typeof standInFleet>[0]) {
      const stand = await standInFleet(t);
      stand.answers.tyrPools = (index) => ({ "sim-unlent": ladderPoolStats("unlent", 0, index), "sim-deadline": ladderPoolStats("deadline", 12, index) });
      stand.answers.metrics = UNLENT_METRICS;
      stand.answers.episodes = { "sim-unlent": EPISODES, "sim-deadline": EPISODES };
      return stand;
    }
    const arms = { unlent: ladderArmSummary(0), deadline: ladderArmSummary(12) };

    test("gives each arm what Tyr, Latchflo and the load generator recorded of its own pool, and the verdict on it", async (t) => {
      const stand = await ladderFleet(t);
      const ladder = await watchOf(stand).collectRestorationLadder(ADMIN_TOKEN, arms);
      assert.deepEqual(Object.keys(ladder), ["unlent", "deadline"]);
      assert.deepEqual(Object.keys(ladder.deadline), ["pool", "tyrRestoration", "latchfloEpisodes", "unlentGauges", "deadlineCost", "verdict"]);
      assert.deepEqual(ladder, { unlent: ladderRowOf("unlent", 0), deadline: ladderRowOf("deadline", 12) });
      assert.deepEqual(ladder.deadline.tyrRestoration.status === "measured" && ladder.deadline.tyrRestoration.pools.map((pool) => [pool.pool, pool.released]),
        [["sim-deadline@r1", 12], ["sim-deadline@r2", 0], ["sim-deadline@r3", 0], ["sim-deadline@r4", 0]]);
      assert.deepEqual(
        [ladder.unlent.verdict.arm, ladder.deadline.verdict.arm, ladder.unlent.verdict.admissionSlots.effectiveEnforceability, ladder.deadline.verdict.admissionSlots.effectiveEnforceability],
        ["moflux-unlent-token-floor", "moflux-unlent-plus-slot-deadline", "objective", "enforced"],
      );
      assert.deepEqual([ladder.deadline.verdict.cost.requestsShed, ladder.deadline.verdict.cost.tokensWithheldFromBorrowing, ladder.unlent.unlentGauges.totalUnlentTokens], [12, 22_000, 22_000]);
      assert.deepEqual(stand.routes((request) => request.to === "latchflo"), [
        "latchflo GET /metrics",
        "latchflo GET /v1/restoration-episodes?protectedPool=sim-unlent&limit=500",
        "latchflo GET /v1/restoration-episodes?protectedPool=sim-deadline&limit=500",
      ]);
      assert.deepEqual([...new Set(stand.asked.filter((request) => request.to === "latchflo").map((request) => request.authorization))], [`Bearer ${ADMIN_TOKEN}`]);
      assert.equal(stand.routes((request) => request.path === "/stats").length, 4, "the replicas are read once for both arms");
    });

    test("episodes and gauges Latchflo cannot give are read as none, and a replica without the pool is left out", async (t) => {
      const stand = await ladderFleet(t);
      const pools = stand.answers.tyrPools;
      stand.answers.tyrPools = (index) => (index === 3 ? {} : pools(index));
      stand.answers.metrics = null;
      stand.answers.episodes = { "sim-deadline": EPISODES };
      const ladder = await watchOf(stand).collectRestorationLadder(ADMIN_TOKEN, arms);
      assert.deepEqual(ladder.unlent.latchfloEpisodes, summarizeLatchfloRestorationEpisodes({ episodes: [], latchfloVersion: LATCHFLO_VERSION }));
      assert.deepEqual(ladder.deadline.latchfloEpisodes, summarizeLatchfloRestorationEpisodes({ episodes: EPISODES, latchfloVersion: LATCHFLO_VERSION }));
      assert.deepEqual(ladder.deadline.unlentGauges, summarizeUnlentFloorGauges({ metricsTexts: [""], latchfloVersion: LATCHFLO_VERSION, pools: ["sim-deadline"] }));
      assert.deepEqual(ladder.unlent.tyrRestoration.status === "measured" && ladder.unlent.tyrRestoration.pools.map((pool) => pool.pool), ["sim-unlent@r1", "sim-unlent@r2", "sim-unlent@r3"]);
    });

    test("an arm that did not run costs nothing, and a Tyr that reports no restoration stops the collection", async (t) => {
      const stand = await ladderFleet(t);
      const ladder = await watchOf(stand).collectRestorationLadder(ADMIN_TOKEN, {});
      assert.deepEqual([ladder.deadline.deadlineCost.abandoned, ladder.deadline.deadlineCost.abandonedRate, ladder.deadline.verdict.cost.requestsShed], [0, null, 0]);
      stand.answers.tyrPools = () => ({ "sim-unlent": poolStats(replicaLimits("unlent")), "sim-deadline": poolStats(replicaLimits("unlent")) });
      assert.equal(await message(() => watchOf(stand).collectRestorationLadder(ADMIN_TOKEN, arms)),
        `Tyr ${TYR_VERSION} claims borrowed-slot deadline support but no pool exposed tyr.restoration`);
    });
  });
});
