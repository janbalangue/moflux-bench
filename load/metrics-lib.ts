/** The load generator's Prometheus text metrics, and their push to a relay. */
import { REQUEST_CLASSES, pruneWindows } from "./run-state-lib.ts";
import { percentile } from "./summary-lib.ts";
import type { ClassStats, LoadRun } from "../types/loadgen-run.ts";
import type { RequestClass } from "../types/trace.ts";

/** One sample line: its label set and its value. */
type MetricRow = [string, number | string];

export function promLabel(value: unknown): string {
  return String(value).replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll("\"", "\\\"");
}

/** The run's metrics in Prometheus text format. Trims the rolling window first. */
export function renderMetrics(run: LoadRun): string {
  const { config, stats } = run;
  pruneWindows(run);
  const lines: string[] = [];
  const emit = (type: string, name: string, help: string, rows: MetricRow[]) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, value] of rows) lines.push(`${name}${labels} ${value}`);
  };
  const arm = promLabel(config.armLabel);
  const seed = promLabel(config.seed);
  const L = (cls: RequestClass) => `{arm="${arm}",seed="${seed}",class="${promLabel(cls)}"}`;

  const rows = (pick: (s: ClassStats) => number | string): MetricRow[] =>
    REQUEST_CLASSES.map((cls) => [L(cls), pick(stats[cls])]);
  /** Like `rows`, but drops any class whose value is missing rather than zero. */
  const observedRows = (pick: (s: ClassStats) => number | null): MetricRow[] =>
    REQUEST_CLASSES.flatMap((cls): MetricRow[] => {
      const value = pick(stats[cls]);
      return value !== null && Number.isFinite(value) ? [[L(cls), value.toFixed(1)]] : [];
    });

  emit("counter", "bench_logical_requests_total", "Logical requests issued.", rows((s) => s.logical));
  emit("counter", "bench_attempts_total", "HTTP attempts including retries.", rows((s) => s.attempts));
  emit("counter", "bench_success_total", "Logical requests that completed.", rows((s) => s.success));
  emit("counter", "bench_local_rejects_total", "Cheap rejects at the admission layer.", rows((s) => s.localReject));
  {
    const detailRows: MetricRow[] = [];
    for (const cls of REQUEST_CLASSES) {
      for (const detail of Object.values(stats[cls].localRejectDetails)) {
        detailRows.push([
          `{arm="${arm}",seed="${seed}",class="${promLabel(cls)}",pool="${promLabel(detail.pool)}",reason="${promLabel(detail.reason)}",grant_unavailable="${detail.grantUnavailable === true}"}`,
          detail.count,
        ]);
      }
    }
    emit(
      "counter",
      "bench_local_reject_reason_total",
      "Local admission rejects split by pool, exact reason, and whether the pool had a zero capacity envelope.",
      detailRows,
    );
  }
  {
    const constraintRows: MetricRow[] = [];
    for (const cls of REQUEST_CLASSES) {
      for (const [constraint, count] of Object.entries(stats[cls].localRejectConstraints)) {
        constraintRows.push([
          `{arm="${arm}",seed="${seed}",class="${promLabel(cls)}",constraint="${promLabel(constraint)}"}`,
          count,
        ]);
      }
    }
    emit(
      "counter",
      "bench_local_reject_constraint_total",
      "Local admission rejects split by the capacity layer that bound the decision.",
      constraintRows,
    );
  }
  emit("counter", "bench_upstream_rejects_total", "429s earned after upstream work.", rows((s) => s.upstreamReject));
  emit(
    "counter",
    "bench_borrowed_deadline_abandoned_total",
    "Admitted requests shed when a borrowed admission slot's deadline expired.",
    rows((s) => s.borrowedDeadlineAbandoned),
  );
  emit("counter", "bench_server_errors_total", "Unattributed 5xx responses.", rows((s) => s.serverError));
  emit(
    "counter",
    "bench_request_errors_total",
    "Unexpected non-admission HTTP or streamed protocol errors.",
    rows((s) => s.requestError),
  );
  emit("counter", "bench_transport_errors_total", "Connection failures.", rows((s) => s.transportError));
  emit("counter", "bench_exhausted_total", "Logical requests that never succeeded.", rows((s) => s.exhausted));
  emit("counter", "bench_output_tokens_total", "Output tokens delivered to clients.", rows((s) => Math.round(s.outputTokens)));

  emit(
    "gauge",
    "bench_retry_amplification",
    "Attempts per logical request. 1.0 means no retries.",
    rows((s) => (s.logical === 0 ? 0 : (s.attempts / s.logical).toFixed(3))),
  );

  const quantiles: [number, string][] = [
    [0.5, "p50"],
    [0.95, "p95"],
    [0.99, "p99"],
  ];
  for (const [p, label] of quantiles) {
    // A class with no completions in the rolling window has no percentile, and
    // a scrape that published 0 there would teach a dashboard the same lie the
    // summary used to tell. The series is omitted for that class instead.
    emit(
      "gauge",
      `bench_latency_${label}_ms`,
      `Rolling ${config.windowMs}ms ${label} end-to-end latency. Absent for a class with no completions in the window.`,
      observedRows((s) => percentile(s.samples.map((x) => x.latencyMs), p)),
    );
    emit(
      "gauge",
      `bench_ttft_${label}_ms`,
      `Rolling ${config.windowMs}ms ${label} time to first token. Absent for a class with no completions in the window.`,
      observedRows((s) => percentile(s.samples.map((x) => x.ttftMs), p)),
    );
  }

  lines.push(
    "# HELP bench_run_info Benchmark run identity. Always 1 for an active or retained run.",
    "# TYPE bench_run_info gauge",
    `bench_run_info{arm="${arm}",seed="${seed}"} 1`,
    "# HELP bench_in_flight Logical requests currently outstanding.",
    "# TYPE bench_in_flight gauge",
    `bench_in_flight{arm="${arm}",seed="${seed}"} ${run.inFlight}`,
    "# HELP generator_saturated_total Arrivals dropped by the generator. Non-zero invalidates the run.",
    "# TYPE generator_saturated_total counter",
    `generator_saturated_total{arm="${arm}",seed="${seed}"} ${run.generatorSaturated}`,
    "# HELP bench_metrics_relay_push_failures_total Telemetry pushes that failed before reaching the relay.",
    "# TYPE bench_metrics_relay_push_failures_total counter",
    `bench_metrics_relay_push_failures_total{arm="${arm}",seed="${seed}"} ${run.metricsRelayPushFailures}`,
  );
  return lines.join("\n") + "\n";
}

/**
 * Pushes the current metrics to the relay, when one is configured. A failed
 * push is counted, and throws only when the relay is required.
 */
export async function pushMetricsToRelay(run: LoadRun): Promise<void> {
  const { config } = run;
  if (!config.metricsRelayUrl) return;
  const url = new URL(config.metricsRelayUrl);
  url.searchParams.set("run", `${config.armLabel}:seed-${config.seed}`);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "text/plain; version=0.0.4" },
      body: renderMetrics(run),
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    run.metricsRelayPushFailures += 1;
    if (config.metricsRelayRequired) {
      throw new Error(
        `failed to push benchmark telemetry to ${config.metricsRelayUrl}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
