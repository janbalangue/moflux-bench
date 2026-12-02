import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import {
  CONTENTION_ARMS,
  CONTENTION_ARM_IDS,
  CONTENTION_ENDPOINT,
  CONTENTION_IDENTITY_PORT,
  CONTENTION_LATCHFLO_PORT,
  CONTENTION_OLLAMA_PORT,
  CONTENTION_POLICY,
  CONTENTION_PROFILE,
  CONTENTION_WORKLOAD,
  EVIDENCE_LIMITS,
  HYPOTHESIS_THRESHOLDS,
  LOCAL_CONTENTION_PROFILE,
  LOCAL_CONTENTION_PROFILES,
  LOCAL_CONTENTION_SWEEP_NAME,
  PUBLICATION_SEED_COUNT,
  WARMUP_REQUESTS_PER_CLASS,
  armOrderForSeedIndex,
  armOrderIsCounterbalanced,
  armOrderPlan,
  contentionArm,
  scenarioId,
} from "../demo/local-contention-lib.ts";

describe("the contention profile", () => {
  test("is the published baseline unless a run selects another", () => {
    assert.equal(LOCAL_CONTENTION_PROFILE, "baseline");
    assert.deepEqual(CONTENTION_PROFILE, {
      id: "baseline", sweepName: "local-inference-contention", interactiveUnlentConcurrent: 0, batchMaxConcurrent: 4,
      implementation: "fully-lendable-protected-concurrency",
    });
    assert.equal(CONTENTION_PROFILE, LOCAL_CONTENTION_PROFILES.baseline);
    assert.equal(LOCAL_CONTENTION_SWEEP_NAME, "local-inference-contention");
  });

  test("the follow-up keeps one interactive slot from being lent, and writes its own sweep", () => {
    assert.deepEqual(Object.keys(LOCAL_CONTENTION_PROFILES), ["baseline", "unlent-concurrency-1"]);
    assert.deepEqual(LOCAL_CONTENTION_PROFILES["unlent-concurrency-1"], {
      id: "unlent-concurrency-1", sweepName: "local-inference-contention-unlent-concurrency", interactiveUnlentConcurrent: 1, batchMaxConcurrent: 4,
      implementation: "latchflo-native-unlent-concurrency",
    });
    assert.ok(Object.isFrozen(LOCAL_CONTENTION_PROFILES) && Object.values(LOCAL_CONTENTION_PROFILES).every(Object.isFrozen));
  });

  test("a profile that is not registered stops the library from loading", () => {
    // The profile is read when the module loads, so this takes a process of its own.
    const library = new URL("../demo/local-contention-lib.ts", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `import ${JSON.stringify(library)}`], {
      env: { ...process.env, MOFLUX_LOCAL_CONTENTION_PROFILE: "made-up" }, encoding: "utf8",
    });
    assert.notEqual(child.status, 0);
    assert.match(child.stderr, /Error: unknown MOFLUX_LOCAL_CONTENTION_PROFILE "made-up"/);
  });
});

describe("the arms", () => {
  test("are the unmanaged control, a fixed partition, and the same partition with lending", () => {
    assert.deepEqual(CONTENTION_ARM_IDS, ["direct", "static", "moflux"]);
    assert.deepEqual(CONTENTION_ARMS.map(({ id, managed, pool, port, lending }) => ({ id, managed, pool, port, lending })), [
      { id: "direct", managed: false, pool: null, port: 11436, lending: false },
      { id: "static", managed: true, pool: "local-static", port: 18115, lending: false },
      { id: "moflux", managed: true, pool: "local-moflux", port: 18116, lending: true },
    ]);
    assert.ok(Object.isFrozen(CONTENTION_ARMS) && CONTENTION_ARMS.every(Object.isFrozen) && Object.isFrozen(CONTENTION_ARM_IDS));
  });

  test("the direct arm talks to the contention stack's own Ollama, on none of the usual ports", () => {
    assert.deepEqual([CONTENTION_OLLAMA_PORT, CONTENTION_LATCHFLO_PORT, CONTENTION_IDENTITY_PORT], [11436, 18085, 9011]);
    assert.equal(CONTENTION_ARMS[0].port, CONTENTION_OLLAMA_PORT);
    assert.equal(CONTENTION_ENDPOINT, "/v1/chat/completions");
  });

  test("an arm is looked up by id, and an unknown id is refused", () => {
    assert.equal(contentionArm("moflux"), CONTENTION_ARMS[2]);
    assert.equal(contentionArm("static").summary, "fixed per-class protected floors, never lent");
    assert.throws(() => contentionArm("nope"), { message: 'unknown local-contention arm "nope"' });
  });
});

describe("the policy and the workload", () => {
  test("both managed arms split four slots three to one, with half of each token floor never lent", () => {
    assert.deepEqual(CONTENTION_POLICY, {
      physical: { maxConcurrent: 4, tokenBudget: 4_000, minimumGrantMaxConcurrent: 1, minimumGrantTokenBudget: 512 },
      classes: {
        interactive: { globalProtectedConcurrent: 3, globalMaxConcurrent: 4, globalProtectedInFlightTokens: 2_400, globalMaxInFlightTokens: 4_000 },
        batch: { globalProtectedConcurrent: 1, globalMaxConcurrent: 4, globalProtectedInFlightTokens: 1_600, globalMaxInFlightTokens: 4_000 },
      },
      unlentProtectedConcurrent: { interactive: 0, batch: 0 },
      unlentProtectedTokens: { interactive: 1_200, batch: 800 },
      lending: {
        grantTtlMs: 15_000, enrollmentTtlMs: 3_000, reportStaleAfterMs: 5_000, idleAfterMs: 2_000, restorationSloMs: 15_000,
        observeIntervalMs: 250, postRunObserveMs: 20_000, maxLeaseGapShare: 0.1,
      },
    });
    assert.ok(Object.isFrozen(CONTENTION_POLICY) && Object.isFrozen(CONTENTION_POLICY.classes.batch) && Object.isFrozen(CONTENTION_POLICY.lending));
  });

  test("interactive runs for 25 s, goes quiet while batch starts, and returns at 60 s at twice the rate", () => {
    const { durationMs, interactiveStartMs, interactiveDurationMs, batchStartMs, batchDurationMs, interactiveResumeStartMs, interactiveResumeDurationMs,
      interactiveRps, interactiveResumeRps, batchRps } = CONTENTION_WORKLOAD;
    assert.deepEqual([durationMs, interactiveStartMs, interactiveDurationMs, batchStartMs, batchDurationMs, interactiveResumeStartMs, interactiveResumeDurationMs],
      [105_000, 0, 25_000, 25_000, 60_000, 60_000, 25_000]);
    assert.deepEqual([interactiveRps, interactiveResumeRps, batchRps], [0.25, 0.5, 0.25]);
    // The quiet window has to outlast the idle threshold and one grant lease, or no lend could land in it.
    const quietMs = interactiveResumeStartMs - (interactiveStartMs + interactiveDurationMs);
    assert.ok(quietMs > CONTENTION_POLICY.lending.idleAfterMs + CONTENTION_POLICY.lending.grantTtlMs);
    assert.ok(Object.isFrozen(CONTENTION_WORKLOAD));
  });

  test("the thresholds, the warm-up and the publication seed count are fixed in the library", () => {
    assert.deepEqual(HYPOTHESIS_THRESHOLDS, {
      interactiveSloTtftMaxMs: 5_000, interactiveSloLatencyMaxMs: 30_000, interactiveSloGoodputDeltaMinRps: 0.04, batchBorrowRatioMin: 1.2,
    });
    assert.ok(Object.isFrozen(HYPOTHESIS_THRESHOLDS));
    assert.deepEqual([WARMUP_REQUESTS_PER_CLASS, PUBLICATION_SEED_COUNT], [5, 5]);
  });

  test("the claims the evidence cannot support travel with it", () => {
    assert.deepEqual(Object.keys(EVIDENCE_LIMITS), ["measuredLayer", "gpuPreemption", "gpuUtilization", "kvCacheReclamation", "ollamaSchedulerPreemption",
      "upstreamReclamation", "decodeDeterminism", "generalization", "productionScale"]);
    assert.match(EVIDENCE_LIMITS.gpuPreemption, /^not-claimed/);
    assert.match(EVIDENCE_LIMITS.gpuUtilization, /^not-measured/);
    assert.ok(Object.isFrozen(EVIDENCE_LIMITS));
  });
});

describe("the arm order", () => {
  test("rotates by seed index and reverses every full cycle", () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((index) => armOrderForSeedIndex(index)), [
      ["direct", "static", "moflux"], ["static", "moflux", "direct"], ["moflux", "direct", "static"],
      ["moflux", "static", "direct"], ["direct", "moflux", "static"], ["static", "direct", "moflux"],
      ["direct", "static", "moflux"],
    ]);
    assert.deepEqual([0, 1, 2, 3].map((index) => armOrderForSeedIndex(index, ["a", "b"])), [["a", "b"], ["b", "a"], ["b", "a"], ["a", "b"]]);
    assert.ok(Object.isFrozen(armOrderForSeedIndex(4)));
  });

  test("an index that is not a count, or an empty list of arms, is refused", () => {
    for (const index of [-1, 1.5, Number.NaN]) {
      assert.throws(() => armOrderForSeedIndex(index), { message: "armOrderForSeedIndex requires a non-negative integer index" });
    }
    assert.throws(() => armOrderForSeedIndex(0, []), { message: "armOrderForSeedIndex requires at least one arm" });
  });

  test("a plan gives each seed its order, by position in the sweep", () => {
    const plan = armOrderPlan([7, 8]);
    assert.deepEqual(plan, [{ seed: 7, order: ["direct", "static", "moflux"] }, { seed: 8, order: ["static", "moflux", "direct"] }]);
    assert.ok(Object.isFrozen(plan) && plan.every(Object.isFrozen));
    assert.deepEqual(armOrderPlan([1], ["moflux", "direct"]), [{ seed: 1, order: ["moflux", "direct"] }]);
  });

  test("a plan is counterbalanced once every arm has run in every position", () => {
    const seeds = (count: number) => Array.from({ length: count }, (_value, index) => index + 1);
    assert.deepEqual([1, 2, 3, 4, 5, 6].map((count) => armOrderIsCounterbalanced(armOrderPlan(seeds(count)))), [false, false, true, true, true, true]);
    assert.equal(armOrderIsCounterbalanced([]), false);
    // The same three orders do not balance a different list of arms.
    assert.equal(armOrderIsCounterbalanced(armOrderPlan(seeds(3)), ["direct", "static", "other"]), false);
  });
});

describe("scenarioId", () => {
  test("names an experiment by its workload, policy, seeds, arms and model", () => {
    const experiment = { workload: { durationMs: 1 }, policy: { a: 1 }, seeds: [1, 2], arms: ["direct"], model: "m" };
    assert.equal(scenarioId(experiment), "15efbeb96f47");
    assert.equal(scenarioId({ ...experiment, model: "n" }), "d54455f0513c");
    assert.equal(scenarioId({ workload: CONTENTION_WORKLOAD, policy: CONTENTION_POLICY, seeds: [1, 2, 3, 4, 5], arms: CONTENTION_ARM_IDS, model: "qwen3:0.6b" }), "4f03be20d3f2");
  });
});
