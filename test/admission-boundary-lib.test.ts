import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ADMISSION_BOUNDARY_BAND_REQUESTS,
  ADMISSION_BOUNDARY_PROFILES,
  admissionBoundaryAnalysis,
  classifyReturnWindow,
  describePaired,
  returnWindow,
} from "../demo/admission-boundary-lib.ts";
import type { ReturnWindowCounts } from "../demo/admission-boundary-lib.ts";
import type { VllmSeedRow } from "../types/vllm.ts";

const ARMS = ["vllm-fcfs", "vllm-priority", "static", "moflux"];
const SEEDS = [1, 2, 3, 4, 5];
const workload = { profile: "metal-long-context-v1", interactiveResumeStartMs: 60_000, interactiveResumeDurationMs: 25_000 };
const window = returnWindow(workload);

describe("returnWindow", () => {
  test("the preregistered profiles and the two-request band", () => {
    assert.deepEqual(ADMISSION_BOUNDARY_PROFILES, { boundary8: "admission-8-unlent-2", boundary4: "unlent-concurrency-1" });
    assert.ok(Object.isFrozen(ADMISSION_BOUNDARY_PROFILES));
    assert.equal(ADMISSION_BOUNDARY_BAND_REQUESTS, 2);
  });

  test("is the workload's second interactive window, by trace arrival time", () => {
    assert.deepEqual(window, { fromMs: 60_000, toMs: 85_000, durationMs: 25_000 });
    assert.ok(Object.isFrozen(window));
    assert.deepEqual(returnWindow({ interactiveResumeStartMs: "1000", interactiveResumeDurationMs: "500" }), { fromMs: 1_000, toMs: 1_500, durationMs: 500 });
    assert.deepEqual(returnWindow({ interactiveResumeStartMs: 0, interactiveResumeDurationMs: 1 }), { fromMs: 0, toMs: 1, durationMs: 1 });
  });

  test("a workload without a second window is refused", () => {
    for (const value of [undefined, null, {}, { interactiveResumeStartMs: 60_000 }, { interactiveResumeStartMs: 60_000, interactiveResumeDurationMs: 0 },
      { interactiveResumeStartMs: 60_000, interactiveResumeDurationMs: -5 }, { interactiveResumeStartMs: "", interactiveResumeDurationMs: 5 },
      { interactiveResumeStartMs: Number.NaN, interactiveResumeDurationMs: 5 }, { interactiveResumeStartMs: 5, interactiveResumeDurationMs: "soon" }]) {
      assert.throws(() => returnWindow(value), { message: "workload has no interactive return window" }, JSON.stringify(value));
    }
  });
});

describe("classifyReturnWindow", () => {
  const trace = { hash: "trace-hash", entries: [
    { id: "interactive-1", class: "interactive", arrivalMs: 10_000 },
    { id: "batch-1", class: "batch", arrivalMs: 61_000 },
    ...Array.from({ length: 6 }, (_, index) => ({ id: `interactive-resume-${index + 1}`, class: "interactive", arrivalMs: 60_000 + index * 4_000 })),
    { id: "interactive-late", class: "interactive", arrivalMs: 85_000 },
  ] };
  const loadgen = { trace: { hash: "trace-hash" }, classes: { interactive: {
    phaseSamples: [
      { arrivalMs: 10_000, ttftMs: 100, latencyMs: 900 },
      { arrivalMs: 60_000, ttftMs: 400, latencyMs: 1_500 },
      { arrivalMs: 64_000, ttftMs: 5_000, latencyMs: 6_000 },
      { arrivalMs: 68_000, ttftMs: 5_001, latencyMs: 6_000 },
      { arrivalMs: 72_000, ttftMs: 300, latencyMs: 30_001 },
    ],
    localRejectSnapshots: [
      { requestId: "interactive-resume-5", requestClass: "interactive" },
      { requestId: "interactive-1", requestClass: "interactive" },
    ],
  } } };

  test("counts each arrival in the window once: met the SLO, completed slowly, refused, or otherwise unserved", () => {
    const counts = classifyReturnWindow({ trace, loadgen, window });
    assert.deepEqual(counts, { arrivals: 6, metSlo: 2, slowCompleted: 2, rejectedAtAdmission: 1, otherUnserved: 1 });
    assert.deepEqual(Object.keys(counts), ["arrivals", "metSlo", "slowCompleted", "rejectedAtAdmission", "otherUnserved"]);
    assert.ok(Object.isFrozen(counts));
  });

  test("the window includes its first millisecond and excludes its last", () => {
    const at = (arrivalMs: number) => classifyReturnWindow({ trace: { entries: [{ id: "a", class: "interactive", arrivalMs }] }, loadgen: null, window }).arrivals;
    assert.deepEqual([at(59_999), at(60_000), at(84_999), at(85_000)], [0, 1, 1, 0]);
  });

  test("the SLO limits can be given, and a limit is met when exactly reached", () => {
    const strict = { interactiveSloTtftMaxMs: 400, interactiveSloLatencyMaxMs: 1_500 };
    assert.deepEqual(classifyReturnWindow({ trace, loadgen, window, thresholds: strict }), { arrivals: 6, metSlo: 1, slowCompleted: 3, rejectedAtAdmission: 1, otherUnserved: 1 });
    assert.equal(classifyReturnWindow({ trace, loadgen, window, thresholds: { interactiveSloTtftMaxMs: 399, interactiveSloLatencyMaxMs: 1_500 } }).metSlo, 0);
  });

  test("a refusal counts once per request, and only for an interactive arrival of the window", () => {
    const refusals = (localRejectSnapshots: { requestId?: unknown; requestClass?: unknown }[]) => classifyReturnWindow({ trace,
      loadgen: { classes: { interactive: { localRejectSnapshots } } }, window });
    assert.deepEqual(refusals([{ requestId: "interactive-resume-5", requestClass: "interactive" }, { requestId: "interactive-resume-5", requestClass: "interactive" },
      { requestId: "interactive-resume-6", requestClass: "batch" }, { requestId: "interactive-late", requestClass: "interactive" }, { requestClass: "interactive" }]),
      { arrivals: 6, metSlo: 0, slowCompleted: 0, rejectedAtAdmission: 1, otherUnserved: 5 });
  });

  test("an arm that recorded nothing leaves every arrival unserved", () => {
    const none = { arrivals: 6, metSlo: 0, slowCompleted: 0, rejectedAtAdmission: 0, otherUnserved: 6 };
    for (const summary of [null, undefined, {}, { classes: null }, { classes: { interactive: null } }, { classes: { interactive: { phaseSamples: null, localRejectSnapshots: null } } }]) {
      assert.deepEqual(classifyReturnWindow({ trace, loadgen: summary, window }), none, JSON.stringify(summary));
    }
    assert.deepEqual(classifyReturnWindow({ trace: null, loadgen: null, window }), { arrivals: 0, metSlo: 0, slowCompleted: 0, rejectedAtAdmission: 0, otherUnserved: 0 });
  });

  test("entries and samples that are missing or have no arrival time are passed over", () => {
    assert.deepEqual(classifyReturnWindow({ trace: { entries: [null, undefined, {}, { class: "interactive" }, { class: "interactive", arrivalMs: "61000", id: "a" }] },
      loadgen: { classes: { interactive: { phaseSamples: [null, {}, { arrivalMs: "61000", ttftMs: "100", latencyMs: "200" }], localRejectSnapshots: [null, undefined] } } }, window }),
      { arrivals: 1, metSlo: 1, slowCompleted: 0, rejectedAtAdmission: 0, otherUnserved: 0 });
  });

  test("more completions and refusals than arrivals means the evidence does not belong to the trace", () => {
    assert.throws(() => classifyReturnWindow({ trace: { entries: [] }, loadgen, window }), { message: "more completions and rejections than planned arrivals in the return window" });
  });
});

describe("describePaired", () => {
  const readings = { higher: "up", within: "same", lower: "down" };
  const paired = (values: (number | null)[]) => describePaired(values.map((value, index) => ({ seed: index + 1, value })), readings);

  test("a median of two requests either way is a difference", () => {
    assert.equal(paired([2, 2, 2, -9, 0]).reading, "up");
    assert.equal(paired([1, 1, 1, 9, 9]).reading, "same");
    assert.equal(paired([-1, -1, -1, -9, -9]).reading, "same");
    assert.equal(paired([-2, -2, -2, 0, 0]).reading, "down");
    assert.equal(paired([1, 3]).reading, "up");
  });

  test("reports the median, mean and sum with each seed's row", () => {
    const result = paired([0, -5, 1, 3, -6]);
    assert.deepEqual(result, { bySeed: [0, -5, 1, 3, -6].map((value, index) => ({ seed: index + 1, value })), median: 0, mean: -1.4, sum: -7, reading: "same" });
    assert.deepEqual(Object.keys(result), ["bySeed", "median", "mean", "sum", "reading"]);
    assert.equal(paired([1, 1, 2]).mean, 1.333);
  });

  test("a missing seed makes the median unavailable but keeps the mean and sum of the rest", () => {
    assert.deepEqual(paired([null, 1, 1, 1, 5]), { bySeed: [null, 1, 1, 1, 5].map((value, index) => ({ seed: index + 1, value })), median: null, mean: 2, sum: 8, reading: "unavailable" });
    assert.deepEqual(paired([]), { bySeed: [], median: null, mean: null, sum: null, reading: "unavailable" });
    assert.deepEqual(paired([null]), { bySeed: [{ seed: 1, value: null }], median: null, mean: null, sum: null, reading: "unavailable" });
  });

  test("returns frozen copies of the rows it was given", () => {
    const rows = [{ seed: 1, value: 3, note: "kept" }];
    const result = describePaired(rows, readings);
    assert.deepEqual(result.bySeed, rows);
    assert.notEqual(result.bySeed[0], rows[0]);
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.bySeed) && Object.isFrozen(result.bySeed[0]));
    assert.equal(Object.isFrozen(rows[0]), false);
  });
});

// Synthetic paired sweeps with known per-seed SLO counts.
const sloCounts: Record<"boundary8" | "boundary4", Record<string, number[]>> = {
  boundary8: { "vllm-fcfs": [4, 8, 10, 1, 12], "vllm-priority": [8, 14, 10, 12, 16], static: [9, 13, 10, 12, 13], moflux: [9, 15, 9, 14, 16] },
  boundary4: { "vllm-fcfs": [4, 9, 10, 0, 12], "vllm-priority": [9, 13, 10, 12, 17], static: [9, 13, 10, 12, 13], moflux: [5, 10, 9, 11, 13] },
};

/** A sweep summary a test can change before it is analyzed. */
interface SweepFixture {
  backend: string;
  backendAvailability?: object;
  runtime: Record<string, unknown> & { platform: Record<string, unknown> };
  experiment: { policy: { profile: string }; workload: typeof workload; seeds?: number[]; engine: Record<string, unknown> };
  admissionBoundary?: { passed: boolean; seedsMeeting: number; requiredSeeds: number; bySeed: unknown[] };
  proof: { status: string; valid: boolean; medians: object };
  results: VllmSeedRow[];
}

function summary(sweep: "boundary8" | "boundary4", hash: (seed: number) => string = (seed) => `trace-${seed}`): SweepFixture {
  return {
    backend: "metal",
    runtime: { mofluxBench: "0.49.0", platform: { platform: "darwin", arch: "arm64", macosVersion: "27.0", appleChip: "Apple M1", systemMemoryBytes: 17_179_869_184 },
      tyr: "0.33.0", latchflo: "0.19.0", vllm: "0.29.0", vllmMetal: "0.29.0", model: "m", resolvedModelRevision: "r" },
    experiment: { policy: { profile: ADMISSION_BOUNDARY_PROFILES[sweep] }, workload, seeds: [...SEEDS],
      engine: { maxNumSeqs: 4, maxModelLen: 4_096, gpuMemoryUtilization: 0.4, prefixCaching: false, pagedAttention: true, blockSize: 16, numGpuBlocksOverride: 320 } },
    ...(sweep === "boundary8" ? { admissionBoundary: { passed: true, seedsMeeting: 5, requiredSeeds: 3, bySeed: [] } } : {}),
    proof: { status: "pass", valid: true, medians: { priorityGoodputDeltaVsFcfsRps: 0.1 } },
    results: SEEDS.map((seed, index): VllmSeedRow => ({
      seed,
      comparison: { batchBorrowGoodputRps: { static: 0.057, moflux: 0.114 } },
      evidence: { moflux: { recovery: { floorRestorationLatencyMs: 500, occupancyRestorationLatencyMs: 5_000 } } },
      arms: Object.fromEntries(ARMS.map((arm) => [arm, {
        trace: { hash: hash(seed) },
        classes: { interactive: { windows: { contention: { sloGoodputRps: sloCounts[sweep][arm][index] / 25, ttftP50Ms: 450.04, ttftP95Ms: 5_100 } } } },
        vllm: { preemptions: { delta: 1 }, phases: { contention: { waiting: { max: 2 } } }, gauges: { kvCacheUsage: { max: 0.98 } }, histograms: { itl: { mean: 0.12 } } },
        hostPressure: { pagesDuringArm: { pageins: 100 } },
      }])),
    })),
  };
}
const classified = (metSlo: number): ReturnWindowCounts => ({ arrivals: 17, metSlo, slowCompleted: 1, rejectedAtAdmission: 16 - metSlo, otherUnserved: 0 });
const missesFor = (counts: typeof sloCounts = sloCounts) => Object.fromEntries(Object.entries(counts).map(([sweep, arms]) =>
  [sweep, Object.fromEntries(Object.entries(arms).map(([arm, values]) => [arm, Object.fromEntries(values.map((metSlo, index) => [SEEDS[index], classified(metSlo)]))]))]));
const analyze = (boundary8: SweepFixture = summary("boundary8"), boundary4: SweepFixture = summary("boundary4"), misses = missesFor()) =>
  admissionBoundaryAnalysis({ boundary8, boundary4, misses });
const sweep = (which: "boundary8" | "boundary4", change: (fixture: SweepFixture) => void) => { const fixture = summary(which); change(fixture); return fixture; };

describe("admissionBoundaryAnalysis", () => {
  test("computes the two preregistered outcomes from the paired SLO counts", () => {
    const analysis = analyze();
    assert.deepEqual(Object.keys(analysis), ["schemaVersion", "preregistration", "unit", "seeds", "manipulationCheck", "validity", "primary1", "primary2", "misses",
      "secondary", "drift", "note"]);
    assert.deepEqual([analysis.schemaVersion, analysis.preregistration, analysis.seeds], [1, "demo/ADMISSION-BOUNDARY.md", SEEDS]);
    assert.equal(analysis.unit, "requests meeting the interactive SLO per 25-second return window, paired by seed");
    assert.deepEqual(analysis.primary1, { statistic: "S(moflux) - S(vllm-priority) at boundary 8",
      bySeed: [[9, 8], [15, 14], [9, 10], [14, 12], [16, 16]].map(([moflux, priority], index) => ({ seed: index + 1, moflux, "vllm-priority": priority, value: moflux - priority })),
      median: 1, mean: 0.6, sum: 3, reading: "no-measurable-difference" });
    assert.equal(analysis.primary2.statistic, "[S(arm) - S(vllm-priority)] at boundary 8 minus the same at boundary 4");
    assert.deepEqual(analysis.primary2.moflux, { bySeed: [[1, -4], [1, -3], [-1, -1], [2, -1], [0, -4]].map(([boundary8, boundary4], index) =>
      ({ seed: index + 1, boundary8, boundary4, value: boundary8 - boundary4 })), median: 4, mean: 3.2, sum: 16, reading: "toward-or-past-priority" });
    assert.deepEqual([analysis.primary2.static.bySeed.map(({ value }) => value), analysis.primary2.static.reading], [[1, -1, 0, 0, 1], "no-measurable-change"]);
    assert.ok(Object.isFrozen(analysis) && Object.isFrozen(analysis.primary1) && Object.isFrozen(analysis.primary2) && Object.isFrozen(analysis.validity));
  });

  test("reports the drift of the unmanaged arms between the sweeps and MoFlux against static", () => {
    const analysis = analyze();
    assert.deepEqual(Object.keys(analysis.drift), ["vllm-fcfs", "vllm-priority"]);
    assert.deepEqual(analysis.drift["vllm-priority"], { bySeed: [-1, 1, 0, 0, -1].map((value, index) => ({ seed: index + 1, value })), median: 0, mean: -0.2, sum: -1,
      reading: "within-one-request" });
    assert.deepEqual([analysis.drift["vllm-fcfs"].bySeed.map(({ value }) => value), analysis.drift["vllm-fcfs"].reading], [[0, -1, 0, 1, 0], "within-one-request"]);
    assert.deepEqual([analysis.secondary.mofluxMinusStaticAtBoundary8.bySeed.map(({ value }) => value), analysis.secondary.mofluxMinusStaticAtBoundary8.sum,
      analysis.secondary.mofluxMinusStaticAtBoundary8.reading], [[0, 2, -1, 2, 3], 6, "moflux-higher"]);
    assert.deepEqual(analysis.secondary.hypothesisMedians, { boundary8: { priorityGoodputDeltaVsFcfsRps: 0.1 }, boundary4: { priorityGoodputDeltaVsFcfsRps: 0.1 } });
  });

  test("tabulates every arm's return-window counts and their totals", () => {
    const { misses } = analyze();
    assert.deepEqual([Object.keys(misses), Object.keys(misses.boundary8)], [["boundary8", "boundary4"], ARMS]);
    assert.deepEqual(misses.boundary8.moflux.bySeed[0], { seed: 1, arrivals: 17, metSlo: 9, slowCompleted: 1, rejectedAtAdmission: 7, otherUnserved: 0 });
    assert.deepEqual(misses.boundary8.moflux.totals, { arrivals: 85, metSlo: 63, slowCompleted: 5, rejectedAtAdmission: 17, otherUnserved: 0 });
    assert.deepEqual(misses.boundary4["vllm-fcfs"].totals, { arrivals: 85, metSlo: 35, slowCompleted: 5, rejectedAtAdmission: 45, otherUnserved: 0 });
  });

  test("copies each arm's secondary metrics and MoFlux's restoration times", () => {
    const { secondary } = analyze();
    assert.deepEqual([Object.keys(secondary.byArm), Object.keys(secondary.byArm.boundary4)], [["boundary8", "boundary4"], ARMS]);
    assert.deepEqual(secondary.byArm.boundary8.moflux[0], { seed: 1, ttftP50Ms: 450, ttftP95Ms: 5_100, preemptions: 1, contentionWaitingPeak: 2, kvCacheUsagePeak: 0.98,
      batchBorrowGoodputRps: 0.114, itlMeanMs: 120, pageins: 100 });
    assert.equal(secondary.byArm.boundary8["vllm-priority"][4].batchBorrowGoodputRps, null);
    assert.deepEqual(secondary.mofluxRestoration, { boundary8: SEEDS.map((seed) => ({ seed, floorRestorationLatencyMs: 500, occupancyRestorationLatencyMs: 5_000 })),
      boundary4: SEEDS.map((seed) => ({ seed, floorRestorationLatencyMs: 500, occupancyRestorationLatencyMs: 5_000 })) });
    const bare = analyze(sweep("boundary8", (fixture) => { for (const row of fixture.results) row.arms = Object.fromEntries(ARMS.map((arm) => [arm, {
      trace: row.arms?.[arm]?.trace, classes: { interactive: { windows: { contention: { sloGoodputRps: row.arms?.[arm]?.classes?.interactive?.windows?.contention?.sloGoodputRps } } } } }])); }));
    assert.deepEqual(bare.secondary.byArm.boundary8.static[2], { seed: 3, ttftP50Ms: null, ttftP95Ms: null, preemptions: null, contentionWaitingPeak: null,
      kvCacheUsagePeak: null, batchBorrowGoodputRps: 0.057, itlMeanMs: null, pageins: null });
  });

  test("records what makes the pair comparable", () => {
    const boundary8 = summary("boundary8");
    const { validity, manipulationCheck } = analyze(boundary8);
    assert.equal(manipulationCheck, boundary8.admissionBoundary);
    assert.deepEqual({ ...validity, runtime: null }, { boundary8ProofStatus: "pass", boundary4ProofStatus: "pass", bothSweepsValid: true, runtimeMatches: true,
      runtimeMismatches: [], runtime: null, interpretable: true, inconclusiveReasons: [], traceHashesMatch: true });
    assert.deepEqual(validity.runtime.boundary8, { backend: "metal", mofluxBench: "0.49.0", tyr: "0.33.0", latchflo: "0.19.0", vllm: "0.29.0", vllmMetal: "0.29.0",
      model: "m", resolvedModelRevision: "r", "platform.platform": "darwin", "platform.arch": "arm64", "platform.macosVersion": "27.0", "platform.appleChip": "Apple M1",
      "platform.systemMemoryBytes": 17_179_869_184, "engine.maxNumSeqs": 4, "engine.maxModelLen": 4_096, "engine.gpuMemoryUtilization": 0.4,
      "engine.prefixCaching": false, "engine.pagedAttention": true, "engine.blockSize": 16, "engine.numGpuBlocksOverride": 320 });
    assert.deepEqual(Object.keys(validity.runtime.boundary8), Object.keys(validity.runtime.boundary4));
    assert.deepEqual(validity.runtime.boundary8, validity.runtime.boundary4);
  });

  test("keeps the statistics but withholds every reading when the evidence is inconclusive", () => {
    const cases: [string, SweepFixture, SweepFixture][] = [
      ["manipulation-check-failed-or-missing", sweep("boundary8", (fixture) => { if (fixture.admissionBoundary) fixture.admissionBoundary.passed = false; }), summary("boundary4")],
      ["manipulation-check-failed-or-missing", sweep("boundary8", (fixture) => { delete fixture.admissionBoundary; }), summary("boundary4")],
      ["invalid-sweep", sweep("boundary8", (fixture) => { fixture.proof.valid = false; }), summary("boundary4")],
      ["invalid-sweep", summary("boundary8"), sweep("boundary4", (fixture) => { fixture.proof.valid = false; })],
    ];
    for (const [reason, boundary8, boundary4] of cases) {
      const result = analyze(boundary8, boundary4);
      assert.deepEqual([result.validity.interpretable, result.validity.inconclusiveReasons], [false, [reason]]);
      assert.deepEqual([result.primary1.median, result.primary1.mean, result.primary1.sum, result.primary1.reading], [1, 0.6, 3, "inconclusive"]);
      assert.deepEqual([result.primary2.moflux.reading, result.primary2.static.reading, result.secondary.mofluxMinusStaticAtBoundary8.reading,
        result.drift["vllm-priority"].reading, result.drift["vllm-fcfs"].reading], Array.from({ length: 5 }, () => "inconclusive"));
      assert.ok(Object.isFrozen(result.primary2.moflux));
    }
    // A failed hypothesis is not a failed validity gate.
    assert.equal(analyze(sweep("boundary8", (fixture) => { fixture.proof.status = "fail"; })).validity.interpretable, true);
  });

  test("only the preregistered seeds 1 to 5 receive a reading", () => {
    const pilot = (which: "boundary8" | "boundary4") => sweep(which, (fixture) => { fixture.experiment.seeds = [3]; fixture.results = fixture.results.filter((row) => row.seed === 3); });
    const result = analyze(pilot("boundary8"), pilot("boundary4"));
    assert.deepEqual([result.seeds, result.validity.inconclusiveReasons, result.primary1.reading, result.primary1.median], [[3], ["requires-preregistered-seeds-1-5"], "inconclusive", -1]);
    assert.throws(() => analyze(pilot("boundary8")), { message: "the two sweeps must have identical planned seeds; analysis is inconclusive" });
    const shuffled = sweep("boundary8", (fixture) => { fixture.experiment.seeds = [5, 4, 3, 2, 1]; });
    assert.deepEqual([analyze(shuffled).seeds, analyze(shuffled).validity.interpretable], [SEEDS, true]);
  });

  test("an interrupted or duplicated sweep is refused, not narrowed to the seeds that survived", () => {
    const incomplete = { message: "boundary8: incomplete or duplicate results for planned seeds; analysis is inconclusive" };
    assert.throws(() => analyze(sweep("boundary8", (fixture) => { fixture.results = fixture.results.filter((row) => row.seed === 3); })), incomplete);
    assert.throws(() => analyze(sweep("boundary8", (fixture) => { fixture.results[4] = fixture.results[0]; })), incomplete);
    assert.throws(() => analyze(sweep("boundary8", (fixture) => { fixture.results[4] = { ...fixture.results[4], seed: 6 }; })), incomplete);
    assert.throws(() => analyze(summary("boundary8"), sweep("boundary4", (fixture) => { fixture.results.pop(); })),
      { message: "boundary4: incomplete or duplicate results for planned seeds; analysis is inconclusive" });
    const planned = { message: "boundary8: planned seeds must be nonempty, unique integers" };
    for (const seeds of [[1, 2, 3, 4, 4], [], [1, 2, 3, 4, 4.5], undefined]) {
      assert.throws(() => analyze(sweep("boundary8", (fixture) => { if (seeds) fixture.experiment.seeds = seeds; else delete fixture.experiment.seeds; })), planned, JSON.stringify(seeds));
    }
  });

  test("every recorded runtime control must be present and equal in both sweeps", () => {
    const controls: [string, (fixture: SweepFixture) => Record<string, unknown>, string[]][] = [
      ["", (fixture) => fixture.runtime, ["mofluxBench", "tyr", "latchflo", "vllm", "vllmMetal", "model", "resolvedModelRevision"]],
      ["platform.", (fixture) => fixture.runtime.platform, ["platform", "arch", "macosVersion", "appleChip", "systemMemoryBytes"]],
      ["engine.", (fixture) => fixture.experiment.engine, ["maxNumSeqs", "maxModelLen", "gpuMemoryUtilization", "prefixCaching", "pagedAttention", "blockSize", "numGpuBlocksOverride"]],
    ];
    for (const [prefix, section, keys] of controls) for (const key of keys) {
      const differing = analyze(summary("boundary8"), sweep("boundary4", (fixture) => { section(fixture)[key] = "changed"; }));
      assert.deepEqual([differing.validity.runtimeMatches, differing.validity.runtimeMismatches, differing.validity.inconclusiveReasons, differing.primary1.reading],
        [false, [`${prefix}${key}`], ["runtime-controls-differ-or-missing"], "inconclusive"], key);
      // Missing on both sides is not a match.
      const absent = analyze(sweep("boundary8", (fixture) => { delete section(fixture)[key]; }), sweep("boundary4", (fixture) => { delete section(fixture)[key]; }));
      assert.deepEqual([absent.validity.runtimeMismatches, absent.validity.runtime.boundary8[`${prefix}${key}`]], [[`${prefix}${key}`], null], key);
    }
    assert.deepEqual(analyze(summary("boundary8"), sweep("boundary4", (fixture) => { fixture.backend = "nvidia"; })).validity.runtimeMismatches, ["backend"]);
    const reordered = sweep("boundary4", (fixture) => { fixture.runtime.platform = Object.fromEntries(Object.entries(fixture.runtime.platform).reverse()); });
    assert.equal(analyze(summary("boundary8"), reordered).validity.runtimeMatches, true);
  });

  test("each sweep must be the profile and workload the preregistration names", () => {
    assert.throws(() => analyze(summary("boundary4")), { message: 'boundary-8 summary must be a admission-8-unlent-2 sweep, got "unlent-concurrency-1"' });
    assert.throws(() => analyze(summary("boundary8"), summary("boundary8")), { message: 'boundary-4 summary must be a unlent-concurrency-1 sweep, got "admission-8-unlent-2"' });
    assert.throws(() => admissionBoundaryAnalysis({ boundary8: {}, boundary4: summary("boundary4"), misses: missesFor() }),
      { message: "boundary-8 summary must be a admission-8-unlent-2 sweep, got null" });
    const unsuitable = { message: "boundary-8 summary must use metal-long-context-v1 without the availability protocol" };
    assert.throws(() => analyze(sweep("boundary8", (fixture) => { fixture.backendAvailability = {}; })), unsuitable);
    assert.throws(() => analyze(sweep("boundary8", (fixture) => { fixture.experiment.workload = { ...workload, profile: "metal-short-v1" }; })), unsuitable);
    assert.throws(() => analyze(summary("boundary8"), sweep("boundary4", (fixture) => { fixture.experiment.workload = { ...workload, interactiveResumeDurationMs: 30_000 }; })),
      { message: "the two sweeps use different return windows" });
    assert.throws(() => analyze(sweep("boundary8", (fixture) => { fixture.experiment.workload = { ...workload, interactiveResumeDurationMs: 0 }; })),
      { message: "workload has no interactive return window" });
  });

  test("paired seeds must have replayed the same trace in every arm", () => {
    const different = { message: "paired seeds must replay identical traces in every arm" };
    assert.throws(() => analyze(summary("boundary8"), summary("boundary4", (seed) => `other-${seed}`)), different);
    assert.throws(() => analyze(sweep("boundary8", (fixture) => { const arm = fixture.results[2].arms?.static; if (arm) delete arm.trace; })), different);
    assert.throws(() => analyze(summary("boundary8"), sweep("boundary4", (fixture) => { const arms = fixture.results[0].arms; if (arms) arms.moflux = null; })), different);
  });

  test("the raw classification must be there and agree with the summary's SLO goodput", () => {
    const wrong = missesFor();
    wrong.boundary8.moflux[3] = classified(10);
    assert.throws(() => analyze(summary("boundary8"), summary("boundary4"), wrong), { message: "boundary8 moflux seed 3: raw evidence counts 10 SLO requests, summary 9" });
    assert.throws(() => analyze(summary("boundary8"), summary("boundary4"), {}), { message: "missing return-window classification for boundary8 moflux seed 1" });
    const partial = missesFor();
    delete partial.boundary8["vllm-priority"][2];
    assert.throws(() => analyze(summary("boundary8"), summary("boundary4"), partial), { message: "missing return-window classification for boundary8 vllm-priority seed 2" });
    const unsummarized = sweep("boundary8", (fixture) => { const arm = fixture.results[0].arms?.moflux; if (arm) arm.classes = {}; });
    assert.throws(() => analyze(unsummarized), { message: "boundary8 moflux seed 1: raw evidence counts 9 SLO requests, summary null" });
  });
});
