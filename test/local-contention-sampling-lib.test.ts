import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import type { ContentionPoolStats, ControllerDemand } from "../demo/local-contention-control-lib.ts";
import type { ManagedContentionArm } from "../demo/local-contention-lib.ts";
import { ceilingsAreNominal, contentionSampling } from "../demo/local-contention-sampling-lib.ts";
import type { ContentionSamplingOptions } from "../demo/local-contention-sampling-lib.ts";
import { RUN_START, at } from "./contention-support.ts";
import { LEASE_GAP, LENT, armAt, demandStatus, directAt, message, onMockClock, poolStats } from "./local-contention-runner-support.ts";

// Every expected value and message here was recorded from the code as it stood in the JavaScript local-contention
// runner at v0.54.0. The two readers of the stack are stand-ins that answer from a list, so nothing here opens a socket.

const MOFLUX = armAt("moflux", 9);
const STATIC = armAt("static", 9);
const NOMINAL = {
  interactive: { protectedConcurrent: 3, maxConcurrent: 4, protectedInFlightTokens: 2_400, maxInFlightTokens: 4_000 },
  batch: { protectedConcurrent: 1, maxConcurrent: 4, protectedInFlightTokens: 1_600, maxInFlightTokens: 4_000 },
};
const RAISED_CEILING = poolStats({ batch: { limits: { maxConcurrent: 6 } } });
/** A provenance ring at `nextSequence`, holding `retained` events. */
const ring = (nextSequence: number, retained: number) => ({ nextSequence, dropped: 0, captureFailures: 0, retained });

/**
 * A sampler over readers that answer from lists, by how often each was asked. The last answer repeats, and an Error
 * in the list of pools is thrown. `asked` lists the reads in order.
 */
function sampler(pools: readonly (ContentionPoolStats | Error)[], demands: readonly (ControllerDemand | null)[] = [null], options: Partial<ContentionSamplingOptions> = {}) {
  const asked: string[] = [];
  let poolReads = 0, demandReads = 0;
  const sampling = contentionSampling({
    readPoolStats: async (arm: ManagedContentionArm) => {
      asked.push(`stats ${arm.id}`);
      const answer = pools[Math.min(poolReads, pools.length - 1)];
      poolReads += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    readControllerDemand: async (arm: ManagedContentionArm) => {
      asked.push(`demand ${arm.id}`);
      const answer = demands[Math.min(demandReads, demands.length - 1)];
      demandReads += 1;
      return answer;
    },
    grantPollMs: 1,
    ...options,
  });
  return { ...sampling, asked, statsReads: () => poolReads };
}
/** Lets what is ready run, without letting the mocked clock move. */
const turns = async () => { for (let turn = 0; turn < 4; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); }); };
const mockClock = (t: TestContext, now = RUN_START) => { t.mock.timers.enable({ apis: ["Date", "setTimeout"], now }); };

describe("ceilingsAreNominal", () => {
  const sample = (interactive: object, batch: object = NOMINAL.batch) => ({ classes: { interactive: { limits: interactive }, batch: { limits: batch } } });

  test("holds while each class's two ceilings are the nominal ones, whatever its floors are", async () => {
    const { sampleArm } = sampler([poolStats(), poolStats({ interactive: LENT })]);
    assert.equal(ceilingsAreNominal(await sampleArm(MOFLUX, 0)), true);
    assert.equal(ceilingsAreNominal(await sampleArm(MOFLUX, 0)), true);
    assert.equal(ceilingsAreNominal(sample({ ...NOMINAL.interactive, protectedConcurrent: 0, protectedInFlightTokens: 0 })), true);
  });

  test("does not hold when a ceiling has moved, or a class or its limits are missing", async () => {
    const { sampleArm } = sampler([RAISED_CEILING, LEASE_GAP]);
    assert.equal(ceilingsAreNominal(await sampleArm(MOFLUX, 0)), false);
    assert.equal(ceilingsAreNominal(await sampleArm(MOFLUX, 0)), false);
    assert.equal(ceilingsAreNominal(sample({ ...NOMINAL.interactive, maxConcurrent: 3 })), false);
    assert.equal(ceilingsAreNominal(sample({ ...NOMINAL.interactive, maxInFlightTokens: 4_001 })), false);
    assert.equal(ceilingsAreNominal(sample(NOMINAL.interactive, { ...NOMINAL.batch, maxInFlightTokens: 3_999 })), false);
    assert.equal(ceilingsAreNominal({ classes: { interactive: { limits: NOMINAL.interactive } } }), false);
    assert.equal(ceilingsAreNominal({ classes: {} }), false);
    assert.equal(ceilingsAreNominal(null), false);
    assert.equal(ceilingsAreNominal(undefined), false);
  });
});

describe("sampleArm", () => {
  test("merges what Tyr enforces with what Latchflo says about demand, at the moment the reads completed", async (t) => {
    mockClock(t, RUN_START + 5_000);
    const pool = poolStats({
      interactive: { ...LENT, admitted: 6 },
      batch: { inFlight: 3, inFlightTokens: 2_100, protectedConcurrentInUse: 1, borrowedConcurrent: 2, borrowedInFlightTokens: 1_300, admitted: 5, rejected: 4 },
    }, { bulkhead: { inFlight: 3 } });
    const demand = demandStatus({
      interactive: { demand: { state: "demanding", stateSince: at(4_000), receivedAt: at(4_900), recentAdmissions: 0, recentRejections: 2 },
        released: { protectedConcurrent: 3, protectedInFlightTokens: 1_200 }, restorationPending: true },
    });
    const { sampleArm, asked } = sampler([pool], [demand]);
    assert.deepEqual(await sampleArm(MOFLUX, RUN_START), {
      offsetMs: 5_000,
      observationStartedAtMs: RUN_START + 5_000,
      observationCompletedAtMs: RUN_START + 5_000,
      observedAt: at(5_000),
      admissionProvenance: null,
      provenanceNextSequence: null,
      provenanceDropped: null,
      provenanceCaptureFailures: null,
      pool: { maxConcurrent: 4, tokenBudget: 4_000, inFlight: 3, sharedMaxConcurrent: 1 },
      classes: {
        interactive: {
          limits: { protectedConcurrent: 0, maxConcurrent: 4, protectedInFlightTokens: 1_200, maxInFlightTokens: 4_000 },
          inFlight: 0, inFlightTokens: 0, protectedConcurrentInUse: 0, borrowedConcurrent: 0, borrowedInFlightTokens: 0, admitted: 6, rejected: 0,
          demandState: "demanding", demandStateSince: at(4_000), demandReceivedAt: at(4_900), recentAdmissions: 0, recentRejections: 2,
          releasedConcurrent: 3, releasedTokens: 1_200, restorationPending: true,
        },
        batch: {
          limits: NOMINAL.batch,
          inFlight: 3, inFlightTokens: 2_100, protectedConcurrentInUse: 1, borrowedConcurrent: 2, borrowedInFlightTokens: 1_300, admitted: 5, rejected: 4,
          demandState: "idle", demandStateSince: "2026-12-01T09:59:00.000Z", demandReceivedAt: "2026-12-01T09:59:59.000Z", recentAdmissions: 0, recentRejections: 0,
          releasedConcurrent: 0, releasedTokens: 0, restorationPending: false,
        },
      },
    });
    assert.deepEqual(asked, ["stats moflux", "demand moflux"]);
  });

  test("what neither source reports reads as zero, as null, or as not pending", async (t) => {
    mockClock(t);
    const bare = sampler([{}, { admissionClasses: { classes: { interactive: {}, batch: null } } }]);
    assert.deepEqual(await bare.sampleArm(STATIC, RUN_START - 250), {
      offsetMs: 250, observationStartedAtMs: RUN_START, observationCompletedAtMs: RUN_START, observedAt: at(0),
      admissionProvenance: null, provenanceNextSequence: null, provenanceDropped: null, provenanceCaptureFailures: null,
      pool: { maxConcurrent: 0, tokenBudget: 0, inFlight: 0, sharedMaxConcurrent: 0 },
      classes: {},
    });
    const empty = {
      limits: { protectedConcurrent: 0, maxConcurrent: 0, protectedInFlightTokens: 0, maxInFlightTokens: 0 },
      inFlight: 0, inFlightTokens: 0, protectedConcurrentInUse: 0, borrowedConcurrent: 0, borrowedInFlightTokens: 0, admitted: 0, rejected: 0,
      demandState: null, demandStateSince: null, demandReceivedAt: null, recentAdmissions: 0, recentRejections: 0,
      releasedConcurrent: 0, releasedTokens: 0, restorationPending: false,
    };
    assert.deepEqual((await bare.sampleArm(STATIC, RUN_START)).classes, { interactive: empty, batch: empty });
  });

  test("numbers that arrive as text are read as numbers, and a class Latchflo dates itself takes that date", async (t) => {
    mockClock(t);
    const pool: ContentionPoolStats = {
      limits: { maxConcurrent: "4" }, tokenBudget: { budget: "4000" }, llm: { inFlight: "2" }, admissionClasses: { shared: { maxConcurrent: "1" },
        classes: { interactive: { limits: { protectedConcurrent: "3", maxConcurrent: "4" }, inFlight: "2", admitted: "7" } } },
    };
    const demand: ControllerDemand = { classes: [
      null,
      { admissionClass: "batch", demand: { state: "demanding" } },
      // No demand of its own: the dates on the class stand in, and what is pending must be exactly true.
      { admissionClass: "interactive", stateSince: at(1_000), receivedAt: at(2_000), released: { protectedConcurrent: "1" }, restorationPending: "true" },
    ] };
    const { sampleArm } = sampler([pool], [demand]);
    const sample = await sampleArm(MOFLUX, RUN_START);
    // With no bulkhead count, what is in flight is the LLM gate's.
    assert.deepEqual(sample.pool, { maxConcurrent: 4, tokenBudget: 4_000, inFlight: 2, sharedMaxConcurrent: 1 });
    assert.deepEqual(sample.classes, { interactive: {
      limits: { protectedConcurrent: 3, maxConcurrent: 4, protectedInFlightTokens: 0, maxInFlightTokens: 0 },
      inFlight: 2, inFlightTokens: 0, protectedConcurrentInUse: 0, borrowedConcurrent: 0, borrowedInFlightTokens: 0, admitted: 7, rejected: 0,
      demandState: null, demandStateSince: at(1_000), demandReceivedAt: at(2_000), recentAdmissions: 0, recentRejections: 0,
      releasedConcurrent: 1, releasedTokens: 0, restorationPending: false,
    } });
  });

  test("keeps Tyr's provenance ring beside the sample, and its counters when they are whole numbers", async (t) => {
    mockClock(t);
    const rings = [
      { nextSequence: 12, dropped: 0, captureFailures: 1, retained: 2 },
      { nextSequence: "7", dropped: 1.5, captureFailures: "none" },
      // A counter that is null reads as zero, and one that is missing as not reported.
      { nextSequence: null },
    ];
    const { sampleArm } = sampler(rings.map((admissionProvenance) => poolStats({}, { admissionProvenance })));
    const counters = [];
    for (const expected of rings) {
      const sample = await sampleArm(MOFLUX, RUN_START);
      assert.deepEqual(sample.admissionProvenance, expected);
      counters.push([sample.provenanceNextSequence, sample.provenanceDropped, sample.provenanceCaptureFailures]);
    }
    assert.deepEqual(counters, [[12, 0, 1], [7, null, null], [0, null, null]]);
  });

  test("a read that fails is the sample's failure", async () => {
    const { sampleArm } = sampler([new Error("Tyr moflux /stats returned HTTP 500")]);
    assert.equal(await message(() => sampleArm(MOFLUX, RUN_START)), "Tyr moflux /stats returned HTTP 500");
  });
});

describe("startSampler", () => {
  test("samples four times a second until it is stopped, and returns what it collected", async (t) => {
    mockClock(t);
    const { startSampler, statsReads } = sampler([poolStats(), poolStats({ interactive: LENT })]);
    const running = startSampler(MOFLUX, RUN_START);
    for (let quarter = 0; quarter < 4; quarter += 1) { await turns(); t.mock.timers.tick(250); }
    await turns();
    assert.equal(statsReads(), 5);
    const { samples, provenanceSamples, errors } = await onMockClock(t, running.stop());
    assert.deepEqual(samples.map((sample) => sample.offsetMs), [0, 250, 500, 750, 1_000]);
    assert.deepEqual(samples.map((sample) => sample.classes?.interactive?.limits?.protectedConcurrent), [3, 0, 0, 0, 0]);
    // The ring is kept apart from the samples.
    assert.ok(samples.every((sample) => !("admissionProvenance" in sample)));
    assert.deepEqual(provenanceSamples, [{ observedAt: at(0), replicas: [{ port: 9, "local-moflux": { admissionProvenance: null } }] }]);
    assert.deepEqual(errors, []);
    // Nothing is read once it has stopped.
    assert.equal(statsReads(), 5);
  });

  test("keeps going when a sample fails, and records why", async (t) => {
    mockClock(t);
    const refusal = new Error("Tyr static /stats returned HTTP 500");
    const { startSampler } = sampler([poolStats(), refusal, refusal, poolStats()]);
    const running = startSampler(STATIC, RUN_START);
    for (let quarter = 0; quarter < 3; quarter += 1) { await turns(); t.mock.timers.tick(250); }
    await turns();
    const { samples, errors } = await onMockClock(t, running.stop());
    assert.deepEqual(samples.map((sample) => sample.offsetMs), [0, 750]);
    assert.deepEqual(errors, ["Tyr static /stats returned HTTP 500", "Tyr static /stats returned HTTP 500"]);
  });

  test("keeps the provenance ring once for each change of its counters, starting with the sample it is given", async (t) => {
    mockClock(t);
    const rings = [ring(100, 0), ring(100, 0), ring(103, 3), ring(103, 3), null, null, ring(103, 3), { ...ring(103, 3), events: ["changed, but no counter did"] }, ring(103, 4)];
    const { sampleArm, startSampler } = sampler(rings.map((admissionProvenance) => poolStats({}, { admissionProvenance })));
    const first = await sampleArm(MOFLUX, RUN_START);
    const running = startSampler(MOFLUX, RUN_START, first);
    for (let quarter = 0; quarter < 7; quarter += 1) { await turns(); t.mock.timers.tick(250); }
    await turns();
    const { samples, provenanceSamples } = await onMockClock(t, running.stop());
    assert.equal(samples.length, 9);
    assert.deepEqual(provenanceSamples.map((entry) => entry.observedAt), [at(0), at(250), at(750), at(1_250), at(1_750)]);
    assert.deepEqual(provenanceSamples.map((entry) => entry.replicas), [ring(100, 0), ring(103, 3), null, ring(103, 3), ring(103, 4)]
      .map((admissionProvenance) => [{ port: 9, "local-moflux": { admissionProvenance } }]));
  });

  test("samples at the interval it is given", async (t) => {
    mockClock(t);
    const { startSampler } = sampler([poolStats()], [null], { observeIntervalMs: 100 });
    const running = startSampler(MOFLUX, RUN_START);
    for (let pause = 0; pause < 3; pause += 1) { await turns(); t.mock.timers.tick(100); }
    await turns();
    assert.deepEqual((await onMockClock(t, running.stop())).samples.map((sample) => sample.offsetMs), [0, 100, 200, 300]);
  });

  test("stopped before its first sample, it returns that one sample", async (t) => {
    mockClock(t);
    const { startSampler } = sampler([poolStats()]);
    const { samples, errors } = await onMockClock(t, startSampler(MOFLUX, RUN_START, null).stop());
    assert.equal(samples.length, 1);
    assert.deepEqual(errors, []);
  });
});

describe("waitForUsableGrant", () => {
  test("returns the first sample that has a grant and nominal ceilings", async () => {
    const { waitForUsableGrant, statsReads } = sampler([LEASE_GAP, new Error("Tyr moflux /stats returned HTTP 500"), RAISED_CEILING, poolStats({ interactive: LENT }), poolStats()]);
    const sample = await waitForUsableGrant(MOFLUX);
    assert.equal(statsReads(), 4);
    // A lent floor does not hold a run back: only the ceilings must be the nominal ones.
    assert.deepEqual(sample.classes.interactive.limits, { protectedConcurrent: 0, maxConcurrent: 4, protectedInFlightTokens: 1_200, maxInFlightTokens: 4_000 });
    assert.equal(sample.pool.maxConcurrent, 4);
  });

  test("gives up with the classes it last saw", async () => {
    const raised = sampler([RAISED_CEILING]);
    const classes = (await raised.sampleArm(MOFLUX, 0)).classes;
    assert.equal(await message(() => raised.waitForUsableGrant(MOFLUX, 20)), `moflux did not reach a usable grant with nominal ceilings within 20ms: ${JSON.stringify(classes)}`);
    assert.equal(await message(() => sampler([LEASE_GAP]).waitForUsableGrant(STATIC, 20)), "static did not reach a usable grant with nominal ceilings within 20ms: {}");
    assert.equal(await message(() => sampler([new Error("down")]).waitForUsableGrant(STATIC, 20)), "static did not reach a usable grant with nominal ceilings within 20ms: null");
    assert.equal(await message(() => sampler([poolStats()]).waitForUsableGrant(STATIC, 0)), "static did not reach a usable grant with nominal ceilings within 0ms: null");
  });

  test("waits a minute, looking four times a second, unless told otherwise", async (t) => {
    mockClock(t);
    const { waitForUsableGrant, statsReads } = sampler([LEASE_GAP], [null], { grantPollMs: undefined });
    await assert.rejects(() => onMockClock(t, waitForUsableGrant(MOFLUX)), { message: "moflux did not reach a usable grant with nominal ceilings within 60000ms: {}" });
    assert.equal(statsReads(), 240);
    assert.equal(Date.now(), RUN_START + 60_000);
  });
});

describe("waitForInteractiveFloor", () => {
  test("is null for an arm that is not managed, and nothing is read", async () => {
    const { waitForInteractiveFloor, asked } = sampler([poolStats()]);
    assert.equal(await waitForInteractiveFloor(directAt(9)), null);
    assert.deepEqual(asked, []);
  });

  test("waits until Tyr enforces the whole nominal interactive floor", async () => {
    const { waitForInteractiveFloor, statsReads } = sampler([
      LEASE_GAP,
      new Error("Tyr moflux /stats returned HTTP 500"),
      poolStats({ interactive: LENT }),
      // The slots are back and the tokens are not.
      poolStats({ interactive: { limits: { protectedInFlightTokens: 1_200 } } }),
      // The floor is back and a ceiling has moved.
      RAISED_CEILING,
      poolStats({ interactive: { admitted: 9 } }),
    ]);
    const sample = await waitForInteractiveFloor(MOFLUX);
    assert.equal(statsReads(), 6);
    assert.deepEqual(sample?.classes.interactive.limits, NOMINAL.interactive);
    assert.equal(sample?.classes.interactive.admitted, 9);
  });

  test("a floor above the nominal one is enough", async () => {
    const { waitForInteractiveFloor, statsReads } = sampler([poolStats({ interactive: { limits: { protectedConcurrent: 4, protectedInFlightTokens: 3_000 } } })]);
    assert.equal((await waitForInteractiveFloor(STATIC))?.classes.interactive.limits.protectedConcurrent, 4);
    assert.equal(statsReads(), 1);
  });

  test("gives up with the interactive class it last saw", async () => {
    const lent = sampler([poolStats({ interactive: LENT })]);
    const interactive = (await lent.sampleArm(MOFLUX, 0)).classes.interactive;
    assert.equal(await message(() => lent.waitForInteractiveFloor(MOFLUX, 20)),
      `moflux did not restore the nominal interactive floor before measurement within 20ms: ${JSON.stringify(interactive)}`);
    assert.equal(await message(() => sampler([LEASE_GAP]).waitForInteractiveFloor(STATIC, 20)),
      "static did not restore the nominal interactive floor before measurement within 20ms: null");
    assert.equal(await message(() => sampler([new Error("down")]).waitForInteractiveFloor(STATIC, 20)),
      "static did not restore the nominal interactive floor before measurement within 20ms: null");
  });

  test("waits a minute, looking four times a second, unless told otherwise", async (t) => {
    mockClock(t);
    const { waitForInteractiveFloor, statsReads } = sampler([poolStats({ interactive: LENT })], [null], { grantPollMs: undefined });
    await assert.rejects(() => onMockClock(t, waitForInteractiveFloor(MOFLUX)), /^Error: moflux did not restore the nominal interactive floor before measurement within 60000ms: \{"limits"/);
    assert.equal(statsReads(), 240);
  });
});
