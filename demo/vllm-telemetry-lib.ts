/**
 * What the vLLM engine reported during a run: its Prometheus metrics parsed
 * into scrapes, and the scrapes of one arm summarized over the run and over
 * each phase of the workload.
 *
 * `vllm-host-telemetry-lib.ts` does the same for the GPU and the host.
 */

import { VLLM_WORKLOAD } from "./vllm-contention-lib.ts";
import type {
  EngineSample,
  PrometheusRow,
  SavedSnapshot,
  VllmCacheConfig,
  VllmHistogram,
  VllmSnapshot,
  VllmWorkload,
} from "../types/vllm.ts";

/** `Number.isFinite` as a type guard. */
export const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

function unescapeLabel(value: string): string {
  return value.replace(/\\n/g, "\n").replace(/\\\"/g, '"').replace(/\\\\/g, "\\");
}

function parseLabels(raw = ""): Record<string, string> {
  const labels: Record<string, string> = {};
  const pattern = /([A-Za-z_][A-Za-z0-9_]*)="((?:\\.|[^"\\])*)"/g;
  for (const match of raw.matchAll(pattern)) labels[match[1]] = unescapeLabel(match[2]);
  return labels;
}

/** Parse Prometheus/OpenMetrics samples while ignoring comments and exemplars. */
export function parsePrometheus(text: unknown): PrometheusRow[] {
  const rows: PrometheusRow[] = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{([^}]*)\})?\s+([^\s]+)(?:\s+\d+)?(?:\s+#.*)?$/u.exec(line);
    if (!match) continue;
    const value = Number(match[3]);
    if (Number.isNaN(value)) continue;
    rows.push(Object.freeze({ name: match[1], labels: parseLabels(match[2]), value }));
  }
  return rows;
}

export const VLLM_METRICS = Object.freeze({
  running: "vllm:num_requests_running",
  waiting: "vllm:num_requests_waiting",
  kvCacheUsage: "vllm:kv_cache_usage_perc",
  preemptions: "vllm:num_preemptions",
  ttft: "vllm:time_to_first_token_seconds",
  itl: "vllm:inter_token_latency_seconds",
  queue: "vllm:request_queue_time_seconds",
  prefill: "vllm:request_prefill_time_seconds",
  decode: "vllm:request_decode_time_seconds",
  inference: "vllm:request_inference_time_seconds",
  e2e: "vllm:e2e_request_latency_seconds",
});

function valuesFor(rows: readonly PrometheusRow[], names: string | string[]): number[] {
  const accepted = new Set(Array.isArray(names) ? names : [names]);
  return rows.filter(({ name }) => accepted.has(name)).map(({ value }) => value);
}

function sumMetric(rows: readonly PrometheusRow[], name: string): number | null {
  const values = valuesFor(rows, [name, `${name}_total`]).filter(Number.isFinite);
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0);
}

function histogram(rows: readonly PrometheusRow[], base: string): Readonly<VllmHistogram> | null {
  const buckets = new Map<number, number>();
  for (const row of rows) {
    if (row.name !== `${base}_bucket`) continue;
    const le = row.labels.le;
    if (le === undefined) continue;
    const bound = le === "+Inf" ? Infinity : Number(le);
    if (Number.isNaN(bound) || !Number.isFinite(row.value)) continue;
    buckets.set(bound, (buckets.get(bound) ?? 0) + row.value);
  }
  const count = sumMetric(rows, `${base}_count`);
  const sum = sumMetric(rows, `${base}_sum`);
  if (count === null && sum === null && buckets.size === 0) return null;
  return Object.freeze({
    count,
    sum,
    buckets: Object.freeze(
      [...buckets.entries()].sort(([left], [right]) => left - right)
        .map(([le, value]) => Object.freeze({ le, value })),
    ),
  });
}

/** Aggregate a vLLM metrics scrape across engine/model label dimensions. */
export function snapshotVllmMetrics(text: unknown): Readonly<VllmSnapshot> {
  const rows = parsePrometheus(text);
  const gauges = Object.freeze({
    running: sumMetric(rows, VLLM_METRICS.running),
    waiting: sumMetric(rows, VLLM_METRICS.waiting),
    kvCacheUsage: sumMetric(rows, VLLM_METRICS.kvCacheUsage),
  });
  const histograms = Object.freeze(
    Object.fromEntries(
      Object.entries(VLLM_METRICS)
        .filter(([key]) => ["ttft", "itl", "queue", "prefill", "decode", "inference", "e2e"].includes(key))
        .map(([key, base]) => [key, histogram(rows, base)]),
    ),
  );
  const preemptions = sumMetric(rows, VLLM_METRICS.preemptions);
  const cacheConfig = cacheConfigInfo(rows);
  const available = Object.freeze([
    ...Object.entries(gauges).filter(([, value]) => value !== null).map(([key]) => key),
    ...(preemptions === null ? [] : ["preemptions"]),
    ...Object.entries(histograms).filter(([, value]) => value !== null).map(([key]) => key),
  ]);
  return Object.freeze({ gauges, preemptions, histograms, available, cacheConfig });
}

/**
 * The KV pool the scheduler actually built, from `vllm:cache_config_info`.
 * vLLM publishes its cache configuration as labels on a constant gauge, so a
 * pinned pool can be checked against the engine rather than the command line.
 */
function cacheConfigInfo(rows: readonly PrometheusRow[]): Readonly<VllmCacheConfig> | null {
  const row = rows.find(({ name }) => name === "vllm:cache_config_info");
  if (!row) return null;
  const integer = (value: string | undefined): number | null => {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  };
  return Object.freeze({
    blockSize: integer(row.labels.block_size),
    numGpuBlocks: integer(row.labels.num_gpu_blocks),
    numGpuBlocksOverride: integer(row.labels.num_gpu_blocks_override),
  });
}

export function percentile(values: readonly unknown[], quantile: number): number | null {
  const ordered = values.filter(isFiniteNumber).sort((a, b) => a - b);
  if (ordered.length === 0) return null;
  return ordered[Math.min(ordered.length - 1, Math.max(0, Math.ceil(quantile * ordered.length) - 1))];
}

export function round(value: unknown, digits = 4): number | null {
  return isFiniteNumber(value) ? +value.toFixed(digits) : null;
}

function gaugeSummary(samples: readonly EngineSample[], key: "running" | "waiting" | "kvCacheUsage") {
  const values = samples.map((sample) => Number(sample?.snapshot?.gauges?.[key])).filter(Number.isFinite);
  if (values.length === 0) return null;
  return Object.freeze({
    samples: values.length,
    min: round(Math.min(...values)),
    p50: round(percentile(values, 0.5)),
    p95: round(percentile(values, 0.95)),
    max: round(Math.max(...values)),
    mean: round(values.reduce((sum, value) => sum + value, 0) / values.length),
    nonzeroShare: round(values.filter((value) => value > 0).length / values.length),
  });
}

function histogramDelta(before: Readonly<VllmHistogram> | null | undefined, after: Readonly<VllmHistogram> | null | undefined) {
  if (!before || !after) return null;
  const beforeBuckets = new Map(before.buckets.map(({ le, value }) => [le, value]));
  const buckets = after.buckets.map(({ le, value }) => ({
    le,
    value: Math.max(0, value - (beforeBuckets.get(le) ?? 0)),
  }));
  const count = Math.max(0, Number(after.count ?? 0) - Number(before.count ?? 0));
  const sum = Math.max(0, Number(after.sum ?? 0) - Number(before.sum ?? 0));
  const quantile = (q: number): number | null => {
    if (!(count > 0)) return null;
    const target = q * count;
    const hit = buckets.find(({ value }) => value >= target);
    return hit && Number.isFinite(hit.le) ? round(hit.le) : null;
  };
  return Object.freeze({
    count,
    sum: round(sum),
    mean: count > 0 ? round(sum / count) : null,
    p50: quantile(0.5),
    p95: quantile(0.95),
    p99: quantile(0.99),
    unit: "seconds",
  });
}

export const REQUIRED_VLLM_METRICS = Object.freeze([
  "running", "waiting", "kvCacheUsage", "preemptions", "ttft", "itl",
  "queue", "prefill", "decode", "inference", "e2e",
]);

function counterDeltaForWindow(samples: readonly EngineSample[], fromMs: number, toMs: number): number | null {
  const window = samples.filter(({ atMs }) => atMs >= fromMs && atMs < toMs);
  const values = window.map((sample) => Number(sample?.snapshot?.preemptions)).filter(Number.isFinite);
  // With two values or more there is a last one, so Number() restates it.
  return values.length < 2 ? null : Math.max(0, Number(values.at(-1)) - values[0]);
}

export function summarizeVllmTelemetry({
  samples = [],
  start,
  end,
  errors = [],
  workload = VLLM_WORKLOAD,
  workloadSkewMs = 0,
}: {
  samples?: readonly EngineSample[];
  /** The scrapes taken just before and just after the measured run. */
  start?: SavedSnapshot | null;
  end?: SavedSnapshot | null;
  errors?: readonly unknown[];
  workload?: Pick<VllmWorkload, "batchStartMs" | "batchDurationMs" | "interactiveResumeStartMs" | "interactiveResumeDurationMs">;
  /** How long after the sampler's origin the load generator started. */
  workloadSkewMs?: number;
} = {}) {
  const available = new Set([...(start?.available ?? []), ...(end?.available ?? [])]);
  const boundary = (value: number): number => Number(value) + Number(workloadSkewMs || 0);
  const borrowFrom = boundary(workload.batchStartMs);
  const contentionFrom = boundary(workload.interactiveResumeStartMs);
  const arrivalsEnd = boundary(Math.max(
    workload.batchStartMs + workload.batchDurationMs,
    workload.interactiveResumeStartMs + workload.interactiveResumeDurationMs,
  ));
  const phases = Object.freeze({
    borrow: Object.freeze({
      fromMs: borrowFrom,
      toMs: contentionFrom,
      running: gaugeSummary(samples.filter(({ atMs }) => atMs >= borrowFrom && atMs < contentionFrom), "running"),
      waiting: gaugeSummary(samples.filter(({ atMs }) => atMs >= borrowFrom && atMs < contentionFrom), "waiting"),
      kvCacheUsage: gaugeSummary(samples.filter(({ atMs }) => atMs >= borrowFrom && atMs < contentionFrom), "kvCacheUsage"),
      preemptionsDelta: counterDeltaForWindow(samples, borrowFrom, contentionFrom),
    }),
    contention: Object.freeze({
      fromMs: contentionFrom,
      toMs: arrivalsEnd,
      running: gaugeSummary(samples.filter(({ atMs }) => atMs >= contentionFrom && atMs < arrivalsEnd), "running"),
      waiting: gaugeSummary(samples.filter(({ atMs }) => atMs >= contentionFrom && atMs < arrivalsEnd), "waiting"),
      kvCacheUsage: gaugeSummary(samples.filter(({ atMs }) => atMs >= contentionFrom && atMs < arrivalsEnd), "kvCacheUsage"),
      preemptionsDelta: counterDeltaForWindow(samples, contentionFrom, arrivalsEnd),
    }),
  });
  const afterArrivals = samples.filter(({ atMs }) => atMs >= arrivalsEnd);
  const queueClear = afterArrivals.find((sample) => Number(sample?.snapshot?.gauges?.waiting) === 0);
  const engineIdle = afterArrivals.find((sample) =>
    Number(sample?.snapshot?.gauges?.waiting) === 0 &&
    Number(sample?.snapshot?.gauges?.running) === 0);
  const kvLow = afterArrivals.find((sample) =>
    Number(sample?.snapshot?.gauges?.kvCacheUsage) <= 0.1);
  const afterReturn = samples.filter(({ atMs }) => atMs >= contentionFrom);
  const atReturn = afterReturn[0] ?? null;
  const waitingCleared = afterReturn.find((sample) => observed(sample?.snapshot?.gauges?.waiting) === 0);
  return Object.freeze({
    sampleCount: samples.length,
    cacheConfig: end?.cacheConfig ?? start?.cacheConfig ?? null,
    scrapeErrors: [...errors],
    missingRequiredMetrics: REQUIRED_VLLM_METRICS.filter((name) => !available.has(name)),
    gauges: Object.freeze({
      running: gaugeSummary(samples, "running"),
      waiting: gaugeSummary(samples, "waiting"),
      kvCacheUsage: gaugeSummary(samples, "kvCacheUsage"),
    }),
    preemptions: {
      start: start?.preemptions ?? null,
      end: end?.preemptions ?? null,
      delta:
        isFiniteNumber(start?.preemptions) && isFiniteNumber(end?.preemptions)
          ? Math.max(0, end.preemptions - start.preemptions)
          : null,
    },
    histograms: Object.freeze(
      Object.fromEntries(
        ["ttft", "itl", "queue", "prefill", "decode", "inference", "e2e"]
          .map((key) => [key, histogramDelta(start?.histograms?.[key], end?.histograms?.[key])]),
      ),
    ),
    phases,
    recovery: Object.freeze({
      lastArrivalAtMs: arrivalsEnd,
      queueClearedAtMs: queueClear?.atMs ?? null,
      queueClearanceMs: queueClear ? Math.max(0, queueClear.atMs - arrivalsEnd) : null,
      engineIdleAtMs: engineIdle?.atMs ?? null,
      engineIdleLatencyMs: engineIdle ? Math.max(0, engineIdle.atMs - arrivalsEnd) : null,
      kvCacheAtOrBelow10PctAtMs: kvLow?.atMs ?? null,
      kvCacheAtOrBelow10PctLatencyMs: kvLow ? Math.max(0, kvLow.atMs - arrivalsEnd) : null,
      note:
        "These are observed vLLM engine states after the last arrival. They do not imply " +
        "that MoFlux reclaimed GPU execution or KV-cache blocks.",
    }),
    scheduledReturn: Object.freeze({
      atMs: contentionFrom,
      sampledAtMs: atReturn?.atMs ?? null,
      kvCacheUsage: observed(atReturn?.snapshot?.gauges?.kvCacheUsage),
      running: observed(atReturn?.snapshot?.gauges?.running),
      waiting: observed(atReturn?.snapshot?.gauges?.waiting),
      firstObservedEmptyQueueAtMs: waitingCleared?.atMs ?? null,
      firstObservedEmptyQueueDelayMs: waitingCleared ? Math.max(0, waitingCleared.atMs - contentionFrom) : null,
      note:
        "Engine-wide snapshot after the scheduled return boundary, and delay to the first sampled " +
        "empty queue. Includes sampling delay, may precede actual demand or grant restoration, " +
        "and does not establish sustained clearance or interactive waiting time. Later queues may form.",
    }),
  });
}

/** A number, or text that reads as one. Anything else is null, and so is an empty string. */
export function observed(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}
