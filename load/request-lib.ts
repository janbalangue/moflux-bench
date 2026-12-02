/** One logical request, including its retries. */
import {
  borrowedSlotDeadline,
  classifyAdmission,
  recordBorrowedDeadlineResponse,
  recordLocalReject,
  recordServerError,
  recordTornAttempt,
} from "./admission-lib.ts";
import { attemptBody, attemptHeaders, requestBody } from "./request-body-lib.ts";
import { chooseRetryDelay } from "./retry-policy.ts";
import { markAttempt, markResponseHeaders, markSuccess, offsetMs, record, recordRequestError, sleep } from "./run-state-lib.ts";
import { readCompletionStream } from "./stream-lib.ts";
import type { ClassStats, LoadRun, RequestProgress } from "../types/loadgen-run.ts";
import type { AttemptSample } from "../types/summary.ts";
import type { TraceEntry } from "../types/trace.ts";

/** Waits before the next attempt and records which policy decided the wait. */
export async function backoff(
  run: LoadRun,
  s: ClassStats,
  entry: TraceEntry,
  attempt: number,
  response: Response | undefined,
): Promise<void> {
  const decision = chooseRetryDelay({
    response,
    honorRetryHints: run.config.honorRetryHints,
    baseMs: run.config.backoffBaseMs,
    attempt,
    jitter: entry.retryJitter[attempt],
  });
  if (decision.kind === "blind") {
    s.retryHints.blindSleepMs += decision.waitMs;
  } else {
    s.retryHints.received += 1;
    if (decision.applied) s.retryHints.applied += 1;
    s.retryHints.hintedSleepMs += decision.waitMs;
  }
  await sleep(decision.waitMs, run.runAbort.signal);
}

/**
 * Issues one trace entry and retries it until it completes, the attempts run
 * out, or the run is aborted. Every outcome is recorded in the run's stats.
 *
 * While it is in flight the request keeps a progress record in
 * `run.liveRequests`. A failed drain has to say which request is unfinished
 * and what it was doing. A bare count cannot separate a slow decode from a
 * hung socket, and that is exactly the distinction between a legitimate tail
 * and a broken harness.
 */
export async function issue(run: LoadRun, entry: TraceEntry): Promise<void> {
  const { config } = run;
  const cls = entry.class;
  const s = run.stats[cls];
  s.logical += 1;
  run.inFlight += 1;

  const isBatch = cls === "batch";
  const progress: RequestProgress = {
    id: entry.id,
    class: cls,
    arrivalMs: entry.arrivalMs,
    maxTokens: entry.maxTokens ?? (isBatch ? config.batchMaxTokens : config.interactiveMaxTokens),
    inputChars: entry.inputChars ?? (isBatch ? config.batchInputChars : config.interactiveInputChars),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    attempt: 0,
    phase: "scheduled",
    lastStatus: null,
    outputTokens: 0,
  };
  run.liveRequests.set(entry.id, progress);
  /**
   * Marks forward motion. The drain watches this, not the in-flight count: a
   * lone request still receiving stream frames is progressing, and a socket
   * that died holding a 200 is not. Only the second is a reason to fail a run.
   */
  const touch = (phase: string) => {
    progress.phase = phase;
    progress.updatedAt = Date.now();
  };
  const baseBody = requestBody(config, entry);
  const logicalStart = performance.now();
  const targets = isBatch ? config.batchTargets : config.interactiveTargets;

  try {
    for (let attempt = 0; attempt < config.maxAttempts; attempt += 1) {
      s.attempts += 1;
      markAttempt(run, cls);
      progress.attempt = attempt;
      touch("request");
      // *EpochMs fields read the host wall clock the scheduler probe and grant
      // sampler use; the monotonic offsets remain for within-run durations.
      const attemptSample: AttemptSample | null = config.backendAvailability ? {
        requestId: `moflux-bench-${entry.id}-a${attempt + 1}`,
        sentAtMs: offsetMs(run), sentAtEpochMs: Date.now(),
        firstTokenAtMs: null, firstTokenAtEpochMs: null,
        endedAtMs: null, endedAtEpochMs: null,
        httpStatus: null, outcome: "failed",
      } : null;
      if (attemptSample) s.attemptSamples.push(attemptSample);
      const retryAfter = async (response: Response | undefined) => {
        if (attempt + 1 < config.maxAttempts) {
          touch("backoff");
          await backoff(run, s, entry, attempt, response);
        }
      };
      let response: Response | undefined;
      // Declared at attempt scope so the catch below can attribute a torn
      // stream to an expired borrowed-slot deadline. Admission happens
      // somewhere between these two instants, which is what makes the
      // attribution a bracket rather than a single comparison.
      const attemptStartedAtMs = performance.now();
      let borrowedSlotDeadlineMs: number | null = null;
      let responseHeadersAtMs: number | null = null;
      try {
        const target = targets[entry.targetSlots[attempt] % targets.length];
        const providerSeed = entry.providerSeeds[attempt];
        const body = attemptBody(config, baseBody, providerSeed, attemptSample);
        response = await fetch(`${target}${run.providerPath}`, {
          method: "POST",
          headers: attemptHeaders(config, entry, attempt),
          body: JSON.stringify(body),
          signal: run.runAbort.signal,
        });

        if (attemptSample) {
          attemptSample.httpStatus = response.status;
          attemptSample.admissionId = response.headers.get("x-admission-id");
          attemptSample.admissionReason = response.headers.get("x-admission-reason");
          attemptSample.responseHeadersAtMs = offsetMs(run);
          attemptSample.responseHeadersAtEpochMs = Date.now();
        }
        progress.lastStatus = response.status;
        const responseAdmissionClass = response.headers.get("x-admission-class") ?? "unclassified";
        s.admissionClassResponses[responseAdmissionClass] =
          (s.admissionClassResponses[responseAdmissionClass] ?? 0) + 1;
        touch("response");
        const { admissionReasonHeader, localAdmissionResponse, borrowedDeadlineResponse } =
          classifyAdmission(response);

        if (borrowedDeadlineResponse) {
          await recordBorrowedDeadlineResponse(run, entry, attempt, response, responseAdmissionClass);
          await retryAfter(response);
          continue;
        }

        if (localAdmissionResponse) {
          await recordLocalReject(run, entry, attempt, response, target, admissionReasonHeader, responseAdmissionClass);
          await retryAfter(response);
          continue;
        }
        if (response.status === 429) {
          // A 429 without local-admission markers came from the provider.
          s.upstreamReject += 1;
          await response.arrayBuffer().catch(() => {});
          await retryAfter(response);
          continue;
        }
        if (response.status >= 500) {
          await recordServerError(run, entry, attempt, response, target, attemptStartedAtMs);
          await retryAfter(response);
          continue;
        }
        if (!response.ok) {
          const raw = await response.text().catch(() => "");
          recordRequestError(run, s, {
            entry,
            requestClass: cls,
            attempt,
            status: response.status,
            reason: `http_${response.status}`,
            body: raw,
          });
          await retryAfter(response);
          continue;
        }

        // 2xx response headers are client-visible only after the upstream has
        // produced its own headers. Do not call this admission latency: for
        // streaming LLM traffic it includes provider prefill / TTFT.
        markResponseHeaders(run, cls);

        borrowedSlotDeadlineMs = borrowedSlotDeadline(response);
        responseHeadersAtMs = performance.now();

        // Drain the stream, capture TTFT and output tokens. A replica may
        // disappear after the headers have arrived; in that case Undici throws
        // while iterating response.body rather than from fetch() itself. Treat
        // that as a retryable transport failure, not an unhandled rejection.
        let ttftMs: number | null = null;
        touch("streaming");
        const { outputTokens, outputTokensReported, inputTokens, streamError, sawDone, trailingStreamText } =
          await readCompletionStream(response.body, {
            onFirstContent: () => {
              ttftMs = performance.now() - logicalStart;
              if (attemptSample) {
                attemptSample.firstTokenAtMs = offsetMs(run);
                attemptSample.firstTokenAtEpochMs = Date.now();
              }
            },
            onFrame: (tokens) => {
              progress.outputTokens = tokens;
              progress.updatedAt = Date.now();
            },
          });
        if (streamError) {
          recordRequestError(run, s, {
            entry,
            requestClass: cls,
            attempt,
            status: response.status,
            reason: "stream_error",
            body: streamError,
          });
          await retryAfter(response);
          continue;
        }
        if (config.providerApi === "openai" && !sawDone) {
          recordRequestError(run, s, {
            entry,
            requestClass: cls,
            attempt,
            status: response.status,
            reason: "stream_missing_done",
            body: trailingStreamText || "OpenAI stream closed without data: [DONE]",
          });
          await retryAfter(response);
          continue;
        }
        if (config.forceOutputLength && !((outputTokens ?? 0) > 0)) {
          recordRequestError(run, s, {
            entry,
            requestClass: cls,
            attempt,
            status: response.status,
            reason: "fixed_output_empty",
            body: "fixed-output request completed without observable output tokens",
          });
          await retryAfter(response);
          continue;
        }
        if (attemptSample) {
          attemptSample.outcome = "completed";
          attemptSample.outputTokens = outputTokens;
          attemptSample.outputTokensReported = outputTokensReported;
          attemptSample.inputTokens = inputTokens;
        }
        s.success += 1;
        markSuccess(run, cls);
        s.outputTokens += outputTokens ?? 0;
        if (inputTokens !== null) {
          s.inputTokens += inputTokens;
          s.inputTokensReported += 1;
        }
        record(run, cls, entry.arrivalMs, performance.now() - logicalStart, ttftMs ?? performance.now() - logicalStart,
          responseHeadersAtMs);
        return;
      } catch {
        if (run.runAbort.signal.aborted) return;
        recordTornAttempt(run, entry, attempt, response,
          { attemptStartedAtMs, responseHeadersAtMs, borrowedSlotDeadlineMs });
        await response?.body?.cancel().catch(() => {});
        // A stream that died mid-flight carries no capacity hint.
        await retryAfter(undefined);
      } finally {
        if (attemptSample) {
          attemptSample.endedAtMs = offsetMs(run);
          attemptSample.endedAtEpochMs = Date.now();
          if (run.runAbort.signal.aborted && attemptSample.outcome !== "completed") attemptSample.outcome = "censored";
        }
      }
    }
    s.exhausted += 1;
  } finally {
    run.inFlight -= 1;
    run.liveRequests.delete(entry.id);
  }
}
