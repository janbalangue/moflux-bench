import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { promLabel, pushMetricsToRelay, renderMetrics } from "../load/metrics-lib.ts";
import { record } from "../load/run-state-lib.ts";
import { runFrom } from "./support.ts";

describe("promLabel", () => {
  test("escapes backslashes, quotes and newlines", () => {
    assert.equal(promLabel('arm "b"\\x'), 'arm \\"b\\"\\\\x');
    assert.equal(promLabel("two\nlines"), "two\\nlines");
    assert.equal(promLabel(13), "13");
    assert.equal(promLabel(["a", "b"]), "a,b");
  });
});

describe("renderMetrics", () => {
  test("emits the same metrics, in the same order, as earlier releases", () => {
    const text = renderMetrics(runFrom());
    assert.ok(text.endsWith("\n"));
    assert.deepEqual(text.split("\n").filter((line) => line.startsWith("# TYPE ")).map((line) => line.slice(7)), [
      "bench_logical_requests_total counter",
      "bench_attempts_total counter",
      "bench_success_total counter",
      "bench_local_rejects_total counter",
      "bench_local_reject_reason_total counter",
      "bench_local_reject_constraint_total counter",
      "bench_upstream_rejects_total counter",
      "bench_borrowed_deadline_abandoned_total counter",
      "bench_server_errors_total counter",
      "bench_request_errors_total counter",
      "bench_transport_errors_total counter",
      "bench_exhausted_total counter",
      "bench_output_tokens_total counter",
      "bench_retry_amplification gauge",
      "bench_latency_p50_ms gauge",
      "bench_ttft_p50_ms gauge",
      "bench_latency_p95_ms gauge",
      "bench_ttft_p95_ms gauge",
      "bench_latency_p99_ms gauge",
      "bench_ttft_p99_ms gauge",
      "bench_run_info gauge",
      "bench_in_flight gauge",
      "generator_saturated_total counter",
      "bench_metrics_relay_push_failures_total counter",
    ]);
    assert.equal(text.split("\n").filter((line) => line.startsWith("# HELP ")).length, 24);
  });

  test("an idle run reports zeros and no latency series", () => {
    const lines = renderMetrics(runFrom("--seed=13")).split("\n");
    assert.ok(lines.includes('bench_logical_requests_total{arm="unknown",seed="13",class="interactive"} 0'));
    assert.ok(lines.includes('bench_logical_requests_total{arm="unknown",seed="13",class="batch"} 0'));
    assert.ok(lines.includes('bench_retry_amplification{arm="unknown",seed="13",class="batch"} 0'));
    assert.ok(lines.includes('bench_run_info{arm="unknown",seed="13"} 1'));
    assert.ok(lines.includes('bench_in_flight{arm="unknown",seed="13"} 0'));
    assert.equal(lines.some((line) => /^bench_(latency|ttft)_p\d+_ms\{/.test(line)), false,
      "a class with no completions has no percentile, so its series is absent");
    assert.equal(lines.some((line) => line.startsWith("bench_local_reject_reason_total{")), false);
    assert.ok(lines.includes(
      "# HELP bench_latency_p95_ms Rolling 30000ms p95 end-to-end latency. Absent for a class with no completions in the window.",
    ));
  });

  test("renders counters, split rejections and rolling percentiles for a busy run", () => {
    const run = runFrom("--arm-label=arm \"b\"\\x", "--seed=12");
    const s = run.stats.interactive;
    Object.assign(s, { logical: 4, attempts: 6, success: 3, localReject: 2, upstreamReject: 1, borrowedDeadlineAbandoned: 1,
      serverError: 2, requestError: 3, transportError: 1, exhausted: 1, outputTokens: 12.6 });
    s.localRejectDetails["sim/queue_limit"] = { pool: "sim", reason: "queue_limit", grantUnavailable: false, count: 2,
      requestedMin: null, requestedMax: null, availableMin: null, availableMax: null, budgetMin: null, budgetMax: null };
    s.localRejectDetails["shared/concurrency_limit/grant_unavailable"] = { pool: "shared", reason: "concurrency_limit",
      grantUnavailable: true, count: 1, requestedMin: null, requestedMax: null, availableMin: null, availableMax: null,
      budgetMin: null, budgetMax: null };
    s.localRejectConstraints = { global: 2, other: 1 };
    for (const latencyMs of [100, 300, 200]) record(run, "interactive", 5, latencyMs, latencyMs / 4, null);
    run.inFlight = 2;
    run.generatorSaturated = 3;
    run.metricsRelayPushFailures = 4;
    const lines = renderMetrics(run).split("\n");
    const labels = 'arm="arm \\"b\\"\\\\x",seed="12"';
    for (const expected of [
      `bench_logical_requests_total{${labels},class="interactive"} 4`,
      `bench_attempts_total{${labels},class="interactive"} 6`,
      `bench_success_total{${labels},class="interactive"} 3`,
      `bench_local_rejects_total{${labels},class="interactive"} 2`,
      `bench_local_reject_reason_total{${labels},class="interactive",pool="sim",reason="queue_limit",grant_unavailable="false"} 2`,
      `bench_local_reject_reason_total{${labels},class="interactive",pool="shared",reason="concurrency_limit",grant_unavailable="true"} 1`,
      `bench_local_reject_constraint_total{${labels},class="interactive",constraint="global"} 2`,
      `bench_local_reject_constraint_total{${labels},class="interactive",constraint="other"} 1`,
      `bench_upstream_rejects_total{${labels},class="interactive"} 1`,
      `bench_borrowed_deadline_abandoned_total{${labels},class="interactive"} 1`,
      `bench_server_errors_total{${labels},class="interactive"} 2`,
      `bench_request_errors_total{${labels},class="interactive"} 3`,
      `bench_transport_errors_total{${labels},class="interactive"} 1`,
      `bench_exhausted_total{${labels},class="interactive"} 1`,
      `bench_output_tokens_total{${labels},class="interactive"} 13`,
      `bench_retry_amplification{${labels},class="interactive"} 1.500`,
      `bench_retry_amplification{${labels},class="batch"} 0`,
      `bench_latency_p50_ms{${labels},class="interactive"} 200.0`,
      `bench_latency_p95_ms{${labels},class="interactive"} 300.0`,
      `bench_ttft_p50_ms{${labels},class="interactive"} 50.0`,
      `bench_ttft_p99_ms{${labels},class="interactive"} 75.0`,
      `bench_run_info{${labels}} 1`,
      `bench_in_flight{${labels}} 2`,
      `generator_saturated_total{${labels}} 3`,
      `bench_metrics_relay_push_failures_total{${labels}} 4`,
    ]) {
      assert.ok(lines.includes(expected), expected);
    }
    assert.equal(lines.some((line) => line.startsWith("bench_latency_p50_ms{") && line.includes('class="batch"')), false);
  });

  test("trims the rolling window before it reports", () => {
    const run = runFrom("--window-ms=200");
    record(run, "batch", 5, 400, 100, null);
    run.stats.batch.samples[0].t = Date.now() - 5_000;
    const text = renderMetrics(run);
    assert.equal(run.stats.batch.samples.length, 0);
    assert.equal(run.stats.batch.phaseSamples.length, 1);
    assert.equal(text.includes("bench_latency_p50_ms{"), false);
    assert.ok(text.includes("Rolling 200ms p50 end-to-end latency."));
  });
});

describe("pushMetricsToRelay", () => {
  /** Replaces fetch and records what was pushed. */
  function stubRelay(t: TestContext, respond: () => Response | Promise<Response>) {
    const pushes: { url: string; method: string | undefined; contentType: string | null; body: string }[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      pushes.push({ url: String(input), method: init?.method, contentType: new Headers(init?.headers).get("content-type"),
        body: String(init?.body) });
      return respond();
    });
    return pushes;
  }

  test("does nothing without a relay", async (t) => {
    const pushes = stubRelay(t, () => new Response("ok"));
    await pushMetricsToRelay(runFrom());
    assert.equal(pushes.length, 0);
  });

  test("posts the rendered metrics, named after the arm and seed", async (t) => {
    const pushes = stubRelay(t, () => new Response("ok"));
    const run = runFrom("--metrics-relay-url=http://127.0.0.1:8200/relay?x=1", "--arm-label=arm a", "--seed=7");
    await pushMetricsToRelay(run);
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].url, "http://127.0.0.1:8200/relay?x=1&run=arm+a%3Aseed-7");
    assert.equal(pushes[0].method, "POST");
    assert.equal(pushes[0].contentType, "text/plain; version=0.0.4");
    assert.ok(pushes[0].body.includes('bench_run_info{arm="arm a",seed="7"} 1'));
    assert.equal(run.metricsRelayPushFailures, 0);
  });

  test("counts a failed push and carries on when the relay is optional", async (t) => {
    const run = runFrom("--metrics-relay-url=http://127.0.0.1:8200/relay");
    stubRelay(t, () => new Response("nope", { status: 503 }));
    await pushMetricsToRelay(run);
    assert.equal(run.metricsRelayPushFailures, 1);
    t.mock.method(globalThis, "fetch", async () => { throw new Error("connect ECONNREFUSED"); });
    await pushMetricsToRelay(run);
    assert.equal(run.metricsRelayPushFailures, 2);
  });

  test("fails the run when the relay is required", async (t) => {
    const run = runFrom("--metrics-relay-url=http://127.0.0.1:8200/relay", "--metrics-relay-required");
    stubRelay(t, () => new Response("nope", { status: 503 }));
    await assert.rejects(pushMetricsToRelay(run),
      /^Error: failed to push benchmark telemetry to http:\/\/127\.0\.0\.1:8200\/relay: HTTP 503$/);
    assert.equal(run.metricsRelayPushFailures, 1);
    t.mock.method(globalThis, "fetch", async () => { throw "socket hang up"; });
    await assert.rejects(pushMetricsToRelay(run), /failed to push benchmark telemetry to .*: socket hang up$/);
  });
});
