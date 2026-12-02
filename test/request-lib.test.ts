import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { backoff, issue } from "../load/request-lib.ts";
import type { LoadRun } from "../types/loadgen-run.ts";
import { entry, jsonResponse, runFrom, sse, streamResponse } from "./support.ts";

/** One call the load generator made to the provider. */
interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  signal: AbortSignal | null;
}

/**
 * Replaces fetch for one test. `respond` gets each call and its number, from
 * one, and returns the response or throws like a failed connection.
 */
function stubFetch(t: TestContext, respond: (call: Call, number: number) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(String(init?.body)),
      signal: init?.signal ?? null,
    };
    calls.push(call);
    return respond(call, calls.length);
  });
  return calls;
}

const completed = (headers: Record<string, string> = {}) => streamResponse(
  sse({ choices: [{ delta: { content: "hello world!" } }] }, { choices: [], usage: { completion_tokens: 7, prompt_tokens: 123 } }, "[DONE]"),
  headers,
);
const localReject = (headers: Record<string, string> = {}) => jsonResponse(429,
  { error: { type: "admission_rejected", reason: "queue_limit", pool: "sim" } }, { "x-admission-reason": "queue_limit", ...headers });

/** The counters a test most often asserts on. */
function counts(run: LoadRun, cls: "interactive" | "batch" = "interactive") {
  const { logical, attempts, success, localReject: rejected, upstreamReject, borrowedDeadlineAbandoned, serverError,
    requestError, transportError, exhausted } = run.stats[cls];
  return { logical, attempts, success, localReject: rejected, upstreamReject, borrowedDeadlineAbandoned, serverError,
    requestError, transportError, exhausted };
}
const NONE = { logical: 1, attempts: 1, success: 0, localReject: 0, upstreamReject: 0, borrowedDeadlineAbandoned: 0,
  serverError: 0, requestError: 0, transportError: 0, exhausted: 0 };

describe("issue", () => {
  test("a request that completes is recorded once, with its tokens and timings", async (t) => {
    const run = runFrom("--targets=http://replica-a:1,http://replica-b:2");
    const calls = stubFetch(t, () => completed({ "x-admission-class": "interactive" }));
    await issue(run, entry("interactive-1", "interactive", { arrivalMs: 12.34 }));
    assert.deepEqual(counts(run), { ...NONE, success: 1 });
    const s = run.stats.interactive;
    assert.equal(s.outputTokens, 7);
    assert.equal(s.inputTokens, 123);
    assert.equal(s.inputTokensReported, 1);
    assert.deepEqual(s.admissionClassResponses, { interactive: 1 });
    assert.equal(s.phaseSamples.length, 1);
    assert.equal(s.phaseSamples[0].arrivalMs, 12.3);
    assert.ok(s.phaseSamples[0].ttftMs <= s.phaseSamples[0].latencyMs);
    assert.ok(s.phaseSamples[0].responseHeadersAtMs !== null);
    assert.ok(s.firstAttemptAtMs !== null && s.firstResponseHeadersAtMs !== null && s.firstSuccessAtMs !== null);
    assert.deepEqual(s.attemptSamples, [], "attempt samples need --backend-availability");
    assert.equal(run.inFlight, 0);
    assert.equal(run.liveRequests.size, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://replica-a:1/v1/chat/completions");
    assert.equal(calls[0].headers["x-bench-request-id"], "interactive-1");
    assert.equal(calls[0].headers["x-bench-attempt"], "1");
    assert.equal(calls[0].body.seed, 11);
    assert.equal(calls[0].signal, run.runAbort.signal);
  });

  test("while in flight a request is counted and its progress is visible", async (t) => {
    const run = runFrom();
    stubFetch(t, () => {
      const progress = run.liveRequests.get("batch-3");
      assert.ok(progress);
      assert.equal(run.inFlight, 1);
      assert.deepEqual({ ...progress, startedAt: 0, updatedAt: 0 }, {
        id: "batch-3", class: "batch", arrivalMs: 10, maxTokens: 4000, inputChars: 40000, startedAt: 0, updatedAt: 0,
        attempt: 0, phase: "request", lastStatus: null, outputTokens: 0,
      });
      return completed();
    });
    await issue(run, entry("batch-3", "batch"));
    assert.deepEqual(counts(run, "batch"), { ...NONE, success: 1 });
    assert.deepEqual(run.stats.batch.admissionClassResponses, { unclassified: 1 });
  });

  test("a local rejection is retried on the next target, honoring the hint", async (t) => {
    const run = runFrom("--targets=http://replica-a:1,http://replica-b:2");
    const calls = stubFetch(t, (_call, number) => (number === 1 ? localReject({ "x-admission-retry-after-ms": "1" }) : completed()));
    await issue(run, entry("interactive-1"));
    assert.deepEqual(counts(run), { ...NONE, attempts: 2, success: 1, localReject: 1 });
    assert.deepEqual(calls.map((call) => call.url), ["http://replica-a:1/v1/chat/completions", "http://replica-b:2/v1/chat/completions"]);
    assert.deepEqual(calls.map((call) => call.headers["x-bench-attempt"]), ["1", "2"]);
    assert.deepEqual(calls.map((call) => call.body.seed), [11, 12]);
    assert.deepEqual(run.stats.interactive.retryHints, { received: 1, applied: 1, blindSleepMs: 0, hintedSleepMs: 1.05 });
    assert.equal(run.stats.interactive.localRejectSnapshots.length, 1);
  });

  test("a request that is refused on every attempt is exhausted", async (t) => {
    const run = runFrom("--max-attempts=3");
    const calls = stubFetch(t, () => localReject());
    await issue(run, entry("interactive-8"));
    assert.deepEqual(counts(run), { ...NONE, attempts: 3, localReject: 3, exhausted: 1 });
    assert.equal(calls.length, 3);
    assert.deepEqual(run.stats.interactive.retryHints, { received: 0, applied: 0, blindSleepMs: 3, hintedSleepMs: 0 },
      "it waits after the first two attempts and not after the last");
    assert.equal(run.stats.interactive.phaseSamples.length, 0);
    assert.equal(run.inFlight, 0);
  });

  test("each kind of refusal is counted under its own name", async (t) => {
    const refusals: [string, () => Response, Partial<typeof NONE>][] = [
      ["an unmarked 429 came from the provider", () => jsonResponse(429, { error: { type: "rate_limit" } }), { upstreamReject: 1 }],
      ["an unmarked 5xx is a server error", () => jsonResponse(500, { error: { type: "upstream_error" } }), { serverError: 1 }],
      ["a 504 marked as a queue timeout is a local rejection",
        () => jsonResponse(504, { error: { reason: "timeout" } }, { "x-admission-reason": "timeout" }), { localReject: 1 }],
      ["a 504 marked as a borrowed deadline is an abandonment",
        () => jsonResponse(504, { error: {} }, { "x-admission-reason": "borrowed_admission_deadline" }), { borrowedDeadlineAbandoned: 1 }],
      ["any other 4xx is a request error", () => jsonResponse(400, "bad request"), { requestError: 1 }],
      ["an error frame inside a 200 stream is a request error",
        () => streamResponse(sse({ error: { type: "overloaded" } }, "[DONE]")), { requestError: 1 }],
      ["an OpenAI stream without [DONE] is a request error",
        () => streamResponse(sse({ choices: [{ delta: { content: "cut short" } }] })), { requestError: 1 }],
    ];
    for (const [name, refuse, expected] of refusals) {
      await t.test(name, async (inner) => {
        const run = runFrom();
        stubFetch(inner, (_call, number) => (number === 1 ? refuse() : completed()));
        await issue(run, entry("interactive-2"));
        assert.deepEqual(counts(run), { ...NONE, attempts: 2, success: 1, ...expected });
      });
    }
  });

  test("request errors name what went wrong and keep the evidence", async (t) => {
    const run = runFrom("--force-output-length");
    const responses = [
      () => jsonResponse(400, "bad request"),
      () => streamResponse(sse({ error: { type: "overloaded", message: "busy" } })),
      () => streamResponse(sse({ choices: [{ delta: { content: "cut short" } }] })),
      () => streamResponse(sse("[DONE]")),
    ];
    stubFetch(t, (_call, number) => responses[number - 1]());
    await issue(run, entry("batch-5", "batch"));
    const s = run.stats.batch;
    assert.deepEqual(counts(run, "batch"), { ...NONE, attempts: 4, requestError: 4, exhausted: 1 });
    assert.deepEqual(s.requestErrorReasons, { http_400: 1, stream_error: 1, stream_missing_done: 1, fixed_output_empty: 1 });
    assert.deepEqual(s.requestErrorSnapshots.map((snapshot) => [snapshot.attempt, snapshot.status, snapshot.reason, snapshot.body]), [
      [1, 400, "http_400", "bad request"],
      [2, 200, "stream_error", '{"type":"overloaded","message":"busy"}'],
      [3, 200, "stream_missing_done", "OpenAI stream closed without data: [DONE]"],
      [4, 200, "fixed_output_empty", "fixed-output request completed without observable output tokens"],
    ]);
  });

  test("an Anthropic stream needs no [DONE]", async (t) => {
    const run = runFrom("--provider-api=anthropic");
    const calls = stubFetch(t, () => streamResponse(sse(
      { type: "content_block_delta", delta: { type: "text_delta", text: "abcdefgh" } },
      { type: "message_delta", usage: { output_tokens: 5 } },
    )));
    await issue(run, entry("interactive-1"));
    assert.deepEqual(counts(run), { ...NONE, success: 1 });
    assert.equal(run.stats.interactive.outputTokens, 5);
    assert.equal(run.stats.interactive.inputTokensReported, 0);
    assert.equal(calls[0].url, "http://127.0.0.1:8100/v1/messages");
    assert.deepEqual(calls[0].body.metadata, { user_id: "moflux-bench:11" });
  });

  test("a failed connection, or a stream that dies after its headers, is a transport error", async (t) => {
    const run = runFrom("--max-attempts=3");
    const torn = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse({ choices: [{ delta: { content: "partial" } }] })));
        controller.error(new Error("socket closed"));
      },
    });
    stubFetch(t, (_call, number) => {
      if (number === 1) throw new TypeError("fetch failed");
      if (number === 2) return new Response(torn, { status: 200 });
      return completed();
    });
    await issue(run, entry("interactive-7"));
    assert.deepEqual(counts(run), { ...NONE, attempts: 3, success: 1, transportError: 2 });
    assert.equal(run.stats.interactive.phaseSamples.length, 1, "partial output is not a completion");
    assert.deepEqual(run.stats.interactive.retryHints, { received: 0, applied: 0, blindSleepMs: 3, hintedSleepMs: 0 });
  });

  test("a stream torn down inside its borrowed-slot deadline bracket is an abandonment", async (t) => {
    const run = runFrom("--max-attempts=1");
    stubFetch(t, async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      const body = new ReadableStream<Uint8Array>({
        start(controller) { setTimeout(() => controller.error(new Error("destroyed")), 15); },
      });
      return new Response(body, { status: 200, headers: { "x-admission-slot-borrowed": "true", "x-admission-slot-deadline-ms": "50" } });
    });
    await issue(run, entry("batch-7", "batch"));
    assert.deepEqual(counts(run, "batch"), { ...NONE, borrowedDeadlineAbandoned: 1, exhausted: 1 });
    assert.equal(run.stats.batch.borrowedDeadlineSnapshots[0].outcome, "stream_destroyed");
    assert.equal(run.stats.batch.borrowedDeadlineSnapshots[0].deadlineMs, 50);
  });

  test("with --backend-availability every attempt leaves a sample", async (t) => {
    const run = runFrom("--backend-availability");
    const calls = stubFetch(t, (_call, number) => (number === 1
      ? localReject()
      : completed({ "x-admission-id": "adm-2" })));
    await issue(run, entry("batch-1", "batch"));
    const [refused, done] = run.stats.batch.attemptSamples;
    assert.equal(run.stats.batch.attemptSamples.length, 2);
    assert.deepEqual(calls.map((call) => call.body.request_id), ["moflux-bench-batch-1-a1", "moflux-bench-batch-1-a2"]);
    assert.deepEqual(Object.keys(refused), ["requestId", "sentAtMs", "sentAtEpochMs", "firstTokenAtMs", "firstTokenAtEpochMs",
      "endedAtMs", "endedAtEpochMs", "httpStatus", "outcome", "admissionId", "admissionReason", "responseHeadersAtMs",
      "responseHeadersAtEpochMs"]);
    assert.equal(refused.requestId, "moflux-bench-batch-1-a1");
    assert.equal(refused.httpStatus, 429);
    assert.equal(refused.outcome, "failed");
    assert.equal(refused.admissionReason, "queue_limit");
    assert.equal(refused.firstTokenAtMs, null);
    assert.ok(refused.endedAtMs !== null && refused.endedAtMs >= refused.sentAtMs);
    assert.deepEqual(Object.keys(done).slice(13), ["outputTokens", "outputTokensReported", "inputTokens"]);
    assert.equal(done.outcome, "completed");
    assert.equal(done.httpStatus, 200);
    assert.equal(done.admissionId, "adm-2");
    assert.equal(done.outputTokens, 7);
    assert.equal(done.outputTokensReported, true);
    assert.equal(done.inputTokens, 123);
    assert.ok(done.firstTokenAtMs !== null && done.firstTokenAtEpochMs !== null && done.endedAtEpochMs !== null);
  });

  test("an aborted run ends the request without blaming the transport", async (t) => {
    const run = runFrom("--backend-availability");
    stubFetch(t, (call) => new Promise<Response>((_resolve, reject) => {
      call.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      setTimeout(() => run.runAbort.abort(new Error("drain gave up")), 10);
    }));
    await issue(run, entry("interactive-10"));
    assert.deepEqual(counts(run), NONE);
    assert.equal(run.stats.interactive.attemptSamples[0].outcome, "censored");
    assert.equal(run.inFlight, 0);
    assert.equal(run.liveRequests.size, 0);
  });
});

describe("backoff", () => {
  test("adds a blind wait to the blind total and a hinted wait to the hinted one", async () => {
    const run = runFrom("--backoff-base-ms=2");
    const s = run.stats.interactive;
    await backoff(run, s, entry("interactive-1", "interactive", { retryJitter: [1.5, 1, 1, 1] }), 0, undefined);
    assert.deepEqual(s.retryHints, { received: 0, applied: 0, blindSleepMs: 3, hintedSleepMs: 0 });
    await backoff(run, s, entry("interactive-1"), 1, jsonResponse(429, {}, { "retry-after": "0" }));
    assert.deepEqual(s.retryHints, { received: 1, applied: 0, blindSleepMs: 3, hintedSleepMs: 4 });
  });

  test("ignores a hint when hints are switched off, and returns at once after an abort", async () => {
    const run = runFrom("--backoff-base-ms=60000", "--honor-retry-hints=false");
    run.runAbort.abort();
    const started = performance.now();
    await backoff(run, run.stats.batch, entry("batch-1", "batch"), 0, jsonResponse(429, {}, { "x-admission-retry-after-ms": "900" }));
    assert.ok(performance.now() - started < 1_000);
    assert.deepEqual(run.stats.batch.retryHints, { received: 0, applied: 0, blindSleepMs: 60000, hintedSleepMs: 0 });
  });
});
