/**
 * Pure analysis for the preregistered looser admission boundary
 * (demo/ADMISSION-BOUNDARY.md): a boundary-8 sweep against a paired boundary-4
 * sweep on the same seeds. Nothing here reads files or runs inference.
 */

import { VLLM_HYPOTHESIS_THRESHOLDS } from "./vllm-contention-lib.ts";
import { median } from "./vllm-sweep-proof-lib.ts";
import type { SavedVllmEngine, SavedVllmPlatform, SavedVllmRuntime, SavedVllmSummary, VllmSeedRow } from "../types/vllm.ts";

export const ADMISSION_BOUNDARY_PROFILES = Object.freeze({
  boundary8: "admission-8-unlent-2",
  boundary4: "unlent-concurrency-1",
});

/** A median paired difference of at least two requests per window is a difference. */
export const ADMISSION_BOUNDARY_BAND_REQUESTS = 2;

const ARMS: readonly string[] = Object.freeze(["vllm-fcfs", "vllm-priority", "static", "moflux"]);

function finite(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function round(value: number | null, digits = 3): number | null {
  return value === null ? null : Number(value.toFixed(digits));
}

/** The interactive return window of a workload, by trace arrival time. */
export interface ReturnWindow {
  fromMs: number;
  toMs: number;
  durationMs: number;
}

/** The return window by trace arrival time, as the summary's SLO goodput defines it. */
export function returnWindow(
  workload: { interactiveResumeStartMs?: unknown; interactiveResumeDurationMs?: unknown } | null | undefined,
): Readonly<ReturnWindow> {
  const fromMs = finite(workload?.interactiveResumeStartMs);
  const durationMs = finite(workload?.interactiveResumeDurationMs);
  if (fromMs === null || durationMs === null || durationMs <= 0) {
    throw new Error("workload has no interactive return window");
  }
  return Object.freeze({ fromMs, toMs: fromMs + durationMs, durationMs });
}

/** One planned request of a trace, as far as the classification reads it. */
interface PlannedArrival {
  id?: unknown;
  class?: unknown;
  arrivalMs?: unknown;
}

/** One local rejection of a load summary, as far as the classification reads it. */
interface RejectedRequest {
  requestId?: unknown;
  requestClass?: unknown;
}

/** The interactive class of a load summary written with phase samples. */
interface InteractiveResults {
  phaseSamples?: readonly ({ arrivalMs?: unknown; ttftMs?: unknown; latencyMs?: unknown } | null | undefined)[] | null;
  localRejectSnapshots?: readonly (RejectedRequest | null | undefined)[] | null;
}

/** What became of the interactive requests that arrived in the return window. */
export interface ReturnWindowCounts {
  arrivals: number;
  metSlo: number;
  slowCompleted: number;
  rejectedAtAdmission: number;
  otherUnserved: number;
}

/**
 * Classify every interactive request that arrived in the return window.
 * `metSlo` uses the summary's own rule (arrival in window, TTFT and end-to-end
 * within the SLO), so it equals the window's SLO goodput times its length.
 * `otherUnserved` is every arrival that neither completed nor was refused at
 * admission: server or transport errors, and drain censoring.
 */
export function classifyReturnWindow({
  trace,
  loadgen,
  window,
  thresholds = VLLM_HYPOTHESIS_THRESHOLDS,
}: {
  /** The seed's request trace. */
  trace: { entries?: readonly (PlannedArrival | null | undefined)[] | null } | null | undefined;
  /** One arm's load summary for the seed. */
  loadgen: { classes?: { interactive?: InteractiveResults | null } | null } | null | undefined;
  window: ReturnWindow;
  thresholds?: { interactiveSloTtftMaxMs: number; interactiveSloLatencyMaxMs: number };
}): Readonly<ReturnWindowCounts> {
  const inWindow = (arrivalMs: unknown) => {
    const value = finite(arrivalMs);
    return value !== null && value >= window.fromMs && value < window.toMs;
  };
  const arrivals = (trace?.entries ?? [])
    .filter((entry): entry is PlannedArrival => entry?.class === "interactive" && inWindow(entry.arrivalMs));
  const arrivalIds = new Set(arrivals.map((entry) => entry.id));
  const interactive: InteractiveResults = loadgen?.classes?.interactive ?? {};
  const completed = (interactive.phaseSamples ?? []).filter((sample) => inWindow(sample?.arrivalMs));
  const metSlo = completed.filter((sample) =>
    Number(sample?.ttftMs) <= thresholds.interactiveSloTtftMaxMs &&
    Number(sample?.latencyMs) <= thresholds.interactiveSloLatencyMaxMs).length;
  const rejectedIds = new Set((interactive.localRejectSnapshots ?? [])
    .filter((snapshot): snapshot is RejectedRequest => snapshot?.requestClass === "interactive" && arrivalIds.has(snapshot.requestId))
    .map((snapshot) => snapshot.requestId));
  const counted = {
    arrivals: arrivals.length,
    metSlo,
    slowCompleted: completed.length - metSlo,
    rejectedAtAdmission: rejectedIds.size,
  };
  const result = { ...counted, otherUnserved: counted.arrivals - completed.length - counted.rejectedAtAdmission };
  if (result.otherUnserved < 0) {
    throw new Error("more completions and rejections than planned arrivals in the return window");
  }
  return Object.freeze(result);
}

/** The reading a median gets above the preregistered band, inside it and below it. */
export interface PairedReadings {
  higher: string;
  within: string;
  lower: string;
}

/** Median, mean and sum of per-seed values, with the preregistered reading. */
export function describePaired<Row extends { value: number | null }>(bySeed: readonly Row[], readings: PairedReadings) {
  const values = bySeed.map(({ value }) => value).filter((value): value is number => value !== null);
  const middle = values.length === bySeed.length && values.length > 0 ? median(values) : null;
  let reading = "unavailable";
  if (middle !== null) {
    reading = middle >= ADMISSION_BOUNDARY_BAND_REQUESTS
      ? readings.higher
      : middle <= -ADMISSION_BOUNDARY_BAND_REQUESTS ? readings.lower : readings.within;
  }
  return Object.freeze({
    bySeed: Object.freeze(bySeed.map((row) => Object.freeze({ ...row }))),
    median: middle,
    mean: values.length > 0 ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : null,
    sum: values.length > 0 ? values.reduce((sum, value) => sum + value, 0) : null,
    reading,
  });
}

const PRIMARY_1_READINGS = Object.freeze({
  higher: "moflux-protects-beyond-priority",
  within: "no-measurable-difference",
  lower: "moflux-worse-than-priority",
});
const PRIMARY_2_READINGS = Object.freeze({
  higher: "toward-or-past-priority",
  within: "no-measurable-change",
  lower: "away-from-priority",
});

function armMetrics(row: VllmSeedRow | null | undefined, arm: string) {
  const value = row?.arms?.[arm];
  const contention = value?.classes?.interactive?.windows?.contention;
  const itlMean = finite(value?.vllm?.histograms?.itl?.mean);
  return Object.freeze({
    ttftP50Ms: round(finite(contention?.ttftP50Ms), 1),
    ttftP95Ms: round(finite(contention?.ttftP95Ms), 1),
    preemptions: finite(value?.vllm?.preemptions?.delta),
    contentionWaitingPeak: finite(value?.vllm?.phases?.contention?.waiting?.max),
    kvCacheUsagePeak: finite(value?.vllm?.gauges?.kvCacheUsage?.max),
    batchBorrowGoodputRps: finite(row?.comparison?.batchBorrowGoodputRps?.[arm]),
    itlMeanMs: round(itlMean === null ? null : itlMean * 1000, 1),
    pageins: finite(value?.hostPressure?.pagesDuringArm?.pageins),
  });
}

function recoveryMetrics(row: VllmSeedRow | null | undefined) {
  const recovery = row?.evidence?.moflux?.recovery;
  return Object.freeze({
    floorRestorationLatencyMs: finite(recovery?.floorRestorationLatencyMs),
    occupancyRestorationLatencyMs: finite(recovery?.occupancyRestorationLatencyMs),
  });
}

/** A sweep whose experiment has passed `assertSweep`. */
type CheckedSweep = SavedVllmSummary & { experiment: NonNullable<SavedVllmSummary["experiment"]> };

function assertSweep(summary: SavedVllmSummary, label: string, profile: string): asserts summary is CheckedSweep {
  const policy = summary?.experiment?.policy;
  if (policy?.profile !== profile) {
    throw new Error(`${label} must be a ${profile} sweep, got ${JSON.stringify(policy?.profile ?? null)}`);
  }
  if (summary?.experiment?.workload?.profile !== "metal-long-context-v1" || summary?.backendAvailability) {
    throw new Error(`${label} must use metal-long-context-v1 without the availability protocol`);
  }
}

const RUNTIME_KEYS: readonly (keyof SavedVllmRuntime)[] = Object.freeze([
  "mofluxBench", "tyr", "latchflo", "vllm", "vllmMetal", "model", "resolvedModelRevision",
]);
const PLATFORM_KEYS: readonly (keyof SavedVllmPlatform)[] = Object.freeze([
  "platform", "arch", "macosVersion", "appleChip", "systemMemoryBytes",
]);
const ENGINE_KEYS: readonly (keyof SavedVllmEngine)[] = Object.freeze([
  "maxNumSeqs", "maxModelLen", "gpuMemoryUtilization", "prefixCaching",
  "pagedAttention", "blockSize", "numGpuBlocksOverride",
]);

function runtimeControls(summary: SavedVllmSummary) {
  return Object.fromEntries([
    ["backend", summary.backend ?? null],
    ...RUNTIME_KEYS.map((key): [string, unknown] => [key, summary.runtime?.[key] ?? null]),
    ...PLATFORM_KEYS.map((key): [string, unknown] => [`platform.${key}`, summary.runtime?.platform?.[key] ?? null]),
    ...ENGINE_KEYS.map((key): [string, unknown] => [`engine.${key}`, summary.experiment?.engine?.[key] ?? null]),
  ]);
}

const isList = (value: unknown): value is readonly unknown[] => Array.isArray(value);
const isSafeInteger = (value: unknown): value is number => Number.isSafeInteger(value);

function plannedSeeds(summary: SavedVllmSummary, label: string): number[] {
  const seeds: unknown = summary.experiment?.seeds;
  if (!isList(seeds) || seeds.length === 0 ||
      !seeds.every(isSafeInteger) || new Set(seeds).size !== seeds.length) {
    throw new Error(`${label}: planned seeds must be nonempty, unique integers`);
  }
  const rows = summary.results ?? [];
  if (rows.length !== seeds.length || new Set(rows.map((row) => row.seed)).size !== rows.length ||
      seeds.some((seed) => !rows.some((row) => row.seed === seed))) {
    throw new Error(`${label}: incomplete or duplicate results for planned seeds; analysis is inconclusive`);
  }
  return [...seeds].sort((a, b) => a - b);
}

/** The two sweeps of the analysis, by the name its results use for each. */
type SweepName = "boundary8" | "boundary4";

/** Every arm's return-window classification, as `misses[sweep][arm][seed]`. */
export type ReturnWindowMisses =
  Readonly<Record<string, Readonly<Record<string, Readonly<Record<number, Readonly<ReturnWindowCounts>>>>>>>;

/** One arm's return-window counts by seed, and their totals over the seeds. */
interface ArmMisses {
  bySeed: (ReturnWindowCounts & { seed: number })[];
  totals: ReturnWindowCounts;
}

/** One arm's secondary metrics for one seed. */
type ArmMetricsRow = { seed: number } & ReturnType<typeof armMetrics>;

/**
 * Compute the preregistered outcomes. `misses[sweep][arm][seed]` holds
 * classifyReturnWindow results; each is checked against the summary's SLO
 * goodput so raw evidence and summary cannot silently disagree.
 */
export function admissionBoundaryAnalysis({ boundary8, boundary4, misses }: {
  /** The summary of the sweep at admission boundary 8, and of its pair at boundary 4. */
  boundary8: SavedVllmSummary;
  boundary4: SavedVllmSummary;
  misses: ReturnWindowMisses;
}) {
  assertSweep(boundary8, "boundary-8 summary", ADMISSION_BOUNDARY_PROFILES.boundary8);
  assertSweep(boundary4, "boundary-4 summary", ADMISSION_BOUNDARY_PROFILES.boundary4);
  const sweeps = { boundary8, boundary4 };
  const window = returnWindow(boundary8.experiment.workload);
  if (JSON.stringify(returnWindow(boundary4.experiment.workload)) !== JSON.stringify(window)) {
    throw new Error("the two sweeps use different return windows");
  }
  const seeds = plannedSeeds(boundary8, "boundary8");
  if (JSON.stringify(seeds) !== JSON.stringify(plannedSeeds(boundary4, "boundary4"))) {
    throw new Error("the two sweeps must have identical planned seeds; analysis is inconclusive");
  }
  // plannedSeeds has checked that each sweep has one row for every seed.
  const rowOf = (sweep: SweepName, seed: number) => (sweeps[sweep].results ?? []).find((row) => row.seed === seed);
  const traceHashesMatch = seeds.every((seed) => ARMS.every((arm) => {
    const hash = rowOf("boundary8", seed)?.arms?.[arm]?.trace?.hash;
    return hash !== undefined && hash === rowOf("boundary4", seed)?.arms?.[arm]?.trace?.hash;
  }));
  if (!traceHashesMatch) throw new Error("paired seeds must replay identical traces in every arm");

  const slo = (sweep: SweepName, arm: string, seed: number) => {
    const counts = misses?.[sweep]?.[arm]?.[seed];
    if (!counts) throw new Error(`missing return-window classification for ${sweep} ${arm} seed ${seed}`);
    const summaryRps = finite(rowOf(sweep, seed)?.arms?.[arm]?.classes?.interactive?.windows?.contention?.sloGoodputRps);
    const summaryCount = summaryRps === null ? null : Math.round(summaryRps * window.durationMs / 1000);
    if (summaryCount !== counts.metSlo) {
      throw new Error(`${sweep} ${arm} seed ${seed}: raw evidence counts ${counts.metSlo} SLO requests, summary ${summaryCount}`);
    }
    return counts.metSlo;
  };
  const runtime = { boundary8: runtimeControls(boundary8), boundary4: runtimeControls(boundary4) };
  const runtimeMismatches = Object.keys(runtime.boundary8).filter((key) =>
    runtime.boundary8[key] === null || runtime.boundary4[key] === null ||
    runtime.boundary8[key] !== runtime.boundary4[key]);
  const bothSweepsValid = boundary8.proof?.valid === true && boundary4.proof?.valid === true;
  const inconclusiveReasons = [
    ...(JSON.stringify(seeds) !== JSON.stringify([1, 2, 3, 4, 5]) ? ["requires-preregistered-seeds-1-5"] : []),
    ...(!bothSweepsValid ? ["invalid-sweep"] : []),
    ...(boundary8.admissionBoundary?.passed !== true ? ["manipulation-check-failed-or-missing"] : []),
    ...(runtimeMismatches.length > 0 ? ["runtime-controls-differ-or-missing"] : []),
  ];
  const describe = <Row extends { value: number | null }>(rows: readonly Row[], readings: PairedReadings) => {
    const statistics = describePaired(rows, readings);
    return inconclusiveReasons.length === 0 ? statistics : Object.freeze({
      ...statistics, reading: "inconclusive",
    });
  };
  const difference = (sweep: SweepName, left: string, right: string) => seeds.map((seed) => {
    const [a, b] = [slo(sweep, left, seed), slo(sweep, right, seed)];
    return { seed, [left]: a, [right]: b, value: a - b };
  });
  const primary1 = describe(difference("boundary8", "moflux", "vllm-priority"), PRIMARY_1_READINGS);
  const differenceInDifferences = (arm: string) => describe(seeds.map((seed) => {
    const at8 = slo("boundary8", arm, seed) - slo("boundary8", "vllm-priority", seed);
    const at4 = slo("boundary4", arm, seed) - slo("boundary4", "vllm-priority", seed);
    return { seed, boundary8: at8, boundary4: at4, value: at8 - at4 };
  }), PRIMARY_2_READINGS);

  const missesOf = (sweep: SweepName) => Object.fromEntries(
    ARMS.map((arm): [string, ArmMisses] => {
      const bySeed = seeds.map((seed) => ({ seed, ...misses[sweep][arm][seed] }));
      const total = (key: keyof ReturnWindowCounts) => bySeed.reduce((sum, row) => sum + row[key], 0);
      const totals = {
        arrivals: total("arrivals"), metSlo: total("metSlo"), slowCompleted: total("slowCompleted"),
        rejectedAtAdmission: total("rejectedAtAdmission"), otherUnserved: total("otherUnserved"),
      };
      return [arm, { bySeed, totals }];
    }),
  );
  const missTable = { boundary8: missesOf("boundary8"), boundary4: missesOf("boundary4") };
  const driftOf = (arm: string) => describe(
    seeds.map((seed) => ({ seed, value: slo("boundary8", arm, seed) - slo("boundary4", arm, seed) })),
    { higher: "boundary-8-sweep-higher", within: "within-one-request", lower: "boundary-8-sweep-lower" },
  );
  const drift = { "vllm-fcfs": driftOf("vllm-fcfs"), "vllm-priority": driftOf("vllm-priority") };
  const metricsOf = (sweep: SweepName) => Object.fromEntries(
    ARMS.map((arm): [string, ArmMetricsRow[]] => [arm, seeds.map((seed) => ({ seed, ...armMetrics(rowOf(sweep, seed), arm) }))]),
  );
  const restorationOf = (sweep: SweepName) => seeds.map((seed) => ({ seed, ...recoveryMetrics(rowOf(sweep, seed)) }));

  return Object.freeze({
    schemaVersion: 1,
    preregistration: "demo/ADMISSION-BOUNDARY.md",
    unit: "requests meeting the interactive SLO per 25-second return window, paired by seed",
    seeds,
    manipulationCheck: boundary8.admissionBoundary ?? null,
    validity: Object.freeze({
      boundary8ProofStatus: boundary8.proof?.status ?? null,
      boundary4ProofStatus: boundary4.proof?.status ?? null,
      bothSweepsValid,
      runtimeMatches: runtimeMismatches.length === 0,
      runtimeMismatches,
      runtime: Object.freeze(runtime),
      interpretable: inconclusiveReasons.length === 0,
      inconclusiveReasons,
      traceHashesMatch,
    }),
    primary1: Object.freeze({
      statistic: "S(moflux) - S(vllm-priority) at boundary 8",
      ...primary1,
    }),
    primary2: Object.freeze({
      statistic: "[S(arm) - S(vllm-priority)] at boundary 8 minus the same at boundary 4",
      moflux: differenceInDifferences("moflux"),
      static: differenceInDifferences("static"),
    }),
    misses: missTable,
    secondary: Object.freeze({
      mofluxMinusStaticAtBoundary8: describe(difference("boundary8", "moflux", "static"), {
        higher: "moflux-higher", within: "no-measurable-difference", lower: "static-higher",
      }),
      byArm: { boundary8: metricsOf("boundary8"), boundary4: metricsOf("boundary4") },
      mofluxRestoration: { boundary8: restorationOf("boundary8"), boundary4: restorationOf("boundary4") },
      hypothesisMedians: Object.freeze({
        boundary8: boundary8.proof?.medians ?? null,
        boundary4: boundary4.proof?.medians ?? null,
      }),
    }),
    drift,
    note: "Descriptive. Readings apply the preregistered two-request bands to five-seed medians, " +
      "which are not confidence bounds; the mean and sum are reported because a median of five " +
      "paired differences can move between identical runs. A failed manipulation check leaves the " +
      "boundary question inconclusive.",
  });
}
