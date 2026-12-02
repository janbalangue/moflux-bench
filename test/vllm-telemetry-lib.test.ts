import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { VLLM_METAL_WORKLOAD } from "../demo/vllm-contention-lib.ts";
import {
  REQUIRED_VLLM_METRICS,
  VLLM_METRICS,
  isFiniteNumber,
  observed,
  parsePrometheus,
  percentile,
  round,
  snapshotVllmMetrics,
  summarizeVllmTelemetry,
} from "../demo/vllm-telemetry-lib.ts";
import type { EngineSample } from "../types/vllm.ts";

/** A scrape of two engines. Only the TTFT histogram is present. */
const SCRAPE = [
  "# HELP vllm:num_requests_running Number of requests currently running on GPU.",
  "# TYPE vllm:num_requests_running gauge",
  'vllm:num_requests_running{engine="0",model_name="m"} 3.0',
  'vllm:num_requests_running{engine="1",model_name="m"} 1.0',
  'vllm:num_requests_waiting{engine="0",model_name="m"} 2.0',
  'vllm:kv_cache_usage_perc{engine="0",model_name="m"} 0.25',
  'vllm:num_preemptions_total{engine="0",model_name="m"} 4.0',
  'vllm:time_to_first_token_seconds_bucket{le="1.0",engine="0"} 5.0',
  'vllm:time_to_first_token_seconds_bucket{le="0.1",engine="0"} 2.0',
  'vllm:time_to_first_token_seconds_bucket{le="+Inf",engine="0"} 6.0',
  'vllm:time_to_first_token_seconds_bucket{le="0.1",engine="1"} 1.0',
  'vllm:time_to_first_token_seconds_bucket{le="soon",engine="0"} 9.0',
  'vllm:time_to_first_token_seconds_bucket{engine="0"} 9.0',
  'vllm:time_to_first_token_seconds_count{engine="0"} 6.0',
  'vllm:time_to_first_token_seconds_sum{engine="0"} 3.5',
  'vllm:cache_config_info{block_size="16",num_gpu_blocks="320",num_gpu_blocks_override="None"} 1.0',
  "",
].join("\n");

/** A histogram scrape with the given cumulative bucket counts at 0.1s, 1s and +Inf. */
const histogramScrape = (name: keyof typeof VLLM_METRICS, [fast, medium, all]: [number, number, number], sum: number, preemptions: number) => snapshotVllmMetrics([
  `${VLLM_METRICS[name]}_bucket{le="0.1"} ${fast}`, `${VLLM_METRICS[name]}_bucket{le="1.0"} ${medium}`, `${VLLM_METRICS[name]}_bucket{le="+Inf"} ${all}`,
  `${VLLM_METRICS[name]}_count ${all}`, `${VLLM_METRICS[name]}_sum ${sum}`, `vllm:num_preemptions_total ${preemptions}`,
].join("\n"));

const sample = (atMs: number, running: number, waiting: number, kvCacheUsage: number, preemptions: number): EngineSample =>
  ({ atMs, snapshot: { gauges: { running, waiting, kvCacheUsage }, preemptions } });
/** One arm of the Metal workload: batch arrives at 25s, interactive returns at 60s, and arrivals end at 85s. */
const RUN = [
  sample(10_000, 1, 0, 0.05, 0), sample(30_000, 4, 2, 0.5, 0), sample(45_000, 4, 6, 0.9, 1), sample(59_000, 4, 3, 0.95, 3), sample(61_000, 4, 5, 1, 3),
  sample(70_000, 4, 0, 0.8, 4), sample(80_000, 3, 1, 0.6, 6), sample(86_000, 2, 1, 0.4, 6), sample(90_000, 1, 0, 0.2, 6), sample(95_000, 0, 0, 0.05, 6),
];
const gauge = (samples: number, min: number, p50: number, p95: number, max: number, mean: number, nonzeroShare: number) => ({ samples, min, p50, p95, max, mean, nonzeroShare });

describe("parsePrometheus", () => {
  test("reads each sample's name, labels and value, and skips comments, exemplars' tails and what is not a number", () => {
    const rows = parsePrometheus([
      "# TYPE m counter", "", 'm{a="x\\"y",b="line\\nbreak",c="back\\\\slash"} 1 1700000000000', "m2 NaN", "m3 +Inf", "m4 Infinity", 'm5 1e3 # {trace_id="abc"} 0.5',
      "bad line here", "m6{} 7", "9bad 1", "  ns:sub_total{le=\"0.5\"}   2.5  ", "m7 -3\r",
    ].join("\n"));
    assert.deepEqual(rows, [
      { name: "m", labels: { a: 'x"y', b: "line\nbreak", c: "back\\slash" }, value: 1 },
      { name: "m4", labels: {}, value: Infinity },
      { name: "m5", labels: {}, value: 1000 },
      { name: "m6", labels: {}, value: 7 },
      { name: "ns:sub_total", labels: { le: "0.5" }, value: 2.5 },
      { name: "m7", labels: {}, value: -3 },
    ]);
    assert.ok(rows.every((row) => Object.isFrozen(row)));
    for (const nothing of ["", null, undefined, "# only a comment"]) assert.deepEqual(parsePrometheus(nothing), []);
  });
});

describe("snapshotVllmMetrics", () => {
  test("the engine's metrics have short names, and a claim needs eleven of them", () => {
    assert.deepEqual(VLLM_METRICS, {
      running: "vllm:num_requests_running", waiting: "vllm:num_requests_waiting", kvCacheUsage: "vllm:kv_cache_usage_perc", preemptions: "vllm:num_preemptions",
      ttft: "vllm:time_to_first_token_seconds", itl: "vllm:inter_token_latency_seconds", queue: "vllm:request_queue_time_seconds",
      prefill: "vllm:request_prefill_time_seconds", decode: "vllm:request_decode_time_seconds", inference: "vllm:request_inference_time_seconds",
      e2e: "vllm:e2e_request_latency_seconds",
    });
    assert.deepEqual(REQUIRED_VLLM_METRICS, ["running", "waiting", "kvCacheUsage", "preemptions", "ttft", "itl", "queue", "prefill", "decode", "inference", "e2e"]);
    assert.ok(Object.isFrozen(VLLM_METRICS) && Object.isFrozen(REQUIRED_VLLM_METRICS));
  });

  test("gauges, counters and histogram buckets are summed over the engine's label dimensions", () => {
    const snapshot = snapshotVllmMetrics(SCRAPE);
    assert.deepEqual(snapshot, {
      gauges: { running: 4, waiting: 2, kvCacheUsage: 0.25 },
      // A counter is found under its name with or without the `_total` suffix.
      preemptions: 4,
      histograms: {
        ttft: { count: 6, sum: 3.5, buckets: [{ le: 0.1, value: 3 }, { le: 1, value: 5 }, { le: Infinity, value: 6 }] },
        itl: null, queue: null, prefill: null, decode: null, inference: null, e2e: null,
      },
      available: ["running", "waiting", "kvCacheUsage", "preemptions", "ttft"],
      // A label that is not a whole number reads as unknown.
      cacheConfig: { blockSize: 16, numGpuBlocks: 320, numGpuBlocksOverride: null },
    });
    for (const part of [snapshot, snapshot.gauges, snapshot.histograms, snapshot.histograms.ttft, snapshot.histograms.ttft?.buckets, snapshot.available, snapshot.cacheConfig]) {
      assert.ok(Object.isFrozen(part));
    }
  });

  test("a scrape with none of the metrics has nothing available", () => {
    assert.deepEqual(snapshotVllmMetrics("process_cpu_seconds_total 5\n"), {
      gauges: { running: null, waiting: null, kvCacheUsage: null }, preemptions: null,
      histograms: { ttft: null, itl: null, queue: null, prefill: null, decode: null, inference: null, e2e: null }, available: [], cacheConfig: null,
    });
    // A histogram with only its count, or only buckets, is still a histogram.
    assert.deepEqual(snapshotVllmMetrics("vllm:e2e_request_latency_seconds_count 0\n").histograms.e2e, { count: 0, sum: null, buckets: [] });
    assert.deepEqual(snapshotVllmMetrics('vllm:request_queue_time_seconds_bucket{le="2"} 1\n').histograms.queue, { count: null, sum: null, buckets: [{ le: 2, value: 1 }] });
    assert.deepEqual(snapshotVllmMetrics("vllm:num_preemptions 2\nvllm:num_preemptions_total 5\n").preemptions, 7);
  });
});

describe("the shared arithmetic", () => {
  test("a percentile is the nearest rank among the finite numbers", () => {
    assert.equal(percentile([3, 1, 2], 0.5), 2);
    assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
    assert.equal(percentile([1, null, "x", 5, Number.NaN], 0.95), 5);
    assert.equal(percentile([4, 9], 0), 4);
    assert.equal(percentile([4, 9], 1), 9);
    assert.equal(percentile([], 0.5), null);
    assert.equal(percentile(["7"], 0.5), null);
  });

  test("rounding keeps four places unless told otherwise, and only a finite number is rounded", () => {
    assert.deepEqual([round(1.23456), round(2 / 3), round(2.5, 0), round(1.25, 1), round(-0.00004)], [1.2346, 0.6667, 3, 1.3, -0]);
    assert.deepEqual([round(null), round(Number.NaN), round(Infinity), round("5"), round(undefined)], [null, null, null, null, null]);
  });

  test("an observed value is a number or text that reads as one", () => {
    assert.deepEqual([5, "7", 0, " 2.5 ", true].map(observed), [5, 7, 0, 2.5, 1]);
    assert.deepEqual([null, undefined, "", "x", Number.NaN, Infinity, {}].map(observed), [null, null, null, null, null, null, null]);
    assert.deepEqual([1, 0, -2.5, Number.NaN, Infinity, "1", null].map(isFiniteNumber), [true, true, true, false, false, false, false]);
  });
});

describe("summarizeVllmTelemetry", () => {
  const start = histogramScrape("ttft", [2, 5, 6], 3.5, 0);
  const end = histogramScrape("ttft", [4, 15, 16], 9.5, 6);
  const summary = summarizeVllmTelemetry({ samples: RUN, start, end, errors: ["scrape 7 timed out"], workload: VLLM_METAL_WORKLOAD });

  test("each gauge is summarized over the whole run", () => {
    assert.equal(summary.sampleCount, 10);
    assert.deepEqual(summary.gauges, {
      running: gauge(10, 0, 3, 4, 4, 2.7, 0.9), waiting: gauge(10, 0, 1, 6, 6, 1.8, 0.6), kvCacheUsage: gauge(10, 0.05, 0.5, 1, 1, 0.545, 1),
    });
    assert.deepEqual(summary.scrapeErrors, ["scrape 7 timed out"]);
    assert.deepEqual(summary.missingRequiredMetrics, ["running", "waiting", "kvCacheUsage", "itl", "queue", "prefill", "decode", "inference", "e2e"]);
    assert.equal(summary.cacheConfig, null);
  });

  test("and over the borrow and contention phases, each with the preemptions it saw", () => {
    assert.deepEqual(summary.phases, {
      borrow: { fromMs: 25_000, toMs: 60_000, running: gauge(3, 4, 4, 4, 4, 4, 1), waiting: gauge(3, 2, 3, 6, 6, 3.6667, 1),
        kvCacheUsage: gauge(3, 0.5, 0.9, 0.95, 0.95, 0.7833, 1), preemptionsDelta: 3 },
      contention: { fromMs: 60_000, toMs: 85_000, running: gauge(3, 3, 4, 4, 4, 3.6667, 1), waiting: gauge(3, 0, 1, 5, 5, 2, 0.6667),
        kvCacheUsage: gauge(3, 0.6, 0.8, 1, 1, 0.8, 1), preemptionsDelta: 3 },
    });
  });

  test("the run's counters and timings are the difference between its first and last scrape", () => {
    assert.deepEqual(summary.preemptions, { start: 0, end: 6, delta: 6 });
    assert.deepEqual(summary.histograms, {
      // Ten requests, two of them inside 0.1s and all inside 1s.
      ttft: { count: 10, sum: 6, mean: 0.6, p50: 1, p95: 1, p99: 1, unit: "seconds" },
      itl: null, queue: null, prefill: null, decode: null, inference: null, e2e: null,
    });
    // A quantile that falls in the unbounded bucket is not known, and a counter that went backward counts as zero.
    const slow = summarizeVllmTelemetry({ start: histogramScrape("e2e", [2, 5, 6], 3.5, 9), end: histogramScrape("e2e", [3, 6, 16], 30, 4) });
    assert.deepEqual(slow.histograms.e2e, { count: 10, sum: 26.5, mean: 2.65, p50: null, p95: null, p99: null, unit: "seconds" });
    assert.deepEqual(slow.preemptions, { start: 9, end: 4, delta: 0 });
    const idle = summarizeVllmTelemetry({ start, end: start });
    assert.deepEqual(idle.histograms.ttft, { count: 0, sum: 0, mean: null, p50: null, p95: null, p99: null, unit: "seconds" });
  });

  test("what the engine showed after the last arrival, and at the scheduled return, is reported without a claim", () => {
    const { note: recoveryNote, ...recovery } = summary.recovery;
    assert.deepEqual(recovery, {
      lastArrivalAtMs: 85_000, queueClearedAtMs: 90_000, queueClearanceMs: 5_000, engineIdleAtMs: 95_000, engineIdleLatencyMs: 10_000,
      kvCacheAtOrBelow10PctAtMs: 95_000, kvCacheAtOrBelow10PctLatencyMs: 10_000,
    });
    assert.ok(recoveryNote.endsWith("They do not imply that MoFlux reclaimed GPU execution or KV-cache blocks."));
    const { note: returnNote, ...scheduledReturn } = summary.scheduledReturn;
    assert.deepEqual(scheduledReturn, { atMs: 60_000, sampledAtMs: 61_000, kvCacheUsage: 1, running: 4, waiting: 5, firstObservedEmptyQueueAtMs: 70_000, firstObservedEmptyQueueDelayMs: 10_000 });
    assert.ok(returnNote.startsWith("Engine-wide snapshot after the scheduled return boundary"));
    for (const part of [summary, summary.gauges, summary.phases, summary.phases.borrow, summary.histograms, summary.recovery, summary.scheduledReturn]) assert.ok(Object.isFrozen(part));
  });

  test("the phases move with the load generator's start, which may trail the sampler's", () => {
    const skewed = summarizeVllmTelemetry({ samples: RUN, workload: VLLM_METAL_WORKLOAD, workloadSkewMs: 1_500 });
    assert.deepEqual([skewed.phases.borrow.fromMs, skewed.phases.contention.fromMs, skewed.phases.contention.toMs, skewed.recovery.lastArrivalAtMs], [26_500, 61_500, 86_500, 86_500]);
    // The 61s sample now falls in the borrow phase, and the 86s one in contention.
    assert.deepEqual([skewed.phases.borrow.waiting?.samples, skewed.phases.borrow.preemptionsDelta, skewed.phases.contention.waiting?.samples, skewed.phases.contention.preemptionsDelta], [4, 3, 3, 2]);
    assert.deepEqual([skewed.scheduledReturn.sampledAtMs, skewed.scheduledReturn.waiting, skewed.recovery.queueClearanceMs], [70_000, 0, 3_500]);
  });

  test("with no samples every reading is unknown, and every required metric is missing", () => {
    const empty = summarizeVllmTelemetry();
    assert.deepEqual([empty.sampleCount, empty.gauges, empty.preemptions, empty.cacheConfig], [0, { running: null, waiting: null, kvCacheUsage: null }, { start: null, end: null, delta: null }, null]);
    assert.deepEqual(empty.missingRequiredMetrics, REQUIRED_VLLM_METRICS);
    // The default workload is the CUDA one, whose batch also arrives at 25s and whose arrivals end at 85s.
    assert.deepEqual(empty.phases.borrow, { fromMs: 25_000, toMs: 60_000, running: null, waiting: null, kvCacheUsage: null, preemptionsDelta: null });
    assert.deepEqual([empty.recovery.queueClearedAtMs, empty.recovery.engineIdleLatencyMs, empty.scheduledReturn.sampledAtMs, empty.scheduledReturn.waiting], [null, null, null, null]);
    // A phase with one sample has gauges, and no counter difference to take.
    const one = summarizeVllmTelemetry({ samples: [sample(30_000, 4, 2, 0.5, 7), { atMs: 40_000 }, { atMs: 65_000, snapshot: null }], workload: VLLM_METAL_WORKLOAD });
    assert.deepEqual([one.phases.borrow.running, one.phases.borrow.preemptionsDelta, one.phases.contention.waiting], [gauge(1, 4, 4, 4, 4, 4, 1), null, null]);
    // The pinned pool is read from the later scrape, or from the earlier one when the later lacks it.
    const pinned = snapshotVllmMetrics(SCRAPE);
    assert.equal(summarizeVllmTelemetry({ start: pinned, end: start }).cacheConfig, pinned.cacheConfig);
    assert.equal(summarizeVllmTelemetry({ start: pinned, end: pinned }).missingRequiredMetrics.includes("ttft"), false);
  });
});
