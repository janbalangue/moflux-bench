/** The simulator's Prometheus text exposition. */
import { aggregateRate, perStreamRate } from "./usl-lib.ts";
import type { SimPool } from "../types/sim.ts";

export function renderMetrics(pool: SimPool): string {
  const { config, counters } = pool;
  const n = pool.active.size;
  const lines: string[] = [];
  const g = (name: string, help: string, value: number | string) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${value}`);
  };
  const c = (name: string, help: string, value: number | string) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`, `${name} ${value}`);
  };

  g("sim_envelope", "Max concurrent requests the simulated pool will serve.", config.envelope);
  g("sim_queue_bound", "Waiters allowed before the pool returns 429.", config.queue);
  g("sim_sigma", "USL contention parameter in force.", config.sigma);
  g("sim_kappa", "USL coherency parameter in force.", config.kappa);
  g("sim_r1_tokens_per_second", "Single-stream decode rate at n=1.", config.r1);
  g("sim_active", "Requests currently in prefill or decode.", n);
  g("sim_queued", "Requests waiting for an envelope slot.", pool.waiting.length);
  g("sim_per_stream_tokens_per_second", "Current per-stream decode rate.", perStreamRate(config, n, config.r1).toFixed(3));
  g("sim_aggregate_tokens_per_second", "Current pool-wide decode rate.", aggregateRate(config, n, config.r1).toFixed(3));
  g("sim_peak_active", "High-water mark of concurrent served requests.", counters.peakActive);
  g("sim_peak_queued", "High-water mark of queue depth.", counters.peakQueue);

  c("sim_requests_received_total", "Requests accepted at the socket.", counters.received);
  c("sim_requests_admitted_total", "Requests that entered the envelope.", counters.admitted);
  c("sim_rejected_429_total", "Provider-side rate-limit rejections.", counters.rejected429);
  c("sim_failed_500_total", "Injected upstream errors.", counters.failed500);
  c("sim_completed_total", "Requests that streamed to completion.", counters.completed);
  c("sim_disconnected_total", "Requests abandoned by the client mid-flight.", counters.disconnected);
  c("sim_input_tokens_total", "True input tokens consumed.", counters.trueInputTokens);
  c("sim_output_tokens_total", "True output tokens emitted.", counters.trueOutputTokens);
  c("sim_emitted_tokens_total", "Output tokens emitted, counted live per tick.", counters.emittedTokens);

  return lines.join("\n") + "\n";
}
