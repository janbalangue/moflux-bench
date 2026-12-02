/** The replica's counters and their Prometheus text exposition. */
import type { ReplicaConfig, ReplicaState } from "../types/replica.ts";

/** A replica's state before it has seen a request. */
export function createReplicaState(): ReplicaState {
  return {
    counters: {
      received: 0,
      admitted: 0,
      rejectedConcurrency: 0,
      rejectedBudget: 0,
      rejectedQueueTimeout: 0,
      upstream2xx: 0,
      upstream429: 0,
      upstream5xx: 0,
      transportErrors: 0,
      clientDisconnects: 0,
      tokensReserved: 0,
      tokensActual: 0,
      admissionWaitMsSum: 0,
      admissionOverheadMsSum: 0,
      admissionOverheadCount: 0,
      admissionOverheadByOutcome: {
        admitted: { sumMs: 0, count: 0 },
        rejected: { sumMs: 0, count: 0 },
      },
    },
    inFlight: 0,
    queueDepth: 0,
  };
}

export function renderMetrics(config: Readonly<ReplicaConfig>, state: ReplicaState): string {
  const { counters } = state;
  const L = `{arm="${config.arm}",replica="${config.id}"}`;
  const lines: string[] = [];
  const g = (n: string, h: string, v: number | string) => lines.push(`# HELP ${n} ${h}`, `# TYPE ${n} gauge`, `${n}${L} ${v}`);
  const c = (n: string, h: string, v: number | string) => lines.push(`# HELP ${n} ${h}`, `# TYPE ${n} counter`, `${n}${L} ${v}`);

  g("replica_in_flight", "Requests currently forwarded upstream.", state.inFlight);
  g("replica_queue_depth", "Requests waiting for local admission.", state.queueDepth);
  g("replica_max_concurrent", "Configured local concurrency cap.", config.maxConcurrent);
  if (config.arm === "static-partition") {
    g("replica_interactive_max_concurrent", "Configured interactive-class local cap.", config.interactiveMaxConcurrent);
    g("replica_batch_max_concurrent", "Configured batch-class local cap.", config.batchMaxConcurrent);
  }
  g("replica_token_budget", "Configured token budget (0 = disabled).", config.tokenBudget);
  g(
    "replica_admission_overhead_ms_avg",
    "Mean cost of the admission decision itself.",
    counters.admissionOverheadCount === 0
      ? 0
      : (counters.admissionOverheadMsSum / counters.admissionOverheadCount).toFixed(4),
  );
  c(
    "replica_admission_overhead_ms_sum",
    "Cumulative milliseconds spent making admission decisions.",
    counters.admissionOverheadMsSum.toFixed(4),
  );
  c(
    "replica_admission_overhead_decisions_total",
    "Admission decisions included in the overhead measurement.",
    counters.admissionOverheadCount,
  );
  if (config.arm === "redis") {
    for (const outcome of ["admitted", "rejected"] as const) {
      const measured = counters.admissionOverheadByOutcome[outcome];
      const labels = `{arm="${config.arm}",replica="${config.id}",outcome="${outcome}"}`;
      lines.push(
        `replica_admission_decision_seconds_sum${labels} ${(measured.sumMs / 1000).toFixed(9)}`,
        `replica_admission_decision_seconds_count${labels} ${measured.count}`,
      );
    }
  }

  c("replica_received_total", "Requests received from clients.", counters.received);
  c("replica_admitted_total", "Requests admitted locally.", counters.admitted);
  c("replica_rejected_concurrency_total", "Local concurrency rejections.", counters.rejectedConcurrency);
  c("replica_rejected_budget_total", "Token-budget rejections.", counters.rejectedBudget);
  c("replica_rejected_queue_timeout_total", "Queue-wait timeouts.", counters.rejectedQueueTimeout);
  c("replica_upstream_2xx_total", "Successful upstream responses.", counters.upstream2xx);
  c("replica_upstream_429_total", "Upstream rate-limit responses.", counters.upstream429);
  c("replica_upstream_5xx_total", "Upstream server errors.", counters.upstream5xx);
  c("replica_transport_errors_total", "Upstream transport failures.", counters.transportErrors);
  c("replica_client_disconnects_total", "Clients that hung up mid-flight.", counters.clientDisconnects);
  c("replica_tokens_reserved_total", "Tokens reserved at admission.", counters.tokensReserved);
  c("replica_tokens_actual_total", "Tokens actually consumed per upstream usage.", counters.tokensActual);

  return lines.join("\n") + "\n";
}
