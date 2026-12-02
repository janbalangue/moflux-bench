import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { ASYNC_BULKHEAD_LLM_VERSION, ASYNC_BULKHEAD_TS_VERSION, LATCHFLO_VERSION, OLLAMA_VERSION, TYR_VERSION } from "../demo/env-lib.ts";
import {
  CONTENTION_POLICY,
  CONTENTION_PROFILE,
  CONTENTION_WORKLOAD,
  EVIDENCE_LIMITS,
  armOrderIsCounterbalanced,
  armOrderPlan,
  scenarioId,
} from "../demo/local-contention-lib.ts";
import { contentionRestorationClaim, nominalClassGrant } from "../demo/local-contention-policy-lib.ts";
import { contentionSummary, summaryTable } from "../demo/local-contention-summary-lib.ts";
import type { SeedRow } from "../demo/local-contention-summary-lib.ts";
import { aggregateArmClass } from "../demo/local-contention-sweep-proof-lib.ts";
import type { WarmupDiagnostic } from "../demo/local-contention-warmup-lib.ts";
import { ENFORCEABILITY_FRAMING } from "../demo/restoration-evidence-lib.ts";
import { fakeIdentity, seedRow } from "./local-contention-runner-support.ts";

// Every expected value here was recorded from the code as it stood in the JavaScript local-contention runner at
// v0.54.0, under the baseline profile. The rows are built the way the runner builds them, from made-up load
// summaries and samples: five seeds on which the lending arm kept interactive requests fast and tripled the static
// arm's batch work, with one floor lent and restored on each.

const SEEDS = [1, 2, 3, 4, 5];
const ARMS = ["direct", "static", "moflux"];
const ARM_URLS = {
  direct: "http://127.0.0.1:11436/v1/chat/completions",
  static: "http://127.0.0.1:18115/v1/chat/completions",
  moflux: "http://127.0.0.1:18116/v1/chat/completions",
};
type Options = Parameters<typeof contentionSummary>[0];
/** The summary of a run asked for five seeds of the three arms, with `change` to what it was given. */
const summaryOf = (rows: readonly SeedRow[], change: Partial<Options> = {}) => contentionSummary({
  rows, seeds: SEEDS, arms: ARMS, model: "qwen3:0.6b", warmupRequestsPerClass: 5, workload: CONTENTION_WORKLOAD,
  orderPlan: armOrderPlan(change.seeds ?? SEEDS, change.arms ?? ARMS), armUrls: ARM_URLS, generatedAt: "2026-12-01T10:00:00.000Z",
  mofluxBenchVersion: "0.54.0", nodeVersion: "v24.0.0", warmupDiagnostics: [], identity: null, caughtError: undefined, ...change,
});
const failedGates = (proof: ReturnType<typeof contentionSummary>["proof"]) => proof.failed.map((entry) => [entry.gate, entry.observed, entry.threshold]);

describe("contentionSummary", () => {
  const rows: SeedRow[] = [];
  before(async () => { for (const seed of SEEDS) rows.push(await seedRow(seed)); });

  test("is the benchmark's own record of a sweep: what ran, on what, and in which order", () => {
    const orderPlan = armOrderPlan(SEEDS, ARMS);
    const { summary } = summaryOf(rows, { orderPlan });
    assert.deepEqual(Object.keys(summary), ["schemaVersion", "benchmark", "generatedAt", "question", "runtime", "locality", "experiment", "arms", "lending",
      "comparisons", "diagnostics", "localContentionProof", "passed", "evidenceLimits", "results", "scenarioId"]);
    assert.equal(summary.schemaVersion, 1);
    assert.equal(summary.benchmark, "local-inference-contention");
    assert.equal(summary.generatedAt, "2026-12-01T10:00:00.000Z");
    assert.ok(summary.question.startsWith("When interactive and batch requests contend for one self-hosted inference server, "));
    assert.deepEqual(summary.runtime, {
      mofluxBench: "0.54.0", tyr: TYR_VERSION, latchflo: LATCHFLO_VERSION, asyncBulkheadLlm: ASYNC_BULKHEAD_LLM_VERSION, asyncBulkheadTs: ASYNC_BULKHEAD_TS_VERSION,
      ollama: OLLAMA_VERSION, model: "qwen3:0.6b", node: "v24.0.0", openaiApi: "chat-completions", endpoint: "/v1/chat/completions",
    });
    assert.deepEqual({ ...summary.locality, note: "a note" }, {
      guard: "non-overridable", checkedEndpoints: ["127.0.0.1:11436", "127.0.0.1:18115", "127.0.0.1:18116"], meteredProviderReachable: false, providerCredentialSent: false,
      note: "a note",
    });
    const { experiment } = summary;
    assert.deepEqual(Object.keys(experiment), ["profile", "arms", "armDescriptions", "seeds", "armOrder", "counterbalanced", "publicationSeedCount", "workload",
      "drainPolicy", "phases", "policy", "nominalClassGrant", "warmupRequestsPerClassPerArm", "traceHashes"]);
    assert.deepEqual(experiment.profile, { ...CONTENTION_PROFILE, note: "Baseline profile: all three interactive protected concurrency slots may be lent while interactive is idle." });
    assert.deepEqual(experiment.arms, ARMS);
    assert.deepEqual(experiment.armDescriptions, {
      direct: "requests go straight to Ollama; no admission control",
      static: "fixed per-class protected floors, never lent",
      moflux: "same floors, lent while idle and restored on demand",
    });
    assert.deepEqual(experiment.seeds, SEEDS);
    assert.equal(experiment.armOrder, orderPlan);
    assert.equal(experiment.counterbalanced, true);
    assert.equal(experiment.publicationSeedCount, true);
    assert.equal(experiment.workload, CONTENTION_WORKLOAD);
    assert.deepEqual(experiment.phases, [
      { name: "warm-up", measured: false, note: "5 requests per class per arm, excluded from every distribution" },
      { name: "interactive-with-spare-capacity", fromMs: 0, toMs: 25_000 },
      { name: "batch-uses-idle-capacity", fromMs: 25_000, toMs: 60_000 },
      { name: "interactive-contention", fromMs: 60_000, toMs: 85_000 },
      { name: "recovery-drain", fromMs: 85_000, toMs: 105_000 },
    ]);
    assert.equal(experiment.policy, CONTENTION_POLICY);
    assert.deepEqual(experiment.nominalClassGrant, nominalClassGrant());
    assert.equal(experiment.warmupRequestsPerClassPerArm, 5);
    assert.deepEqual(experiment.traceHashes, rows.map((row) => ({ seed: row.seed, hash: row.comparison.traceHash })));
    assert.equal(new Set(experiment.traceHashes.map((entry) => entry.hash)).size, 5);
    assert.equal(summary.evidenceLimits, EVIDENCE_LIMITS);
  });

  test("a run's own length, warm-up, seeds and arms show in what it says it measured", () => {
    const workload = { ...CONTENTION_WORKLOAD, durationMs: 90_000 };
    const { summary } = summaryOf(rows.slice(0, 2), { seeds: [1, 2], arms: ["static", "moflux"], workload, warmupRequestsPerClass: 2, model: "llama3.2:1b",
      armUrls: { moflux: "http://localhost:9/v1/chat/completions" } });
    assert.deepEqual(summary.experiment.phases[0], { name: "warm-up", measured: false, note: "2 requests per class per arm, excluded from every distribution" });
    assert.deepEqual(summary.experiment.phases[4], { name: "recovery-drain", fromMs: 85_000, toMs: 90_000 });
    assert.equal(summary.experiment.workload, workload);
    assert.equal(summary.experiment.warmupRequestsPerClassPerArm, 2);
    assert.deepEqual(summary.experiment.armDescriptions, { static: "fixed per-class protected floors, never lent", moflux: "same floors, lent while idle and restored on demand" });
    assert.equal(summary.experiment.publicationSeedCount, false);
    assert.equal(summary.experiment.counterbalanced, armOrderIsCounterbalanced(armOrderPlan([1, 2], ["static", "moflux"]), ["static", "moflux"]));
    assert.equal(summary.runtime.model, "llama3.2:1b");
    assert.deepEqual(summary.locality.checkedEndpoints, ["localhost:9"]);
    assert.deepEqual(Object.keys(summary.arms), ["static", "moflux"]);
  });

  test("aggregates each arm's classes over the seeds that ran", () => {
    const { summary, armAggregate } = summaryOf(rows);
    assert.equal(summary.arms, armAggregate);
    assert.deepEqual(Object.keys(armAggregate), ARMS);
    for (const arm of ARMS) {
      assert.deepEqual(Object.keys(armAggregate[arm]), ["interactive", "batch"]);
      assert.deepEqual(armAggregate[arm].interactive, aggregateArmClass(rows.map((row) => row.arms[arm].classes.interactive)));
      assert.deepEqual(armAggregate[arm].batch, aggregateArmClass(rows.map((row) => row.arms[arm].classes.batch)));
    }
    assert.deepEqual([armAggregate.moflux.interactive.successTotal, armAggregate.moflux.interactive.logicalTotal], [90, 100]);
    assert.deepEqual(armAggregate.direct.interactive.contentionWindowTtftP95Ms, { median: 6_000, min: 6_000, max: 6_000, n: 5 });
    // An arm that was asked for and did not run on a seed is left out of that seed, not counted as nothing.
    const partial = summaryOf(rows.map((row, index) => (index < 2 ? row : { ...row, arms: { static: row.arms.static, moflux: row.arms.moflux } })));
    assert.equal(partial.armAggregate.direct.interactive.successRate.n, 2);
    assert.equal(partial.armAggregate.moflux.interactive.successRate.n, 5);
  });

  test("totals the lending arm's episodes and handoffs, and takes medians over the seeds", () => {
    const { lending } = summaryOf(rows).summary;
    assert.deepEqual(Object.keys(lending), ["framing", "restorationClaim", "grantTtlMs", "mechanism", "leaseGap", "handoff", "seedsWithLending", "seedsWithRestoration",
      "lendingEpisodesTotal", "restorationRequiredEpisodesTotal", "restorationEpisodesTotal", "unrestoredEpisodesTotal", "passiveReturnEpisodesTotal",
      "openAtEndOfRunEpisodesTotal", "restorationSloMs", "restorationLatencyMsMedian", "restorationSloBreachesTotal", "occupancyRestorationLatencyMsMedian",
      "occupancyRestorationSloBreachesTotal", "restorationLatencyNote", "demandReturn", "peakLentConcurrent", "peakBorrowedConcurrent", "unlentConcurrentObserved",
      "unlentTokensObserved"]);
    assert.equal(lending.framing, ENFORCEABILITY_FRAMING);
    assert.deepEqual(lending.restorationClaim, contentionRestorationClaim("moflux"));
    assert.equal(lending.grantTtlMs, 15_000);
    assert.deepEqual(lending.mechanism, {
      lend: "deferred to the next grant issuance, which happens only after the current lease expires",
      restore: "accelerated acknowledged handoff; commits without waiting for the lease",
      upstreamReclamation: "not-claimed",
    });
    assert.deepEqual({ ...lending.leaseGap, note: "a note" }, { note: "a note", sampleShareMedian: 0, maxShareAccepted: 0.1 });
    assert.deepEqual({ ...lending.handoff, note: "a note" }, { abortedTotal: 0, committedTotal: 5, unsafeTotal: 0, indeterminateTotal: 0, proofCompleteSeeds: 5, note: "a note" });
    assert.deepEqual([lending.seedsWithLending, lending.seedsWithRestoration, lending.lendingEpisodesTotal, lending.restorationRequiredEpisodesTotal,
      lending.restorationEpisodesTotal, lending.unrestoredEpisodesTotal, lending.passiveReturnEpisodesTotal, lending.openAtEndOfRunEpisodesTotal], [5, 5, 5, 5, 5, 0, 0, 0]);
    assert.deepEqual([lending.restorationSloMs, lending.restorationLatencyMsMedian, lending.restorationSloBreachesTotal, lending.occupancyRestorationLatencyMsMedian,
      lending.occupancyRestorationSloBreachesTotal], [15_000, 250, 0, 250, 0]);
    assert.deepEqual(lending.demandReturn, rows.map((row) => ({ seed: row.seed, ...row.evidence.moflux.demandReturn })));
    assert.deepEqual([lending.peakLentConcurrent, lending.peakBorrowedConcurrent, lending.unlentConcurrentObserved, lending.unlentTokensObserved], [3, 2, 1, 1_200]);
  });

  test("takes the medians of the comparisons, and keeps each seed's without its per-class detail", () => {
    const { comparisons } = summaryOf(rows).summary;
    assert.deepEqual([comparisons.interactiveTtftP95RatioVsDirectMedian, comparisons.interactiveGoodputRatioVsDirectMedian, comparisons.batchBorrowWindowRatioVsStaticMedian], [0.05, 3, 3]);
    assert.deepEqual(comparisons.perSeed, rows.map((row) => ({ seed: row.seed, ...row.comparison, interactive: undefined, batch: undefined })));
    const written: unknown = JSON.parse(JSON.stringify(comparisons.perSeed[0]));
    assert.ok(typeof written === "object" && written !== null && !("interactive" in written) && !("batch" in written) && "traceHash" in written);
  });

  test("the proof is over the seeds that ran, against the seeds the run was asked for", () => {
    const whole = summaryOf(rows);
    assert.equal(whole.proof.passed, true);
    assert.deepEqual(whole.proof.hypotheses, { h1: true, h2: true, h3: true, h4a: true, h4b: true, h4: true });
    // The summary's own `passed` is this proof's and nothing else's.
    assert.equal(whole.summary.localContentionProof, whole.proof);
    assert.equal(whole.summary.passed, true);
    // A sweep that stopped early does not carry the seeds it claimed.
    const stopped = summaryOf(rows.slice(0, 3));
    assert.deepEqual(failedGates(stopped.proof), [["enoughSeeds", 3, 5]]);
    assert.equal(stopped.summary.passed, false);
    // No more than the publication count is required, however many were asked for; fewer are, when fewer were.
    assert.deepEqual(summaryOf(rows, { seeds: [1, 2, 3, 4, 5, 6, 7] }).proof.checks.enoughSeeds.threshold, 5);
    assert.equal(summaryOf(rows.slice(0, 2), { seeds: [1, 2] }).proof.checks.enoughSeeds.threshold, 2);
  });

  test("one seed that is not valid and safe fails the sweep, and so does a lending arm that was no faster", async () => {
    const unsafe = await seedRow(5, { moflux: { interactive: { borrowedDeadlineAbandoned: 1 } } });
    const { proof, summary } = summaryOf([...rows.slice(0, 4), unsafe]);
    assert.deepEqual(failedGates(proof), [["everySeedValidAndSafe", 4, 5]]);
    assert.equal(summary.passed, false);
    const slow: SeedRow[] = [];
    for (const seed of SEEDS) slow.push(await seedRow(seed, { moflux: { ttftContention: 9_000 } }));
    assert.deepEqual(summaryOf(slow).proof.failed.map((entry) => entry.gate), ["h1InteractivePreserved"]);
  });

  test("keeps each seed's order, proof, arms and evidence", () => {
    const { results } = summaryOf(rows).summary;
    assert.equal(results.length, 5);
    for (const [index, row] of rows.entries()) {
      assert.deepEqual(Object.keys(results[index]), ["seed", "order", "proof", "arms", "evidence"]);
      assert.equal(results[index].proof, row.proof);
      assert.equal(results[index].arms, row.arms);
      assert.equal(results[index].evidence, row.evidence);
      assert.deepEqual([results[index].seed, results[index].order], [row.seed, row.order]);
    }
  });

  test("records the state of the fixture's credentials and every warm-up failure, and never a token", () => {
    const identity = fakeIdentity();
    const failure: WarmupDiagnostic = {
      seed: 5, arm: "moflux", pool: "local-moflux", workloadClass: "batch", warmupRequestIndex: 1, warmupRequestsPerClass: 5, attempt: 1, httpStatus: 401,
      responseBody: '{"error":"token expired"}', transportError: null, authTokenPresent: true, identity: "noisy", credential: identity.stateOf("noisy"),
      credentialRefreshedForThisAttempt: false, elapsedBenchmarkMs: 3_840_000, latencyMs: 12.5,
    };
    const warmupDiagnostics = [failure, { ...failure, attempt: 2, httpStatus: 200, credentialRefreshedForThisAttempt: true }];
    const { summary } = summaryOf(rows, { identity: identity.fixture, warmupDiagnostics });
    assert.deepEqual({ ...summary.diagnostics, note: "a note" }, {
      managedArmWarmupFailures: warmupDiagnostics,
      warmupFailureCount: 2,
      identityCredentialTtlSeconds: 3_600,
      identityCredentialRefreshSkewSeconds: 300,
      identityCredentials: { premium: identity.stateOf("premium"), noisy: identity.stateOf("noisy"), operator: identity.stateOf("operator") },
      note: "a note",
    });
    assert.equal(summary.diagnostics.managedArmWarmupFailures, warmupDiagnostics);
    assert.deepEqual(identity.calls, ["state premium", "state noisy", "state operator"]);
    assert.ok(!JSON.stringify(summary).includes("-token-"));
  });

  test("a run that stopped before the fixture started has no credentials to record", () => {
    const { diagnostics } = summaryOf(rows).summary;
    assert.deepEqual({ ...diagnostics, note: "a note" }, {
      managedArmWarmupFailures: [], warmupFailureCount: 0, identityCredentialTtlSeconds: null, identityCredentialRefreshSkewSeconds: null, identityCredentials: null, note: "a note",
    });
  });

  test("what stopped a run is recorded, and the scenario's id closes the summary", () => {
    const finished = summaryOf(rows).summary;
    assert.ok(!("error" in finished));
    assert.equal(finished.scenarioId, "4f03be20d3f2");
    const stopped = summaryOf(rows.slice(0, 1), { caughtError: new Error("moflux warm-up could not complete batch 1/5 (last HTTP 401)") }).summary;
    assert.deepEqual(Object.keys(stopped).slice(-3), ["results", "error", "scenarioId"]);
    assert.equal("error" in stopped && stopped.error, "moflux warm-up could not complete batch 1/5 (last HTTP 401)");
    // The id is of the experiment that was asked for, not of how far it got.
    assert.equal(stopped.scenarioId, "4f03be20d3f2");
    const other = summaryOf(rows, { seeds: [1, 2], model: "llama3.2:1b" }).summary;
    assert.equal(other.scenarioId, scenarioId({ workload: CONTENTION_WORKLOAD, policy: CONTENTION_POLICY, seeds: [1, 2], arms: ARMS, model: "llama3.2:1b" }));
    assert.notEqual(other.scenarioId, finished.scenarioId);
  });

  test("a run that stopped before its first seed is a summary of nothing, and does not pass", () => {
    const { proof, summary, armAggregate } = summaryOf([]);
    assert.deepEqual(failedGates(proof), [
      ["enoughSeeds", 0, 5],
      ["everySeedValidAndSafe", 0, 0],
      ["h1InteractivePreserved", { sloGoodputDeltaRpsMedian: null, descriptiveTtftP95RatioMedian: null, descriptiveGoodputRatioMedian: null }, { sloGoodputDeltaMinRps: 0.04, ttftSloMs: 5_000, latencySloMs: 30_000 }],
      ["h2BatchBorrowedIdleCapacity", { batchBorrowRatioMedian: null }, 1.2],
    ]);
    assert.equal(summary.passed, false);
    assert.deepEqual(summary.results, []);
    assert.deepEqual(summary.experiment.traceHashes, []);
    assert.deepEqual(summary.comparisons, { interactiveTtftP95RatioVsDirectMedian: null, interactiveGoodputRatioVsDirectMedian: null, batchBorrowWindowRatioVsStaticMedian: null, perSeed: [] });
    const { lending } = summary;
    assert.deepEqual([lending.seedsWithLending, lending.lendingEpisodesTotal, lending.restorationLatencyMsMedian, lending.occupancyRestorationLatencyMsMedian,
      lending.peakLentConcurrent, lending.peakBorrowedConcurrent, lending.unlentConcurrentObserved, lending.unlentTokensObserved, lending.leaseGap.sampleShareMedian],
    [0, 0, null, null, 0, 0, null, null, null]);
    assert.deepEqual(lending.demandReturn, []);
    assert.deepEqual([armAggregate.moflux.batch.logicalTotal, armAggregate.moflux.batch.successRate.n, armAggregate.moflux.batch.successRate.median], [0, 0, null]);
  });

  test("seeds without the lending arm's evidence total to none of it", () => {
    const { lending } = summaryOf(rows.map((row) => ({ ...row, evidence: {} }))).summary;
    assert.deepEqual({ ...lending.handoff, note: "a note" }, { abortedTotal: 0, committedTotal: 0, unsafeTotal: 0, indeterminateTotal: 0, proofCompleteSeeds: 0, note: "a note" });
    assert.deepEqual([lending.seedsWithLending, lending.seedsWithRestoration, lending.lendingEpisodesTotal, lending.restorationLatencyMsMedian, lending.leaseGap.sampleShareMedian], [0, 0, 0, null, null]);
    assert.deepEqual(lending.demandReturn, SEEDS.map((seed) => ({ seed })));
  });
});

describe("summaryTable", () => {
  test("is a row an arm: how each class fared over the seeds, and every refused admission", async () => {
    const rows: SeedRow[] = [];
    for (const seed of SEEDS) rows.push(await seedRow(seed));
    const { armAggregate } = summaryOf(rows);
    assert.deepEqual(summaryTable(["moflux", "direct"], armAggregate), [
      { arm: "moflux", interactiveSuccess: "90/100", interactiveTtftP95Ms: 300, interactiveGoodputRps: 0.3, batchSuccess: "30/60", batchBorrowCompleted: 6, rejections: 35 },
      { arm: "direct", interactiveSuccess: "90/100", interactiveTtftP95Ms: 6_000, interactiveGoodputRps: 0.1, batchSuccess: "30/60", batchBorrowCompleted: 4, rejections: 35 },
    ]);
  });

  test("an arm that never ran is a row of nothing", () => {
    assert.deepEqual(summaryTable(["static"], summaryOf([]).armAggregate), [
      { arm: "static", interactiveSuccess: "0/0", interactiveTtftP95Ms: null, interactiveGoodputRps: null, batchSuccess: "0/0", batchBorrowCompleted: null, rejections: 0 },
    ]);
  });
});
