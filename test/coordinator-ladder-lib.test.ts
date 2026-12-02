import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { armSensitivity, crossover } from "../demo/coordination-lib.ts";
import { pairedCrossover, pairedSensitivity } from "../demo/coordination-paired-lib.ts";
import { buildLadderReport, printLadderFindings, readSeedArms, seriesBySeed } from "../demo/coordinator-ladder-lib.ts";
import type { LadderReport, RungArm, RungArmFile, RungSeedPoint } from "../demo/coordinator-ladder-lib.ts";
import { sweepPercentileScope, sweepRuntime } from "../demo/seed-sweep-lib.ts";

// Every expected report value, table row and line here was recorded from these functions as they stood in the JavaScript coordinator-ladder script at v0.54.0.
// readSeedArms is the script's loop over a run's files, and reads fewer of them: only those of the arms the sweep
// aggregated. What it reads of an arm's file, and its two refusals, were recorded from that loop.

const SEEDS = [1, 2, 3];
const RUNGS = [0, 5, 20];

/** How an arm's admission decisions were timed at a rung: admitted ms, rejected ms, admitted samples, rejected samples. */
type Decisions = [number | null, number | null, number, number];

/** One seed's reading of an arm at one rung. Without `decisions`, the arm's admission decisions were not timed. */
function point(seed: number, latencyMs: number, ttftP50Ms: number, decisions: Decisions | null = null): RungSeedPoint {
  return {
    seed,
    coordinatorLatencyMs: latencyMs,
    ttftP50Ms,
    ttftP95Ms: ttftP50Ms * 2,
    successRate: 0.9,
    admissionDecisionAdmittedMs: decisions ? decisions[0] : null,
    admissionDecisionRejectedMs: decisions ? decisions[1] : null,
    admissionDecisionAdmittedSamples: decisions ? decisions[2] : null,
    admissionDecisionRejectedSamples: decisions ? decisions[3] : null,
    admissionDecisionSamples: decisions ? decisions[2] + decisions[3] : null,
  };
}

/** The middle of the seeds' values, or null where no seed has one. */
function middle(values: (number | null)[]): number | null {
  const known = values.flatMap((value) => (value === null ? [] : [value])).sort((a, b) => a - b);
  return known.length === 0 ? null : known[Math.floor(known.length / 2)];
}

/** An arm at one rung: each seed's reading, and the medians a sweep records for them. */
function rungArm(latencyMs: number, perSeed: RungSeedPoint[], onPath = 0): RungArm {
  const median = (read: (seed: RungSeedPoint) => number | null) => middle(perSeed.map(read));
  return {
    coordinatorLatencyMs: latencyMs,
    ttftP50Ms: median((seed) => seed.ttftP50Ms),
    ttftP95Ms: median((seed) => seed.ttftP95Ms),
    successRate: median((seed) => seed.successRate),
    admissionDecisionAdmittedMs: median((seed) => seed.admissionDecisionAdmittedMs),
    admissionDecisionRejectedMs: median((seed) => seed.admissionDecisionRejectedMs),
    admissionDecisionAdmittedSamples: median((seed) => seed.admissionDecisionAdmittedSamples),
    admissionDecisionRejectedSamples: median((seed) => seed.admissionDecisionRejectedSamples),
    admissionDecisionSamples: median((seed) => seed.admissionDecisionSamples),
    coordinatorOnAdmissionPath: onPath,
    perSeed,
  };
}

/** An arm at every rung, from each seed's time to first token and how its decisions were timed there. */
function arm(ttft: (seed: number, latencyMs: number) => number, decisions: ((latencyMs: number) => Decisions) | null = null, onPath = 0): RungArm[] {
  return RUNGS.map((latencyMs) =>
    rungArm(latencyMs, SEEDS.map((seed) => point(seed, latencyMs, ttft(seed, latencyMs), decisions ? decisions(latencyMs) : null)), onPath));
}

/** Redis pays the coordinator's distance on every admission: once in each decision, twice in time to first token. */
const remote = (latencyMs: number): Decisions => [0.2 + latencyMs, 0.1 + latencyMs, 100, 10];
/** MoFlux decides locally, at the same cost whatever the distance. */
const local = (): Decisions => [0.05, 0.02, 100, 10];
const redis = () => arm((seed, latencyMs) => 100 + seed + 2 * latencyMs, remote, 1);
const moflux = (base = 105) => arm((seed) => base + seed, local);
const mediansOnly = (rungs: RungArm[]): RungArm[] => rungs.map(({ perSeed, ...medians }) => medians);

/** Four arms: one never timed, one that made no coordinator calls, Redis degrading and MoFlux flat, ahead of Redis from 5ms. */
const crossing = () => new Map([
  ["baseline", arm((seed) => 90 + seed)],
  ["staticCap", arm((seed) => 95 + seed, () => [null, null, 0, 0])],
  ["redis", redis()],
  ["moflux", moflux()],
]);
/** MoFlux's seeds disagree about the direction of its slope. */
const WOBBLE = [0.5, -0.4, 0.1];
const undecided = () => new Map([["redis", redis()], ["moflux", arm((seed, latencyMs) => 105 + seed + WOBBLE[seed - 1] * latencyMs, local)]]);
/** Redis is slower at 5ms alone, so MoFlux leads there and nowhere after. */
const transient = () => new Map([["redis", arm((seed, latencyMs) => 100 + seed + (latencyMs === 5 ? 10 : 0), remote, 1)], ["moflux", moflux()]]);
/** MoFlux is behind at every rung. */
const never = () => new Map([["redis", redis()], ["moflux", moflux(150)]]);

type LadderState = Parameters<typeof buildLadderReport>[0];
const state = (ladder: Map<string, RungArm[]>, changes: Partial<LadderState> = {}): LadderState => ({
  ladder,
  rungDiagnostics: new Map(RUNGS.map((latencyMs) => [latencyMs, { adaptiveProof: null }])),
  generatedAt: "2026-12-01T00:00:00.000Z",
  ladderId: "20261201T000000Z",
  reanalyzed: false,
  resumed: false,
  capacityProfile: "",
  requireAdaptiveProof: false,
  runtime: { tyr: { version: "0.35.0" }, latchflo: { version: "0.20.1" } },
  percentileScope: "run",
  rungsMs: RUNGS,
  rungOrder: "ascending",
  rungsExecuted: RUNGS,
  seeds: "1-3",
  ...changes,
});
const report = (ladder: Map<string, RungArm[]>, changes: Partial<LadderState> = {}) => buildLadderReport(state(ladder, changes));
/** The seeds and rungs of each series. */
const shape = (series: ReturnType<typeof seriesBySeed>) => series.map((entry) => [entry.seed, entry.rungs.map((rung) => rung.coordinatorLatencyMs)]);

const FRAMING = "Redis atomic reserve total decision cost vs MoFlux synchronous decisionDuration excluding queue wait; admitted and rejected are reported separately.";

describe("readSeedArms", () => {
  /** An arm's summary as a current sweep writes it, as far as the ladder reads it. */
  const armFile = (arm: string, ttftP50: number, change: RungArmFile = {}): RungArmFile => ({
    arm,
    percentileScope: "run",
    coordinatorLadderRungMs: 5,
    classes: { interactive: { ttftMs: { p50: ttftP50, p95: ttftP50 * 2 }, successRate: 0.9 } },
    admissionDecision: { outcomes: { admitted: { decisionMsAvg: 0.2, decisions: 100 }, rejected: { decisionMsAvg: 0.1, decisions: 10 } }, totalDecisions: 110 },
    ...change,
  });
  /** What a seed's run lists, in the order a sweep writes it: its four arms, then its comparisons and its trace. */
  const listed = (seed: number) => ({
    baseline: `runs/x/baseline-seed-${seed}.json`,
    moflux: `runs/x/moflux-enforce-seed-${seed}.json`,
    staticCap: `runs/x/static-cap-seed-${seed}.json`,
    redis: `runs/x/redis-coordinated-seed-${seed}.json`,
    armComparisons: `runs/x/arm-comparisons-seed-${seed}.json`,
    trace: `runs/x/trace-seed-${seed}.json`,
    comparison: `runs/x/comparison-seed-${seed}.json`,
  });
  const RUNTIME = { tyr: { version: "0.35.0" }, latchflo: { version: "0.20.1" } };
  /** The four arm files of a seed. The comparisons and the trace are left out, so a read of one finds nothing. */
  const armFiles = (seed: number): Record<string, RungArmFile> => ({
    [listed(seed).baseline]: armFile("baseline-no-control", 100 + seed, { admissionDecision: null }),
    [listed(seed).moflux]: armFile("moflux-enforce", 105 + seed, { runtime: RUNTIME }),
    [listed(seed).staticCap]: armFile("static-cap-divided", 95 + seed, { admissionDecision: { decisions: 7 } }),
    [listed(seed).redis]: armFile("redis-coordinated", 110 + seed, {
      admissionDecision: { totalDecisions: 0, decisions: 9, outcomes: { admitted: { decisionMsAvg: 5.2, decisions: 0 } } },
    }),
  });
  /** A reader over `files` by the path a summary records, which notes every path it is asked for. */
  function store(files: Record<string, RungArmFile>) {
    const asked: string[] = [];
    const read = (relative: string) => { asked.push(relative); return Object.hasOwn(files, relative) ? files[relative] : null; };
    return { asked, read };
  }
  const runs = [1, 2].map((seed) => ({ seed, arms: listed(seed) }));
  const AGGREGATED = { baseline: {}, staticCap: {}, redis: {}, moflux: {} };
  const files = { ...armFiles(1), ...armFiles(2) };
  const untimed = {
    admissionDecisionAdmittedMs: null, admissionDecisionRejectedMs: null, admissionDecisionAdmittedSamples: null, admissionDecisionRejectedSamples: null,
    admissionDecisionSamples: null,
  };

  test("reads the file of each arm the sweep aggregated, seed by seed, and none of the other files a run lists", () => {
    const { asked, read } = store(files);
    const { perSeed, mofluxRecords, armRecords } = readSeedArms({ latencyMs: 5, runs, arms: AGGREGATED, read });
    const arms = ["baseline", "moflux", "staticCap", "redis"] as const;
    assert.deepEqual(asked, [1, 2].flatMap((seed) => arms.map((name) => listed(seed)[name])), "the comparisons and the trace are never opened");
    assert.deepEqual(Object.keys(perSeed), [...arms]);
    assert.deepEqual(perSeed.moflux, [
      { seed: 1, coordinatorLatencyMs: 5, ttftP50Ms: 106, ttftP95Ms: 212, successRate: 0.9, admissionDecisionAdmittedMs: 0.2, admissionDecisionRejectedMs: 0.1,
        admissionDecisionAdmittedSamples: 100, admissionDecisionRejectedSamples: 10, admissionDecisionSamples: 110 },
      { seed: 2, coordinatorLatencyMs: 5, ttftP50Ms: 107, ttftP95Ms: 214, successRate: 0.9, admissionDecisionAdmittedMs: 0.2, admissionDecisionRejectedMs: 0.1,
        admissionDecisionAdmittedSamples: 100, admissionDecisionRejectedSamples: 10, admissionDecisionSamples: 110 },
    ]);
    assert.deepEqual(mofluxRecords, [{ seed: 1, moflux: files[listed(1).moflux] }, { seed: 2, moflux: files[listed(2).moflux] }]);
    assert.equal(mofluxRecords[0].moflux, files[listed(1).moflux], "a record holds the file as it was read");
    assert.deepEqual(armRecords, [1, 2].flatMap((seed) => arms.map((name) => ({ seed, controlArms: { [name]: files[listed(seed)[name]] } }))));
  });

  test("what it returns passes the ladder's two checks on a sweep whose arms declare whole-run percentiles", () => {
    // A comparison or a trace declares nothing, so read as an arm it counts as a summary from before the scope was
    // declared. That refused every rung of every sweep from 0.42.0 on, until the ladder stopped reading those files.
    const withTheRest = { ...files, ...Object.fromEntries([1, 2].flatMap((seed) => [[listed(seed).armComparisons, {}], [listed(seed).trace, {}], [listed(seed).comparison, {}]])) };
    const { mofluxRecords, armRecords } = readSeedArms({ latencyMs: 5, runs, arms: AGGREGATED, read: store(withTheRest).read });
    assert.equal(sweepPercentileScope(armRecords), "run");
    assert.deepEqual(sweepRuntime(mofluxRecords), RUNTIME);
    assert.throws(() => sweepPercentileScope([...armRecords, { seed: 1, controlArms: { trace: {} } }]),
      { message: "seed 1 arm unknown reported rolling-window percentiles, not run like the arms before it" });
  });

  test("an arm a run lists that the sweep did not aggregate is not read either, and an inherited name is not an arm", () => {
    const { asked, read } = store(files);
    const { perSeed, armRecords } = readSeedArms({ latencyMs: 5, runs, arms: { redis: {}, moflux: {} }, read });
    assert.deepEqual(asked, [listed(1).moflux, listed(1).redis, listed(2).moflux, listed(2).redis]);
    assert.deepEqual(Object.keys(perSeed), ["moflux", "redis"]);
    assert.equal(armRecords.length, 4);
    const inherited = store({});
    assert.deepEqual(readSeedArms({ latencyMs: 5, runs: [{ seed: 1, arms: { constructor: "runs/x/odd.json" } }], arms: {}, read: inherited.read }),
      { perSeed: {}, mofluxRecords: [], armRecords: [] });
    assert.deepEqual(inherited.asked, []);
  });

  test("an arm's file gives null where it has no value, and its pooled decision count where it has no total", () => {
    const { perSeed } = readSeedArms({ latencyMs: 5, runs, arms: AGGREGATED, read: store(files).read });
    assert.deepEqual(perSeed.baseline[0], { seed: 1, coordinatorLatencyMs: 5, ttftP50Ms: 101, ttftP95Ms: 202, successRate: 0.9, ...untimed });
    assert.deepEqual(perSeed.staticCap[0], { seed: 1, coordinatorLatencyMs: 5, ttftP50Ms: 96, ttftP95Ms: 192, successRate: 0.9, ...untimed, admissionDecisionSamples: 7 });
    assert.deepEqual(perSeed.redis[0], {
      seed: 1, coordinatorLatencyMs: 5, ttftP50Ms: 111, ttftP95Ms: 222, successRate: 0.9, admissionDecisionAdmittedMs: 5.2, admissionDecisionRejectedMs: null,
      admissionDecisionAdmittedSamples: 0, admissionDecisionRejectedSamples: null, admissionDecisionSamples: 0,
    }, "a total of zero is a count, so the pooled count behind it is not used");
    const old = readSeedArms({ latencyMs: 5, runs: [{ seed: 3, arms: { moflux: "runs/y/old.json" } }], arms: AGGREGATED, read: store({ "runs/y/old.json": {} }).read });
    assert.deepEqual(old.perSeed.moflux, [{ seed: 3, coordinatorLatencyMs: 5, ttftP50Ms: null, ttftP95Ms: null, successRate: null, ...untimed }]);
  });

  test("a file that is missing stops the rung, naming the arm and the seed", () => {
    const { [listed(2).redis]: gone, ...rest } = files;
    assert.throws(() => readSeedArms({ latencyMs: 5, runs, arms: AGGREGATED, read: store(rest).read }),
      { message: "sweep at 5ms names runs/x/redis-coordinated-seed-2.json for arm redis seed 2, but it is missing" });
  });

  test("a file that ran at another rung stops the rung, and one that does not say its rung is read", () => {
    const elsewhere = { ...files, [listed(1).moflux]: armFile("moflux-enforce", 106, { coordinatorLadderRungMs: 20 }) };
    assert.throws(() => readSeedArms({ latencyMs: 5, runs, arms: AGGREGATED, read: store(elsewhere).read }),
      { message: "runs/x/moflux-enforce-seed-1.json records rung 20ms, not 5ms" });
    assert.throws(() => readSeedArms({ latencyMs: 0, runs, arms: AGGREGATED, read: store(files).read }),
      { message: "runs/x/baseline-seed-1.json records rung 5ms, not 0ms" });
    const silent = { ...files, [listed(1).moflux]: armFile("moflux-enforce", 106, { coordinatorLadderRungMs: null }) };
    assert.equal(readSeedArms({ latencyMs: 5, runs, arms: AGGREGATED, read: store(silent).read }).perSeed.moflux.length, 2);
  });

  test("no runs, and runs that list nothing, give nothing", () => {
    const nothing = { perSeed: {}, mofluxRecords: [], armRecords: [] };
    const { asked, read } = store(files);
    assert.deepEqual(readSeedArms({ latencyMs: 5, runs: [], arms: AGGREGATED, read }), nothing);
    assert.deepEqual(readSeedArms({ latencyMs: 5, runs: [{ seed: 1 }, { seed: 2, arms: null }, { seed: 3, arms: {} }], arms: AGGREGATED, read }), nothing);
    assert.deepEqual(asked, []);
  });
});

describe("seriesBySeed", () => {
  test("regroups an arm's rungs into one series per seed, seeds and rungs ascending", () => {
    const first = point(1, 0, 101);
    const rungs = [
      rungArm(20, [point(3, 20, 143), point(1, 20, 141), point(2, 20, 142)]),
      rungArm(0, [point(2, 0, 102), point(3, 0, 103), first]),
      rungArm(5, [point(1, 5, 111), point(3, 5, 113), point(2, 5, 112)]),
    ];
    const series = seriesBySeed(rungs);
    assert.deepEqual(shape(series), [[1, [0, 5, 20]], [2, [0, 5, 20]], [3, [0, 5, 20]]]);
    assert.equal(series[0].rungs[0], first, "a series holds the readings it was given");
    assert.deepEqual(rungs.map((rung) => rung.perSeed?.map((seed) => seed.seed)), [[3, 1, 2], [2, 3, 1], [1, 3, 2]], "and leaves each rung's own order alone");
  });

  test("a rung without per-seed values adds nothing, and a seed keeps the rungs it has", () => {
    const rungs = [
      rungArm(0, [point(1, 0, 101), point(2, 0, 102)]),
      ...mediansOnly([rungArm(5, [point(1, 5, 111)])]),
      rungArm(20, [point(1, 20, 141), point(2, 20, 142), point(3, 20, 143)]),
    ];
    assert.deepEqual(shape(seriesBySeed(rungs)), [[1, [0, 20]], [2, [0, 20]], [3, [20]]]);
  });

  test("no rungs make no series", () => {
    assert.deepEqual(seriesBySeed([]), []);
    assert.deepEqual(seriesBySeed(mediansOnly(redis())), []);
  });
});

describe("buildLadderReport", () => {
  test("records what the ladder was asked for, the order it ran in and what it ran on", () => {
    const { sensitivity, crossover: unpaired, pairedCrossover: paired, ...asked } = report(crossing());
    assert.deepEqual(asked, {
      schemaVersion: 8,
      generatedAt: "2026-12-01T00:00:00.000Z",
      ladderId: "20261201T000000Z",
      reanalyzed: undefined,
      resumed: undefined,
      capacityProfile: "historical-31-1",
      runtime: { tyr: { version: "0.35.0" }, latchflo: { version: "0.20.1" } },
      percentileScope: "run",
      adaptiveProof: null,
      rungs: [0, 5, 20],
      rungOrder: "ascending",
      rungExecutionOrder: [0, 5, 20],
      rungOrderConfounding: 1,
      rungsCompleted: [0, 5, 20],
      seeds: "1-3",
    });
    assert.deepEqual(Object.keys(sensitivity), ["baseline", "staticCap", "redis", "moflux"]);
  });

  test("writes its keys in the order schema 8 has them, and says re-read or resumed only when it was", () => {
    /** The report as it reads once it has been written to its file and read back. */
    const written = (changes: Partial<LadderState> = {}): { reanalyzed?: boolean; resumed?: boolean; sensitivity: Record<string, object> } =>
      JSON.parse(JSON.stringify(report(crossing(), changes)));
    const keys = [
      "schemaVersion", "generatedAt", "ladderId", "capacityProfile", "runtime", "percentileScope", "adaptiveProof", "rungs", "rungOrder",
      "rungExecutionOrder", "rungOrderConfounding", "rungsCompleted", "seeds", "sensitivity", "crossover", "pairedCrossover",
    ];
    assert.deepEqual(Object.keys(written()), keys);
    assert.deepEqual(Object.keys(written({ reanalyzed: true })), [...keys.slice(0, 3), "reanalyzed", ...keys.slice(3)]);
    assert.deepEqual(Object.keys(written({ resumed: true })), [...keys.slice(0, 3), "resumed", ...keys.slice(3)]);
    assert.equal(written({ reanalyzed: true }).reanalyzed, true);
    assert.equal(written({ resumed: true }).resumed, true);
    assert.deepEqual(Object.keys(written().sensitivity.redis), [
      "rungs", "latencyRangeMs", "ttftP50", "ttftP95", "successRate", "ttftP50ChangeMs", "successPointChange", "paired",
      "unpairedCoordinatorIndependent", "admissionDecision", "rungDetail", "perSeed",
    ]);
  });

  test("a ladder before its first rung has no runtime or scope, and one given a profile names it", () => {
    const empty = report(new Map(), { runtime: null, percentileScope: null, rungsExecuted: [], capacityProfile: "custom" });
    assert.deepEqual(
      [empty.runtime, empty.percentileScope, empty.capacityProfile, empty.rungExecutionOrder, empty.rungsCompleted, empty.sensitivity, empty.crossover, empty.pairedCrossover],
      [null, null, "custom", [], [], {}, null, null],
    );
    assert.deepEqual(empty.rungs, [0, 5, 20], "the rungs asked for are recorded whether or not any was read");
  });

  test("an adaptive ladder repeats each rung's proof in rung order, and a rung that recorded none reads as nulls", () => {
    const rungDiagnostics = new Map([
      [20, { adaptiveProof: { passed: false, policyMatches: true, passedSeeds: 2, seeds: 3, failures: ["seed 2: 3 upstream 429s"] } }],
      [0, { adaptiveProof: { passed: true, policyMatches: true, passedSeeds: 3, seeds: 3, failures: [] } }],
      [5, { adaptiveProof: null }],
    ]);
    const adaptive = report(crossing(), { capacityProfile: "adaptive-28-4", requireAdaptiveProof: true, rungOrder: "given", rungsExecuted: [20, 0, 5], rungDiagnostics });
    assert.deepEqual(adaptive.adaptiveProof, {
      required: true,
      perRung: [
        { coordinatorLatencyMs: 0, passed: true, policyMatches: true, passedSeeds: 3, seeds: 3, failures: [] },
        { coordinatorLatencyMs: 5, passed: null, policyMatches: null, passedSeeds: null, seeds: null, failures: [] },
        { coordinatorLatencyMs: 20, passed: false, policyMatches: true, passedSeeds: 2, seeds: 3, failures: ["seed 2: 3 upstream 429s"] },
      ],
    });
    assert.deepEqual([adaptive.capacityProfile, adaptive.rungOrder, adaptive.rungExecutionOrder, adaptive.rungOrderConfounding], ["adaptive-28-4", "given", [20, 0, 5], -0.5]);
    assert.equal(report(crossing(), { capacityProfile: "adaptive-28-4", rungDiagnostics }).adaptiveProof?.required, false);
    assert.equal(report(crossing(), { rungDiagnostics }).adaptiveProof, null, "another profile's report leaves the proofs out");
  });

  test("an arm's sensitivity is the fit through its medians, the paired analysis of its seeds, and its rungs both ways", () => {
    const rungs = redis();
    const reported = report(new Map([["redis", rungs], ["moflux", moflux()]])).sensitivity.redis;
    assert.deepEqual(reported, {
      ...armSensitivity(rungs),
      paired: pairedSensitivity(seriesBySeed(rungs)),
      unpairedCoordinatorIndependent: false,
      admissionDecision: {
        status: "measured",
        framing: FRAMING,
        samplesPerRung: RUNGS.map((coordinatorLatencyMs) => ({ coordinatorLatencyMs, admitted: 100, rejected: 10 })),
      },
      rungDetail: mediansOnly(rungs),
      perSeed: seriesBySeed(rungs),
    });
    assert.deepEqual(reported.ttftP50, { slope: 2, intercept: 102, r2: 1, n: 3 });
    assert.deepEqual([reported.ttftP50ChangeMs, reported.paired?.verdict, reported.paired?.verdictBasis], [40, "degrades", "95% interval excludes zero from above"]);
    assert.deepEqual(
      [reported.paired?.ttftP50?.medianSlope, reported.paired?.ttftP50?.ci95, reported.paired?.admissionDecisionAdmitted?.medianSlope, reported.paired?.admissionDecisionRejected?.medianSlope],
      [2, [2, 2], 1, 1],
    );
    assert.deepEqual(reported.rungDetail[0], {
      coordinatorLatencyMs: 0, ttftP50Ms: 102, ttftP95Ms: 204, successRate: 0.9, admissionDecisionAdmittedMs: 0.2, admissionDecisionRejectedMs: 0.1,
      admissionDecisionAdmittedSamples: 100, admissionDecisionRejectedSamples: 10, admissionDecisionSamples: 110, coordinatorOnAdmissionPath: 1,
    });
    assert.deepEqual(shape(reported.perSeed), [[1, [0, 5, 20]], [2, [0, 5, 20]], [3, [0, 5, 20]]]);
  });

  test("whether an arm's decisions were timed is kept apart from what the timing said", () => {
    const { baseline, staticCap, redis: coordinated, moflux: leased } = report(crossing()).sensitivity;
    assert.deepEqual(
      [baseline.admissionDecision.status, staticCap.admissionDecision.status, coordinated.admissionDecision.status, leased.admissionDecision.status],
      ["not-instrumented", "no-coordinator-calls", "measured", "measured"],
    );
    assert.deepEqual(baseline.admissionDecision.samplesPerRung, RUNGS.map((coordinatorLatencyMs) => ({ coordinatorLatencyMs, admitted: null, rejected: null })));
    assert.deepEqual(staticCap.admissionDecision.samplesPerRung, RUNGS.map((coordinatorLatencyMs) => ({ coordinatorLatencyMs, admitted: 0, rejected: 0 })));
    assert.deepEqual([baseline.paired?.verdict, leased.paired?.verdict, leased.paired?.verdictBasis], ["insensitive", "insensitive", "interval lies wholly inside ±0.1 ms/ms"]);
    assert.deepEqual([baseline.unpairedCoordinatorIndependent, coordinated.unpairedCoordinatorIndependent, leased.unpairedCoordinatorIndependent], [true, false, true]);
  });

  test("the head-to-heads compare redis and moflux, by medians and within each seed", () => {
    const perRequest = redis(), lease = moflux();
    const { crossover: unpaired, pairedCrossover: paired } = report(new Map([["redis", perRequest], ["moflux", lease]]));
    assert.deepEqual(unpaired, { ttftP50: crossover(perRequest, lease, "ttftP50Ms"), ttftP95: crossover(perRequest, lease, "ttftP95Ms") });
    assert.deepEqual(paired, {
      ttftP50: pairedCrossover(seriesBySeed(perRequest), seriesBySeed(lease), "ttftP50Ms"),
      ttftP95: pairedCrossover(seriesBySeed(perRequest), seriesBySeed(lease), "ttftP95Ms"),
    });
    assert.deepEqual([unpaired?.ttftP50?.crossesAtMs, unpaired?.ttftP50?.narrowestDeficitMs, unpaired?.ttftP95?.narrowestDeficitMs], [5, -35, -70]);
    assert.deepEqual(
      [paired?.ttftP50?.observedCrossing, paired?.ttftP50?.firstMajorityLeadMs, paired?.ttftP50?.narrowestMedianDeficitMs, paired?.ttftP95?.narrowestMedianDeficitMs],
      [true, 5, -35, -70],
    );
    assert.deepEqual(paired?.ttftP50?.leads[0], { coordinatorLatencyMs: 0, seeds: 3, medianLeaseDeficitMs: 5, seedsWhereLeaseLeads: 0 });
  });

  test("without both arms there is no head-to-head, and without their seeds no paired one", () => {
    const alone = report(new Map([["redis", redis()]]));
    assert.deepEqual([alone.crossover, alone.pairedCrossover], [null, null]);
    const medians = report(new Map([["redis", mediansOnly(redis())], ["moflux", mediansOnly(moflux())]]));
    assert.equal(medians.pairedCrossover, null);
    assert.equal(medians.crossover?.ttftP50?.crossesAtMs, 5);
    assert.deepEqual([medians.sensitivity.redis.paired, medians.sensitivity.redis.perSeed], [null, []]);
    const oneSided = report(new Map([["redis", redis()], ["moflux", mediansOnly(moflux())]]));
    assert.equal(oneSided.pairedCrossover, null);
  });

  test("rungsCompleted lists every latency any arm was read at, once and ascending", () => {
    const [zero, five, twenty] = redis();
    const partial = report(new Map([["redis", [twenty, zero]], ["moflux", [...moflux()].reverse()]]), { rungsExecuted: [20, 0, 5] });
    assert.deepEqual(partial.rungsCompleted, [0, 5, 20]);
    assert.deepEqual(partial.sensitivity.redis.rungDetail.map((rung) => rung.coordinatorLatencyMs), [20, 0], "an arm's rungs stay in the order they were read");
    assert.deepEqual(report(new Map([["redis", [five]]])).rungsCompleted, [5]);
  });

  test("leaves the ladder it was given as it was", () => {
    const ladder = crossing();
    const before = structuredClone(ladder);
    const executed = [20, 0, 5];
    const built = report(ladder, { rungsExecuted: executed });
    assert.deepEqual(ladder, before);
    assert.notEqual(built.rungExecutionOrder, executed, "the order is copied, so a later rung does not change a report already built");
  });
});

/** What the printer handed to the console, in order: a line as its text without colors or indentation, a table as its rows. */
function printed(t: TestContext, built: LadderReport): unknown[] {
  const calls: unknown[] = [];
  const log = t.mock.method(console, "log", (line: unknown) => { calls.push(String(line).replace(/\u001b\[\d+m/g, "").trim()); });
  const table = t.mock.method(console, "table", (rows: unknown) => { calls.push(rows); });
  try { printLadderFindings(built); } finally { log.mock.restore(); table.mock.restore(); }
  return calls;
}

const row = (name: string, slope: string, interval: string, degrading: string, admit: string, reject: string, verdict: string, p: number | string = "—") => ({
  arm: name, "TTFT p50 slope (median of seeds)": slope, "95% CI": interval, "seeds degrading": degrading, "positive-slope p": p,
  "admit decision slope": admit, "reject decision slope": reject, verdict,
});
const HEADING = "Sensitivity to coordinator distance";
const COST_FRAMING = "admission-cost framing: Redis's atomic Lua reserve round trip is the complete Redis decision cost; " +
  "MoFlux decisionDuration is synchronous local Tyr/ABL work and excludes queue wait. Outcomes are never pooled.";
const redisRow = row("redis", "2 ms/ms", "[2, 2]", "3/3", "1 ms/ms", "1 ms/ms", "degrades");
const mofluxRow = row("moflux", "0 ms/ms", "[0, 0]", "0/3", "0 ms/ms", "0 ms/ms", "insensitive");
const REDIS_DEGRADES = "redis: degrades — 95% interval excludes zero from above.";
const MOFLUX_FLAT = "moflux: insensitive — interval lies wholly inside ±0.1 ms/ms.";

describe("printLadderFindings", () => {
  test("prints each arm's slope and verdict, which arms were never timed, and where MoFlux takes the lead for good", (t) => {
    assert.deepEqual(printed(t, report(crossing())), [
      HEADING,
      [
        row("baseline", "0 ms/ms", "[0, 0]", "0/3", "not measured", "not measured", "insensitive"),
        row("staticCap", "0 ms/ms", "[0, 0]", "0/3", "none made", "none made", "insensitive"),
        redisRow,
        mofluxRow,
      ],
      "baseline: insensitive — interval lies wholly inside ±0.1 ms/ms.",
      "staticCap: insensitive — interval lies wholly inside ±0.1 ms/ms.",
      REDIS_DEGRADES,
      MOFLUX_FLAT,
      "admission decision not timed for: baseline — absence is not a measurement of zero overhead.",
      COST_FRAMING,
      "MoFlux establishes a persistent majority TTFT p50 lead from 5ms of coordinator distance.",
    ]);
  });

  test("the heading is bold, on a line of its own, and indented like the lines under it", (t) => {
    const lines: string[] = [];
    const log = t.mock.method(console, "log", (line: unknown) => { lines.push(String(line)); });
    const table = t.mock.method(console, "table", () => {});
    try { printLadderFindings(report(crossing())); } finally { log.mock.restore(); table.mock.restore(); }
    assert.equal(lines[0], "\n\u001b[1m   Sensitivity to coordinator distance\u001b[0m");
    assert.equal(lines[1], "   baseline: insensitive — interval lies wholly inside ±0.1 ms/ms.");
  });

  test("an arm the ladder could not decide is inconclusive, with its one-sided p and the slope it could have ruled out", (t) => {
    assert.deepEqual(printed(t, report(undecided())), [
      HEADING,
      [redisRow, row("moflux", "0.1 ms/ms", "[-1.0535, 1.1868]", "2/3", "0 ms/ms", "0 ms/ms", "inconclusive", 0.4109)],
      REDIS_DEGRADES,
      "moflux: inconclusive at 3 seeds — the interval spans ±1.1202 ms/ms, so flatness was not shown, only not disproved.",
      COST_FRAMING,
      "MoFlux establishes a persistent majority TTFT p50 lead from 5ms of coordinator distance.",
    ]);
  });

  test("a lead that the next larger rung does not confirm is reported as transient", (t) => {
    assert.deepEqual(printed(t, report(transient())), [
      HEADING,
      [row("redis", "-0.1538 ms/ms", "[-0.1538, -0.1538]", "0/3", "1 ms/ms", "1 ms/ms", "improves"), mofluxRow],
      "redis: improves — 95% interval excludes zero from below.",
      MOFLUX_FLAT,
      COST_FRAMING,
      "No stable crossing inside the tested range. MoFlux held a transient majority lead at 5ms, but it was not confirmed at a subsequent larger rung. " +
        "The narrowest median deficit was -5ms.",
    ]);
  });

  test("MoFlux behind at every rung is no crossing, with the narrowest deficit and no claim beyond the range", (t) => {
    assert.deepEqual(printed(t, report(never())).slice(2), [
      REDIS_DEGRADES,
      MOFLUX_FLAT,
      COST_FRAMING,
      "No stable crossing inside the tested range; the narrowest median deficit was 10ms. No crossing beyond the range is claimed.",
    ]);
  });

  test("arms with medians only print dashes, say whether their decisions were timed, and get no verdict or head-to-head", (t) => {
    const dashes = (name: string) => row(name, "—", "—", "—", "measured", "measured", "—");
    assert.deepEqual(printed(t, report(new Map([["redis", mediansOnly(redis())], ["moflux", mediansOnly(moflux())]]))), [
      HEADING,
      [dashes("redis"), dashes("moflux")],
      COST_FRAMING,
    ]);
  });

  test("an arm read at one rung has no slope to judge, and is inconclusive at no seeds", (t) => {
    const calls = printed(t, report(new Map([["redis", redis().slice(0, 1)]])));
    assert.deepEqual(calls[1], [row("redis", "—", "—", "—", "measured", "measured", "inconclusive")]);
    assert.match(String(calls[2]), /^redis: inconclusive at 0 seeds — /);
    assert.equal(calls.length, 4, "one arm alone has no head-to-head to print");
  });
});
