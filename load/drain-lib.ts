/** Lets outstanding requests settle after the last arrival. */
import { sleep } from "./run-state-lib.ts";
import type { DrainResult, LoadRun } from "../types/loadgen-run.ts";
import type { CensoredRequest } from "../types/summary.ts";

/**
 * Let outstanding work settle so the summary is not truncated mid-stream.
 *
 * The bound is on lack of progress, not on elapsed time. A drain that is still
 * completing requests is not stuck, and in the uncontrolled arm the last one
 * out is routinely a batch call in the middle of a multi-thousand-token decode
 * at a degraded per-stream rate. Failing that run would delete the arm's own
 * tail — the very thing the comparison exists to measure — and would do it
 * non-deterministically, since the trace fixes what is requested but not how
 * fast the host serves it.
 *
 * Every arm replays the same trace through the same rule, so extending the
 * wait cannot flatter one of them: a slow arm pays for its tail in the recorded
 * latency percentiles instead of crashing the sweep.
 *
 * Resolves when nothing is outstanding, or when the survivors have been
 * censored. Rejects, after aborting the run, when the drain fails.
 */
export async function drainOutstanding(run: LoadRun, activeIssues: ReadonlySet<Promise<void>>): Promise<DrainResult> {
  const { config, stats, liveRequests } = run;
  const drainStartedAt = Date.now();
  const drainHardDeadline = drainStartedAt + config.drainMaxMs;
  let lastProgressAt = drainStartedAt;
  let lastActiveCount = activeIssues.size;
  let drainStalled = false;
  while (activeIssues.size > 0) {
    if (Date.now() >= drainHardDeadline) break;
    if (Date.now() - lastProgressAt >= config.drainIdleMs) {
      drainStalled = true;
      break;
    }
    await sleep(100);
    // Either a request finished, or one of the survivors advanced a state or took
    // another stream frame. A single slow decode is the normal tail of the
    // uncontrolled arm and must not be mistaken for a stall.
    if (activeIssues.size < lastActiveCount) {
      lastActiveCount = activeIssues.size;
      lastProgressAt = Date.now();
    }
    for (const record of liveRequests.values()) {
      if (record.updatedAt > lastProgressAt) lastProgressAt = record.updatedAt;
    }
  }
  if (activeIssues.size === 0) {
    return { startedAt: drainStartedAt, outcome: "complete", cause: null, censoredRequests: [] };
  }

  const remaining = activeIssues.size;
  const elapsedMs = Date.now() - drainStartedAt;
  const snapshotAtMs = Date.now();
  const drainCensoredRequests: CensoredRequest[] = [...liveRequests.values()]
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((r) => ({
      requestId: r.id,
      class: r.class,
      arrivalMs: Math.round(r.arrivalMs),
      attempt: r.attempt + 1,
      maxAttempts: config.maxAttempts,
      phase: r.phase,
      lastStatus: r.lastStatus ?? null,
      inputChars: r.inputChars,
      maxTokens: r.maxTokens,
      outputTokensObserved: Math.round(r.outputTokens ?? 0),
      ageMs: snapshotAtMs - r.startedAt,
    }));
  const stragglers = drainCensoredRequests.slice(0, 10).map(
    (r) =>
      `${r.requestId} class=${r.class} arrivalMs=${r.arrivalMs} ` +
      `attempt=${r.attempt}/${r.maxAttempts} phase=${r.phase} ` +
      `lastStatus=${r.lastStatus ?? "none"} inputChars=${r.inputChars} maxTokens=${r.maxTokens} ` +
      `outputTokens=${r.outputTokensObserved} ageMs=${r.ageMs}`,
  );
  const cause = drainStalled
    ? `no request completed for ${config.drainIdleMs}ms (--drain-idle-ms)`
    : `drain exceeded ${config.drainMaxMs}ms (--drain-max-ms)`;
  const detail = [
    `load generator drain ${drainStalled ? "failed" : "reached hard cap"} with ${remaining} request(s) still active after ${elapsedMs}ms: ${cause}`,
    ...stragglers.map((line) => `  ${line}`),
  ].join("\n");

  // Ordinary benchmarks fail lack-of-progress timeouts. The opt-in backend
  // experiment retains stalled requests as censored evidence instead of
  // aborting the arm and deleting its tail.
  if ((drainStalled && !config.backendAvailability) || config.drainTimeoutMode !== "censor") {
    run.runAbort.abort(new Error(detail));
    await Promise.allSettled([...activeIssues]);
    throw new Error(detail);
  }

  for (const snapshot of drainCensoredRequests) {
    const s = stats[snapshot.class];
    if (!s) continue;
    s.drainTimeoutCensored += 1;
    s.drainTimeoutSnapshots.push(snapshot);
  }
  console.warn(`${detail}\ncontinuing with ${remaining} censored incomplete request(s)`);
  // Abort every surviving client request only after its censoring snapshot is
  // recorded. issue() sees the shared abort and exits without misclassifying
  // the teardown as a transport error.
  run.runAbort.abort(new Error(detail));
  await Promise.allSettled([...activeIssues]);
  return {
    startedAt: drainStartedAt,
    outcome: "censored",
    cause: drainStalled ? "idle_stall" : "hard_max",
    censoredRequests: drainCensoredRequests,
  };
}
