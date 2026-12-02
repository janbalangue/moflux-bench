import assert from "node:assert/strict";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import { capturedHeaders, overloadProvider, parseStream } from "../demo/openai-overload-provider-lib.ts";
import type { ProviderCall } from "../demo/openai-overload-provider-lib.ts";
import type { RequestRecord } from "../types/openai.ts";
import { HEALTHY, KEY, PRICING, STREAM, closedPort, frame, listening, rateLimitHeaders, standInProvider, textFrame, usageFrame } from "./openai-overload-support.ts";

// Every expected record, header and message here was recorded from the code as it stood in the JavaScript openai-overload script at v0.54.0.
// The requests go to a stand-in on a loopback port of its own.

const streamOf = (pieces: readonly (string | Uint8Array)[]) => new Response(new ReadableStream<Uint8Array>({
  start(controller) {
    for (const piece of pieces) controller.enqueue(typeof piece === "string" ? Buffer.from(piece, "utf8") : piece);
    controller.close();
  },
}));
const REQUEST = { requestId: "s1-i-0001", workloadClass: "interactive", prompt: "Reply with exactly: s1-i-0001-ok. ", maxOutputTokens: 8 };
const callTo = (url: string, change: Partial<ProviderCall> = {}): ProviderCall =>
  ({ arm: "direct", request: REQUEST, url, identityToken: null, run: 2, scheduledOffsetMs: 12.5, dispatchDelayMs: 0.126, ...change });
const sender = (change: { requestTimeoutMs?: number; project?: string; organization?: string } = {}) =>
  overloadProvider({ apiKey: KEY, model: "gpt-5.6-luna", pricing: PRICING, requestTimeoutMs: 2000, ...change });
/** A record without its timings, which are checked by themselves. */
function untimed(record: RequestRecord) {
  const { headersMs, ttftMs, latencyMs, ...rest } = record;
  for (const timing of [headersMs, ttftMs, latencyMs]) assert.ok(timing === undefined || (Number.isFinite(timing) && timing >= 0 && +timing.toFixed(2) === timing));
  return rest;
}
const NO_ADMISSION = { admissionReason: null, admissionClass: null, admissionRevision: null };
const ANSWERED = { providerRequestId: null, rateLimit: HEALTHY, retryAfter: null };
const IDENTITY = { run: 2, arm: "direct", requestId: "s1-i-0001", workloadClass: "interactive", scheduledOffsetMs: 12.5, dispatchDelayMs: 0.13 };

describe("capturedHeaders", () => {
  test("reads the provider's id, its rate limits and Tyr's decision", () => {
    const response = new Response("", { headers: {
      "x-request-id": "req_123", "retry-after": "2", ...rateLimitHeaders({ ...HEALTHY, resetTokens: "6m0s" }),
      "x-admission-outcome": "rejected", "x-admission-reason": "concurrency_limit", "x-admission-class": "batch", "x-admission-revision": "9", "x-admission-reserved-tokens": "264",
    } });
    assert.deepEqual(capturedHeaders(response), {
      providerRequestId: "req_123",
      retryAfter: "2",
      rateLimit: { limitRequests: "100", remainingRequests: "99", resetRequests: "1ms", limitTokens: "100000", remainingTokens: "99990", resetTokens: "6m0s" },
      admission: { outcome: "rejected", reason: "concurrency_limit", admissionClass: "batch", revision: "9", reservedTokens: "264" },
    });
  });

  test("a header that was not sent is null", () => {
    assert.deepEqual(capturedHeaders(new Response("")), {
      providerRequestId: null,
      retryAfter: null,
      rateLimit: { limitRequests: null, remainingRequests: null, resetRequests: null, limitTokens: null, remainingTokens: null, resetTokens: null },
      admission: { outcome: null, reason: null, admissionClass: null, revision: null, reservedTokens: null },
    });
  });
});

describe("parseStream", () => {
  test("counts the text and keeps the usage", async () => {
    const reading = await parseStream(streamOf([textFrame("héllo "), textFrame("✓ done"), usageFrame(20, 4), "data: [DONE]\n\n"]), performance.now());
    assert.deepEqual({ ...reading, ttftMs: null }, { ttftMs: null, promptTokens: 20, completionTokens: 4, textChars: 12 });
    assert.ok(reading.ttftMs !== null && reading.ttftMs >= 0);
  });

  test("the time to the first text is counted from the start it is given", async () => {
    const reading = await parseStream(streamOf(STREAM), performance.now() - 5000);
    assert.ok(reading.ttftMs !== null && reading.ttftMs >= 5000 && reading.ttftMs < 6000);
  });

  test("a response with no body carried nothing", async () => {
    assert.deepEqual(await parseStream(new Response(null, { status: 204 }), performance.now()), { ttftMs: null, promptTokens: null, completionTokens: null, textChars: 0 });
  });

  test("a stream that ends at once carried nothing", async () => {
    assert.deepEqual(await parseStream(streamOf([]), performance.now()), { ttftMs: null, promptTokens: null, completionTokens: null, textChars: 0 });
  });

  test("frames may be cut anywhere, even inside a character or between the newlines that end them", async () => {
    const whole = Buffer.from(`event: delta\r\n${textFrame("héllo ✓")}${usageFrame(7, 9)}`, "utf8");
    for (const size of [1, 2, 3, 5, 64]) {
      const pieces = [];
      for (let at = 0; at < whole.length; at += size) pieces.push(whole.subarray(at, at + size));
      const reading = await parseStream(streamOf(pieces), performance.now());
      assert.deepEqual({ ...reading, ttftMs: null }, { ttftMs: null, promptTokens: 7, completionTokens: 9, textChars: 7 }, `cut every ${size} bytes`);
    }
  });

  test("the last frame needs no blank line after it", async () => {
    const reading = await parseStream(streamOf([textFrame("ab"), usageFrame(3, 1).trimEnd()]), performance.now());
    assert.deepEqual({ ...reading, ttftMs: null }, { ttftMs: null, promptTokens: 3, completionTokens: 1, textChars: 2 });
  });

  test("what is not an event, not JSON or not shaped as expected is passed over", async () => {
    const reading = await parseStream(streamOf([
      ": a comment\n\n", "data: not json\n\n", "data:\n\n", "data: null\n\n", "data: 5\n\n", "data: [1,2]\n\n", "data: \"text\"\n\n", "event: note\nid: 3\n\n",
      frame({ choices: "text" }), frame({ choices: [] }), frame({ choices: [null] }), frame({ choices: [{ delta: null }] }), frame({ choices: [{ delta: { content: 5 } }] }),
      frame({ choices: [{ delta: { content: "" } }] }), frame({ choices: [{ delta: {} }, { delta: { content: "the second choice is not read" } }] }), frame({ usage: null }), "data: [DONE]\n\n",
    ]), performance.now());
    assert.deepEqual(reading, { ttftMs: null, promptTokens: null, completionTokens: null, textChars: 0 });
  });

  test("a data line needs no space after its colon, and a frame may hold two", async () => {
    const reading = await parseStream(streamOf([`data:${JSON.stringify({ choices: [{ delta: { content: "tight" } }] })}\n${usageFrame(2, 1)}`]), performance.now());
    assert.deepEqual({ ...reading, ttftMs: null }, { ttftMs: null, promptTokens: 2, completionTokens: 1, textChars: 5 });
  });

  test("usage counts only as numbers, each count by itself, and the latest wins", async () => {
    const words = await parseStream(streamOf([textFrame("ok"), frame({ usage: { prompt_tokens: "20", completion_tokens: "4" } })]), performance.now());
    assert.deepEqual([words.promptTokens, words.completionTokens], [null, null]);
    const half = await parseStream(streamOf([frame({ usage: { prompt_tokens: 5 } })]), performance.now());
    assert.deepEqual([half.promptTokens, half.completionTokens], [5, null]);
    const twice = await parseStream(streamOf([usageFrame(20, 4), frame({ usage: { prompt_tokens: 0, completion_tokens: 2.5 } }), frame({ usage: { prompt_tokens: null } })]), performance.now());
    assert.deepEqual([twice.promptTokens, twice.completionTokens], [0, 2.5]);
  });
});

describe("overloadProvider: the headers of a request", () => {
  test("carry the key, and nothing optional that was not given", () => {
    assert.deepEqual(sender().authHeaders({ identityToken: null }), { "content-type": "application/json", authorization: `Bearer ${KEY}` });
  });

  test("carry the project, the organization and the caller's identity when given, in that order", () => {
    const headers = sender({ project: "proj_1", organization: "org-1" }).authHeaders({ identityToken: "aaa.bbb.ccc" });
    assert.deepEqual(Object.entries(headers), [
      ["content-type", "application/json"], ["authorization", `Bearer ${KEY}`], ["openai-project", "proj_1"], ["openai-organization", "org-1"],
      ["x-tyr-identity-token", "Bearer aaa.bbb.ccc"],
    ]);
  });

  test("leave out an empty project, organization or identity", () => {
    assert.deepEqual(sender({ project: "", organization: "" }).authHeaders({ identityToken: "" }), { "content-type": "application/json", authorization: `Bearer ${KEY}` });
  });
});

describe("overloadProvider: a request that is answered", () => {
  test("is sent as one streamed chat completion that asks for its usage", async (t) => {
    const provider = await standInProvider(t);
    await sender({ project: "proj_1" }).providerRequest(callTo(provider.url, { identityToken: "aaa.bbb.ccc" }));
    assert.equal(provider.sent.length, 1);
    const [sent] = provider.sent;
    assert.deepEqual([sent.method, sent.path], ["POST", "/v1/chat/completions"]);
    assert.deepEqual(
      [sent.headers["content-type"], sent.headers.authorization, sent.headers["openai-project"], sent.headers["openai-organization"], sent.headers["x-tyr-identity-token"]],
      ["application/json", `Bearer ${KEY}`, "proj_1", undefined, "Bearer aaa.bbb.ccc"],
    );
    assert.deepEqual(sent.body, {
      model: "gpt-5.6-luna",
      messages: [{ role: "user", content: REQUEST.prompt }],
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 8,
      reasoning_effort: "none",
    });
  });

  test("a success keeps its timings, its usage and what the usage cost", async (t) => {
    const provider = await standInProvider(t, () => ({ headers: { ...rateLimitHeaders(), "x-request-id": "req_9" }, pieces: [textFrame("héllo "), textFrame("✓"), usageFrame(1234, 56), "data: [DONE]\n\n"] }));
    const record = await sender().providerRequest(callTo(provider.url));
    assert.deepEqual(Object.keys(record), [
      "run", "arm", "requestId", "workloadClass", "scheduledOffsetMs", "dispatchDelayMs", "ok", "status", "headersMs", "ttftMs", "latencyMs", "promptTokens", "completionTokens",
      "outputChars", "actualCostUsd", "providerAttempted", "rejectionOrigin", "failureOrigin", "admissionReason", "admissionClass", "admissionRevision", "providerRequestId",
      "rateLimit", "retryAfter",
    ]);
    assert.deepEqual(untimed(record), {
      ...IDENTITY, ok: true, status: 200, promptTokens: 1234, completionTokens: 56, outputChars: 7, actualCostUsd: 0.000314, providerAttempted: true, rejectionOrigin: null,
      failureOrigin: null, ...NO_ADMISSION, ...ANSWERED, providerRequestId: "req_9",
    });
    assert.ok(Number(record.headersMs) <= Number(record.ttftMs) && Number(record.ttftMs) <= Number(record.latencyMs));
  });

  test("a success with no usable usage is a provider failure, which still has its latency", async (t) => {
    for (const [name, pieces] of Object.entries({
      "no usage": [textFrame("ok"), "data: [DONE]\n\n"], "no text": [usageFrame(20, 4)], "usage in words": [textFrame("ok"), frame({ usage: { prompt_tokens: "20", completion_tokens: "4" } })], "nothing": [],
    })) {
      const provider = await standInProvider(t, () => ({ pieces }));
      const record = await sender().providerRequest(callTo(provider.url));
      assert.deepEqual(Object.keys(record), [
        "run", "arm", "requestId", "workloadClass", "scheduledOffsetMs", "dispatchDelayMs", "ok", "status", "headersMs", "latencyMs", "providerAttempted", "rejectionOrigin",
        "failureOrigin", "admissionReason", "admissionClass", "admissionRevision", "providerRequestId", "rateLimit", "retryAfter", "error",
      ], name);
      assert.deepEqual(untimed(record), {
        ...IDENTITY, ok: false, status: 200, providerAttempted: true, rejectionOrigin: null, failureOrigin: "provider", ...NO_ADMISSION, ...ANSWERED,
        error: "OpenAI stream omitted response text or final usage accounting",
      }, name);
    }
  });

  test("a 429 from the provider is a rejection, and any other refusal a provider failure", async (t) => {
    const provider = await standInProvider(t, (sent) => ({ status: Number(sent.id), headers: { ...rateLimitHeaders(), "retry-after": "3" } }));
    const outcome = async (status: number) => {
      const record = await sender().providerRequest(callTo(provider.url, { request: { ...REQUEST, requestId: String(status), prompt: `Reply with exactly: ${status}-ok. ` } }));
      assert.deepEqual(Object.keys(record), [
        "run", "arm", "requestId", "workloadClass", "scheduledOffsetMs", "dispatchDelayMs", "ok", "status", "headersMs", "providerAttempted", "rejectionOrigin", "failureOrigin",
        "admissionReason", "admissionClass", "admissionRevision", "providerRequestId", "rateLimit", "retryAfter", "error",
      ]);
      return untimed(record);
    };
    assert.deepEqual(await outcome(429), {
      ...IDENTITY, requestId: "429", ok: false, status: 429, providerAttempted: true, rejectionOrigin: "provider_429", failureOrigin: null, ...NO_ADMISSION, ...ANSWERED, retryAfter: "3",
      error: '{"error":{"message":"stand-in 429"}}',
    });
    for (const status of [400, 401, 404, 500, 503]) {
      assert.deepEqual(await outcome(status), {
        ...IDENTITY, requestId: String(status), ok: false, status, providerAttempted: true, rejectionOrigin: null, failureOrigin: "provider", ...NO_ADMISSION, ...ANSWERED, retryAfter: "3",
        error: `{"error":{"message":"stand-in ${status}"}}`,
      });
    }
  });

  test("a refusal's body is kept up to 300 characters, and an unreadable one is left empty", async (t) => {
    const long = await standInProvider(t, () => ({ status: 400, body: "x".repeat(500) }));
    assert.equal((await sender().providerRequest(callTo(long.url))).error, "x".repeat(300));
    const empty = await standInProvider(t, () => ({ status: 404, body: "" }));
    assert.equal((await sender().providerRequest(callTo(empty.url))).error, "");
    // The body is promised longer than what arrives before the connection closes.
    const cut = createServer((request, response) => {
      request.resume();
      response.writeHead(500, { "content-length": "100", "content-type": "text/plain" });
      response.write("only the start", () => request.socket.destroy());
    });
    const record = await sender().providerRequest(callTo(`http://127.0.0.1:${await listening(t, cut)}/v1/chat/completions`));
    assert.deepEqual([record.status, record.failureOrigin, record.error], [500, "provider", ""]);
  });
});

describe("overloadProvider: the MoFlux arm", () => {
  const admission = (reason: string | null, admissionClass: string | null = "batch") => ({
    ...(reason === null ? {} : { "x-admission-reason": reason }), ...(admissionClass === null ? {} : { "x-admission-class": admissionClass }), "x-admission-revision": "7",
  });
  const through = async (t: Parameters<typeof standInProvider>[0], arm: string, status: number, headers: Record<string, string>) => {
    const tyr = await standInProvider(t, () => ({ status, headers }));
    const { ok, providerAttempted, rejectionOrigin, failureOrigin, admissionReason, admissionClass, admissionRevision } = await sender().providerRequest(callTo(tyr.url, { arm }));
    return { ok, providerAttempted, rejectionOrigin, failureOrigin, admissionReason, admissionClass, admissionRevision };
  };

  test("a 429 with Tyr's reason is Tyr's own rejection, and the provider was not asked", async (t) => {
    assert.deepEqual(await through(t, "moflux", 429, admission("concurrency_limit")), {
      ok: false, providerAttempted: false, rejectionOrigin: "moflux_local", failureOrigin: null, admissionReason: "concurrency_limit", admissionClass: "batch", admissionRevision: "7",
    });
  });

  test("a 429 without a reason came from the provider behind Tyr", async (t) => {
    assert.deepEqual(await through(t, "moflux", 429, admission(null)), {
      ok: false, providerAttempted: true, rejectionOrigin: "provider_429", failureOrigin: null, admissionReason: null, admissionClass: "batch", admissionRevision: "7",
    });
  });

  test("a 401, 403 or 503 without a reason is the gateway's failure", async (t) => {
    for (const status of [401, 403, 503]) {
      assert.deepEqual(await through(t, "moflux", status, {}), {
        ok: false, providerAttempted: false, rejectionOrigin: null, failureOrigin: "moflux_gateway", admissionReason: null, admissionClass: null, admissionRevision: null,
      }, String(status));
    }
  });

  test("any other failure without a reason is the provider's", async (t) => {
    for (const status of [400, 500, 502]) {
      assert.deepEqual(await through(t, "moflux", status, admission(null, "interactive")), {
        ok: false, providerAttempted: true, rejectionOrigin: null, failureOrigin: "provider", admissionReason: null, admissionClass: "interactive", admissionRevision: "7",
      }, String(status));
    }
  });

  test("a failure with a reason that is not a 429 is the gateway's", async (t) => {
    assert.deepEqual(await through(t, "moflux", 500, admission("upstream_unavailable")), {
      ok: false, providerAttempted: false, rejectionOrigin: null, failureOrigin: "moflux_gateway", admissionReason: "upstream_unavailable", admissionClass: "batch", admissionRevision: "7",
    });
  });

  test("the same answers to another arm are never the gateway's", async (t) => {
    assert.deepEqual(await through(t, "direct", 503, {}), {
      ok: false, providerAttempted: true, rejectionOrigin: null, failureOrigin: "provider", admissionReason: null, admissionClass: null, admissionRevision: null,
    });
    assert.deepEqual(await through(t, "static", 429, admission("concurrency_limit")), {
      ok: false, providerAttempted: true, rejectionOrigin: "moflux_local", failureOrigin: null, admissionReason: "concurrency_limit", admissionClass: "batch", admissionRevision: "7",
    });
  });

  test("a success keeps the class Tyr gave it", async (t) => {
    assert.deepEqual(await through(t, "moflux", 200, admission(null, "interactive")), {
      ok: true, providerAttempted: true, rejectionOrigin: null, failureOrigin: null, admissionReason: null, admissionClass: "interactive", admissionRevision: "7",
    });
  });
});

describe("overloadProvider: a request that gets no answer", () => {
  const TRANSPORT_KEYS = ["run", "arm", "requestId", "workloadClass", "scheduledOffsetMs", "dispatchDelayMs", "ok", "status", "providerAttempted", "rejectionOrigin", "failureOrigin", "error"];

  test("is a transport failure, which counts as an attempt on the provider unless it was sent to Tyr", async () => {
    const url = `http://127.0.0.1:${await closedPort()}/v1/chat/completions`;
    for (const [arm, providerAttempted] of [["direct", true], ["static", true], ["moflux", false]] as const) {
      const record = await sender().providerRequest(callTo(url, { arm }));
      assert.deepEqual(Object.keys(record), TRANSPORT_KEYS);
      assert.deepEqual(record, { ...IDENTITY, arm, ok: false, status: null, providerAttempted, rejectionOrigin: null, failureOrigin: "transport", error: "fetch failed" });
    }
  });

  test("so is a connection that closes without a word", async (t) => {
    const provider = await standInProvider(t, () => ({ drop: true }));
    const record = await sender().providerRequest(callTo(provider.url));
    assert.deepEqual([record.status, record.failureOrigin, record.error], [null, "transport", "fetch failed"]);
  });

  test("so is an address that is not one", async () => {
    const record = await sender().providerRequest(callTo("not an address"));
    assert.deepEqual([record.status, record.failureOrigin, record.error], [null, "transport", "Failed to parse URL from not an address"]);
  });

  test("a request is given up after the timeout, whether the status or the stream is what never comes", async (t) => {
    for (const hang of ["headers", "body"] as const) {
      const provider = await standInProvider(t, () => ({ hang }));
      const started = performance.now();
      const record = await sender({ requestTimeoutMs: 80 }).providerRequest(callTo(provider.url));
      assert.deepEqual(Object.keys(record), TRANSPORT_KEYS, hang);
      assert.deepEqual(record, { ...IDENTITY, ok: false, status: null, providerAttempted: true, rejectionOrigin: null, failureOrigin: "transport", error: "This operation was aborted" }, hang);
      assert.ok(performance.now() - started >= 70, hang);
    }
  });

  test("an answer inside the timeout is not cut short by it", async (t) => {
    const provider = await standInProvider(t, () => ({ delayMs: 60 }));
    const record = await sender({ requestTimeoutMs: 1000 }).providerRequest(callTo(provider.url));
    assert.equal(record.ok, true);
    assert.ok(Number(record.headersMs) >= 50);
  });
});

test("the delay a request left with is kept to two decimals", async (t) => {
  const provider = await standInProvider(t);
  const record = await sender().providerRequest(callTo(provider.url, { dispatchDelayMs: 3.14159, scheduledOffsetMs: 250.125 }));
  assert.deepEqual([record.dispatchDelayMs, record.scheduledOffsetMs], [3.14, 250.125]);
});
