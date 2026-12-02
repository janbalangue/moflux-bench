import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { summarizeAdmissionProvenance } from "../demo/admission-provenance-lib.ts";
import type { ProvenanceSample } from "../demo/admission-provenance-lib.ts";
import { capacityInvariantViolations } from "../demo/local-contention-invariants-lib.ts";
import { summarizeLendingEpisodes } from "../demo/local-contention-lending-lib.ts";
import { CONTENTION_WORKLOAD } from "../demo/local-contention-lib.ts";
import type { ContentionWorkload } from "../demo/local-contention-lib.ts";
import { summarizeArmClasses } from "../demo/local-contention-metrics-lib.ts";
import { armLine, armResult, loadgenArguments, managedArmEvidence, parseArms, parseSeeds, seedLine } from "../demo/local-contention-run-lib.ts";
import type { ArmLoadSummary } from "../demo/local-contention-run-lib.ts";
import { criticalWindowDigest, summarizeDemandTransitions } from "../demo/local-contention-timeline-lib.ts";
import { buildTrace } from "../load/trace-lib.ts";
import type { DrainSummary } from "../types/summary.ts";
import { RUN_START, at, loadSummary, sampleAt } from "./contention-support.ts";
import { LENDING_SAMPLES, armAt, controlPlaneEvidence, directAt, fakeIdentity, seedRow } from "./local-contention-runner-support.ts";

// Every expected value, message and line here was recorded from the code as it stood in the JavaScript
// local-contention runner at v0.54.0.

const MOFLUX = armAt("moflux", 18_116);
const STATIC = armAt("static", 18_115);
const DIRECT = directAt(11_436);
const TRACE = buildTrace({ ...CONTENTION_WORKLOAD, seed: 1 });

describe("parseSeeds", () => {
  test("reads numbers and ranges, each seed once, in the order first given", () => {
    assert.deepEqual(parseSeeds("1-5"), [1, 2, 3, 4, 5]);
    assert.deepEqual(parseSeeds("3,1-3, 5 ,5,,07"), [3, 1, 2, 5, 7]);
    assert.deepEqual(parseSeeds("0"), [0]);
    assert.deepEqual(parseSeeds("4-4"), [4]);
  });

  test("refuses a range that runs backwards, and anything that is not a whole number from zero up", () => {
    assert.throws(() => parseSeeds("5-1"), { message: "invalid seed range 5-1" });
    for (const raw of ["", ",", "a", "1.5", "-1", "1-2-3", "1e3x", "9007199254740993"]) {
      assert.throws(() => parseSeeds(raw), { message: "--seeds must contain non-negative integer seeds or ranges" }, raw);
    }
  });
});

describe("parseArms", () => {
  test("reads the arms, each once, in the order first given", () => {
    assert.deepEqual(parseArms("direct,static,moflux"), ["direct", "static", "moflux"]);
    assert.deepEqual(parseArms(" moflux , direct,,moflux"), ["moflux", "direct"]);
  });

  test("refuses an arm the benchmark does not have, and fewer than two", () => {
    assert.throws(() => parseArms("direct,nope"), { message: 'unknown local-contention arm "nope"' });
    for (const raw of ["", "moflux", "static,static"]) assert.throws(() => parseArms(raw), { message: "--arms must name at least two arms to compare" }, raw);
  });
});

describe("loadgenArguments", () => {
  const files = { traceFile: "/run/trace-seed-7.json", outFile: "/run/moflux-seed-7.json" };

  test("is the whole workload on the command line, with each class's identity for a managed arm", () => {
    const identity = fakeIdentity();
    assert.deepEqual(loadgenArguments({ seed: 7, arm: MOFLUX, target: "http://127.0.0.1:18116", ...files, model: "qwen3:0.6b", workload: CONTENTION_WORKLOAD, identity: identity.fixture }), [
      "--targets=http://127.0.0.1:18116",
      "--interactive-targets=http://127.0.0.1:18116",
      "--batch-targets=http://127.0.0.1:18116",
      "--interactive-model=qwen3:0.6b",
      "--batch-model=qwen3:0.6b",
      "--interactive-identity-token=premium-token-0",
      "--batch-identity-token=noisy-token-0",
      "--arm-label=local-contention-moflux",
      "--provider-api=openai",
      "--duration-ms=105000",
      "--seed=7",
      "--interactive-rps=0.25",
      "--interactive-start-ms=0",
      "--interactive-duration-ms=25000",
      "--interactive-input-chars=400",
      "--interactive-max-tokens=32",
      "--interactive-resume-start-ms=60000",
      "--interactive-resume-duration-ms=25000",
      "--interactive-resume-rps=0.5",
      "--batch-start-ms=25000",
      "--batch-duration-ms=60000",
      "--batch-rps=0.25",
      "--batch-input-chars=1600",
      "--batch-max-tokens=64",
      "--max-attempts=3",
      "--backoff-base-ms=500",
      "--size-distribution=uniform",
      "--interactive-size-sigma=0.75",
      "--batch-size-sigma=0",
      "--in-flight-ceiling=3000",
      "--window-ms=105000",
      "--temperature=0",
      "--emit-phase-samples=true",
      "--drain-idle-ms=90000",
      "--drain-max-ms=300000",
      "--drain-timeout-mode=fail",
      "--trace-file=/run/trace-seed-7.json",
      "--metrics-port=0",
      "--out=/run/moflux-seed-7.json",
    ]);
    assert.deepEqual(identity.calls, ["token premium", "token noisy"]);
  });

  test("the direct arm is given no identity, and its drain may censor", () => {
    const identity = fakeIdentity();
    const sent = loadgenArguments({ seed: 1, arm: DIRECT, target: "http://127.0.0.1:11436", ...files, model: "llama3.2:1b", workload: CONTENTION_WORKLOAD, identity: identity.fixture });
    assert.equal(sent.length, 37);
    assert.ok(!sent.some((argument) => argument.includes("identity-token")));
    assert.ok(sent.includes("--drain-timeout-mode=censor"));
    assert.ok(sent.includes("--arm-label=local-contention-direct"));
    assert.ok(sent.includes("--batch-model=llama3.2:1b"));
    assert.deepEqual(identity.calls, []);
  });

  test("a run's own length replaces the workload's", () => {
    const sent = loadgenArguments({ seed: 1, arm: STATIC, target: "http://127.0.0.1:18115", ...files, model: "qwen3:0.6b",
      workload: { ...CONTENTION_WORKLOAD, durationMs: 30_000 }, identity: fakeIdentity().fixture });
    assert.ok(sent.includes("--duration-ms=30000"));
    // The window the load generator reports over is the workload's, whatever the run's length.
    assert.ok(sent.includes("--window-ms=105000"));
    assert.ok(sent.includes("--drain-timeout-mode=fail"));
  });
});

describe("armResult", () => {
  const DRAIN: DrainSummary = { elapsedMs: 1_200, idleMs: 90_000, maxMs: 300_000, timeoutMode: "fail", outcome: "complete", cause: null, censoredTotal: 0,
    censoredByClass: { interactive: 0, batch: 0 }, censoredRequests: [] };
  const BINDING = { budgetLimited: 0, concurrencyLimited: 5, grantUnavailable: 0, tokenBoundShare: 0, exercisedTokenAwareness: false };
  const measured = loadSummary();
  const whole: ArmLoadSummary = { ...measured, trace: { hash: "the-load-generator's" }, drain: DRAIN, generatorSaturated: 2,
    classes: { interactive: measured.classes?.interactive, batch: { ...measured.classes?.batch, bindingConstraint: BINDING } } };

  test("is the arm, what it was offered, how its classes fared and how the run around it went", () => {
    const startingGrant = sampleAt(0);
    assert.deepEqual(armResult({
      arm: MOFLUX, loadgenSummary: whole, trace: TRACE, startingGrant, warmup: [{ latencyMs: 100 }, { latencyMs: 300 }, { latencyMs: 200 }], warmupRequestsPerClass: 5,
      runtimeResetAfterCensoredDrain: false, sampled: { samples: LENDING_SAMPLES, errors: ["Tyr moflux /stats returned HTTP 500"] },
    }), {
      arm: "moflux",
      managed: true,
      pool: "local-moflux",
      trace: { hash: "the-load-generator's" },
      startingGrant: startingGrant.classes,
      warmup: { requestsPerClass: 5, requests: 3, excludedFromMeasurement: true, latencyMsMedian: 200 },
      classes: summarizeArmClasses(whole),
      drain: DRAIN,
      runtimeResetAfterCensoredDrain: false,
      bindingConstraint: { interactive: null, batch: BINDING },
      generatorSaturated: 2,
      samples: 4,
      sampleErrors: 1,
    });
  });

  test("what a summary lacks reads as none of it, and the trace's hash is then the runner's own", () => {
    const entry = armResult({
      arm: DIRECT, loadgenSummary: measured, trace: TRACE, startingGrant: null, warmup: [], warmupRequestsPerClass: 1,
      runtimeResetAfterCensoredDrain: true, sampled: { samples: [], errors: [] },
    });
    assert.deepEqual({ ...entry, classes: "summarized" }, {
      arm: "direct", managed: false, pool: null, trace: { hash: TRACE.hash }, startingGrant: null,
      warmup: { requestsPerClass: 1, requests: 0, excludedFromMeasurement: true, latencyMsMedian: null },
      classes: "summarized", drain: null, runtimeResetAfterCensoredDrain: true, bindingConstraint: { interactive: null, batch: null }, generatorSaturated: 0,
      samples: 0, sampleErrors: 0,
    });
    assert.deepEqual(entry.classes, summarizeArmClasses(measured));
    assert.equal(armResult({ arm: DIRECT, loadgenSummary: { classes: null, trace: null }, trace: TRACE, startingGrant: null, warmup: [], warmupRequestsPerClass: 1,
      runtimeResetAfterCensoredDrain: false, sampled: { samples: [], errors: [] } }).trace.hash, TRACE.hash);
  });
});

describe("managedArmEvidence", () => {
  const LOAD = loadSummary();
  const evidenceOf = (change: { samples?: readonly ReturnType<typeof sampleAt>[]; provenanceSamples?: ProvenanceSample[]; workload?: ContentionWorkload } = {}) => {
    const asked: unknown[][] = [];
    const made = managedArmEvidence({
      arm: MOFLUX, sampled: { samples: change.samples ?? LENDING_SAMPLES, provenanceSamples: change.provenanceSamples ?? [] }, startedAt: RUN_START, trace: TRACE,
      loadgenSummary: LOAD, workload: change.workload ?? CONTENTION_WORKLOAD,
      collectControlPlaneEvidence: async (...given) => { asked.push(given); return controlPlaneEvidence(given[0]); },
    });
    return { made, asked };
  };

  test("is what the samples say about invariants, lending and the return of demand, with what the control plane says", async () => {
    const { made, asked } = evidenceOf();
    const { armEvidence, capacity } = await made;
    const admissionProvenance = summarizeAdmissionProvenance([], { pool: "local-moflux" });
    const { demandTransitions, ...invariants } = capacityInvariantViolations(LENDING_SAMPLES, { admissionProvenance, startedAtEpochMs: RUN_START });
    const controlPlane = controlPlaneEvidence(MOFLUX);
    assert.deepEqual(Object.keys(armEvidence), ["invariants", "demandTransitions", "admissionProvenance", "lending", "demandReturn", "criticalWindow",
      "pool", "restorationClaim", "tyrRestoration", "latchfloEpisodes", "unlentGauges", "deadlineCost", "handoff"]);
    assert.deepEqual(armEvidence, {
      invariants,
      demandTransitions,
      admissionProvenance,
      lending: summarizeLendingEpisodes(LENDING_SAMPLES),
      demandReturn: summarizeDemandTransitions({ samples: LENDING_SAMPLES, trace: TRACE, loadgenSummary: LOAD, workload: CONTENTION_WORKLOAD, startedAtEpochMs: RUN_START }),
      // Ten seconds either side of the interactive class's return, which the workload places at 60 s.
      criticalWindow: criticalWindowDigest(LENDING_SAMPLES, { fromMs: 50_000, toMs: 70_000 }),
      ...controlPlane,
    });
    assert.equal(armEvidence.lending.lendingEpisodes, 1);
    assert.equal(armEvidence.lending.restorationLatencyMsMedian, 250);
    assert.equal(armEvidence.demandReturn.benchmarkMarkedActiveAtMs, 60_000);
    assert.equal(armEvidence.criticalWindow.samples, 2);
    assert.ok(!("demandTransitions" in armEvidence.invariants));
    // The control plane is asked once, for this arm, its load and its start.
    assert.deepEqual(asked, [[MOFLUX, LOAD, RUN_START]]);

    // The capacity file keeps every sample, and the invariants whole.
    assert.deepEqual(Object.keys(capacity), ["samples", "invariants", "lending", "demandReturn", "criticalWindow", "controlPlane"]);
    assert.equal(capacity.samples, LENDING_SAMPLES);
    assert.deepEqual(capacity.invariants, { demandTransitions, ...invariants });
    assert.deepEqual(capacity.controlPlane, controlPlane);
    assert.equal(capacity.lending, armEvidence.lending);
    assert.equal(capacity.demandReturn, armEvidence.demandReturn);
    assert.equal(capacity.criticalWindow, armEvidence.criticalWindow);
  });

  test("the window it digests follows the workload's own return of the interactive class", async () => {
    const workload = { ...CONTENTION_WORKLOAD, interactiveResumeStartMs: 30_000 };
    const { armEvidence } = await evidenceOf({ workload }).made;
    assert.deepEqual(armEvidence.criticalWindow, criticalWindowDigest(LENDING_SAMPLES, { fromMs: 20_000, toMs: 40_000 }));
    assert.deepEqual(armEvidence.demandReturn, summarizeDemandTransitions({ samples: LENDING_SAMPLES, trace: TRACE, loadgenSummary: LOAD, workload, startedAtEpochMs: RUN_START }));
  });

  test("a provenance ring the sampler kept is summarized for the arm's pool, and checked against the samples", async () => {
    const provenanceSamples: ProvenanceSample[] = [{ observedAt: at(0), replicas: [{ port: 18_116, "local-moflux": { admissionProvenance: { nextSequence: 4, dropped: 0, captureFailures: 0, retained: 0, events: [] } } }] }];
    const { armEvidence, capacity } = await evidenceOf({ provenanceSamples }).made;
    const admissionProvenance = summarizeAdmissionProvenance(provenanceSamples, { pool: "local-moflux" });
    assert.deepEqual(armEvidence.admissionProvenance, admissionProvenance);
    assert.deepEqual(capacity.invariants, capacityInvariantViolations(LENDING_SAMPLES, { admissionProvenance, startedAtEpochMs: RUN_START }));
  });

  test("an arm that was never sampled has evidence of nothing, not none", async () => {
    const { armEvidence } = await evidenceOf({ samples: [] }).made;
    assert.equal(armEvidence.lending.lendingEpisodes, 0);
    assert.equal(armEvidence.invariants.samples, 0);
    assert.equal(armEvidence.handoff.committed, 1);
  });

  test("a control plane that cannot be read stops it", async () => {
    await assert.rejects(() => managedArmEvidence({
      arm: STATIC, sampled: { samples: LENDING_SAMPLES, provenanceSamples: [] }, startedAt: RUN_START, trace: TRACE, loadgenSummary: LOAD, workload: CONTENTION_WORKLOAD,
      collectControlPlaneEvidence: async () => { throw new Error("Tyr static /stats returned HTTP 500"); },
    }), { message: "Tyr static /stats returned HTTP 500" });
  });
});

describe("armLine", () => {
  test("says how each class fared, with the interactive class's TTFT p95 and every refused admission", () => {
    assert.equal(armLine(3, "moflux", summarizeArmClasses(loadSummary())), "seed 3 arm moflux: interactive 18/20 (ttft p95 300ms), batch 6/12, rejections 7");
  });

  test("says so when no interactive request gave a first token", () => {
    const silent = loadSummary({ interactive: { success: 0, phaseSamples: [] }, batchSuccess: 12 });
    assert.equal(armLine(1, "direct", summarizeArmClasses(silent)), "seed 1 arm direct: interactive 0/20 (ttft p95 no samples), batch 12/12, rejections 7");
  });
});

describe("seedLine", () => {
  test("says what the comparison and the lending arm's episodes came to, and whether the seed is evidence", async () => {
    const row = await seedRow(2);
    assert.equal(seedLine({ seed: 2, comparison: row.comparison, lending: row.evidence.moflux.lending, proof: row.proof }),
      "seed 2: interactive contention ttft p95 ratio 0.05 (moflux/direct), batch borrow ratio 3 (moflux/static), lend=1 needRestore=1 restored=1 occupancyRestoreMs=250, seed proof=pass");
  });

  test("says FAIL for a seed that is not, and null for what could not be compared", async () => {
    // A request abandoned at a borrowed-slot deadline: the run measured a pool it did not configure.
    const row = await seedRow(4, { moflux: { interactive: { borrowedDeadlineAbandoned: 1 } } });
    assert.deepEqual(row.proof.failed.map((entry) => entry.gate), ["noDeadlineAbandonments"]);
    assert.equal(seedLine({ seed: 4, comparison: { interactiveTtftP95RatioVsDirect: null, batchBorrowWindowRatioVsStatic: null },
      lending: { lendingEpisodes: 0, restorationRequiredEpisodes: 0, restorationEpisodes: 0, occupancyRestorationLatencyMsMedian: null }, proof: row.proof }),
    "seed 4: interactive contention ttft p95 ratio null (moflux/direct), batch borrow ratio null (moflux/static), lend=0 needRestore=0 restored=0 occupancyRestoreMs=null, seed proof=FAIL");
  });
});
