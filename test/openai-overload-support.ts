import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { Socket } from "node:net";
import type { TestContext } from "node:test";
import type { ProviderCall } from "../demo/openai-overload-provider-lib.ts";
import { dig } from "../load/json-lib.ts";
import type { OverloadRecordsSummary, RateLimitHeaders, RecoveryGate, RequestRecord } from "../types/openai.ts";

// For the tests of the OpenAI overload libraries: a stand-in for the provider (and for Tyr in front of it) on a
// loopback port of its own, which answers each request as the test says; a sender that answers from a script
// with no network at all; and builders for the records, summaries and gates the libraries read.
//
// Nothing here knows the provider's real address, and no test names it: every request goes to a stand-in.

export const KEY = "sk-test-not-a-key";
export const PRICING = { input: 0.2, output: 1.2 };

/** Rate-limit headers with nearly everything left. */
export const HEALTHY: RateLimitHeaders = {
  limitRequests: "100", remainingRequests: "99", resetRequests: "1ms", limitTokens: "100000", remainingTokens: "99990", resetTokens: "1ms",
};
const HEADER_NAMES: Record<keyof RateLimitHeaders, string> = {
  limitRequests: "x-ratelimit-limit-requests", remainingRequests: "x-ratelimit-remaining-requests", resetRequests: "x-ratelimit-reset-requests",
  limitTokens: "x-ratelimit-limit-tokens", remainingTokens: "x-ratelimit-remaining-tokens", resetTokens: "x-ratelimit-reset-tokens",
};
/** The same six values as response headers. One that is null is not sent. */
export function rateLimitHeaders(values: Partial<RateLimitHeaders> = HEALTHY): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, name] of Object.entries(HEADER_NAMES)) {
    const value = dig(values, key);
    if (typeof value === "string") headers[name] = value;
  }
  return headers;
}

/** One server-sent event. */
export const frame = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
export const textFrame = (content: string): string => frame({ choices: [{ delta: { content } }] });
export const usageFrame = (promptTokens: number, completionTokens: number): string =>
  frame({ choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens } });
/** A complete stream: one piece of text, the usage, and the end marker. */
export const STREAM = [textFrame("ok"), usageFrame(20, 4), "data: [DONE]\n\n"];

/** Listens on a loopback port of its own and returns it. The server is closed, with whatever is still connected to it, when the test ends. */
export async function listening(t: TestContext, server: Server): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  }));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return address.port;
}
/** A loopback port nothing listens on: one a server had, once it has closed. */
export async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  return address.port;
}

/** What the stand-in was sent. */
export interface Sent {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  /** The request's body, parsed. Null when there was none. */
  body: unknown;
  /** The id the request's prompt asks to be echoed, which is how the runner's requests are told apart. */
  id: string;
}
/** How the stand-in answers one request. With nothing set it is a complete stream with healthy rate-limit headers. */
export interface Answer {
  status?: number;
  /** Sent in place of the healthy rate-limit headers. */
  headers?: Record<string, string>;
  /** The body of an answer that is not the default. */
  body?: string;
  /** A streamed body, written piece by piece. */
  pieces?: readonly (string | Uint8Array)[];
  /** Wait this long before answering. */
  delayMs?: number;
  /** Never answer ("headers"), or send the status and headers and then nothing ("body"). */
  hang?: "headers" | "body";
  /** Close the connection without a word. */
  drop?: boolean;
}

/** Starts a stand-in for the chat completions endpoint. `answer` decides each response. */
export async function standInProvider(t: TestContext, answer: (sent: Sent) => Answer = () => ({})) {
  const sent: Sent[] = [];
  const server = createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { text += chunk; });
    request.on("end", () => {
      const body: unknown = text === "" ? null : JSON.parse(text);
      const named = /exactly: (.+?)-ok\./.exec(String(dig(body, "messages", "0", "content") ?? ""));
      const entry: Sent = { method: request.method ?? "", path: request.url ?? "", headers: request.headers, body, id: named ? named[1] : "" };
      sent.push(entry);
      const reply = answer(entry);
      if (reply.drop) { request.socket.destroy(); return; }
      if (reply.hang === "headers") return;
      const send = () => {
        const status = reply.status ?? 200;
        response.writeHead(status, { connection: "close", "content-type": status === 200 ? "text/event-stream" : "application/json", ...(reply.headers ?? rateLimitHeaders()) });
        if (reply.hang === "body") { response.flushHeaders(); return; }
        if (reply.pieces) {
          for (const piece of reply.pieces) response.write(piece);
          response.end();
          return;
        }
        response.end(reply.body ?? (status === 200 ? STREAM.join("") : JSON.stringify({ error: { message: `stand-in ${status}` } })));
      };
      if (reply.delayMs) setTimeout(send, reply.delayMs);
      else send();
    });
  });
  const port = await listening(t, server);
  return { port, url: `http://127.0.0.1:${port}/v1/chat/completions`, sent };
}

/** The record of a request that succeeded with the default stream, for `call`. */
export function okRecord(call: ProviderCall): RequestRecord {
  return {
    run: call.run, arm: call.arm, requestId: call.request.requestId, workloadClass: call.request.workloadClass, scheduledOffsetMs: call.scheduledOffsetMs,
    dispatchDelayMs: +call.dispatchDelayMs.toFixed(2), ok: true, status: 200, headersMs: 5, ttftMs: 20, latencyMs: 30, promptTokens: 20, completionTokens: 4, outputChars: 2,
    actualCostUsd: 0.0000088, providerAttempted: true, rejectionOrigin: null, failureOrigin: null, admissionReason: null, admissionClass: null, admissionRevision: null,
    providerRequestId: "req", rateLimit: HEALTHY, retryAfter: null,
  };
}
/** The record of a request the provider turned away with 429. */
export const rejected429 = (call: ProviderCall): RequestRecord => ({
  ...failedRecord(call, 429), rejectionOrigin: "provider_429", failureOrigin: null,
});
/** The record of a request that got an answer other than success. */
export function failedRecord(call: ProviderCall, status: number): RequestRecord {
  return {
    run: call.run, arm: call.arm, requestId: call.request.requestId, workloadClass: call.request.workloadClass, scheduledOffsetMs: call.scheduledOffsetMs,
    dispatchDelayMs: +call.dispatchDelayMs.toFixed(2), ok: false, status, headersMs: 5, providerAttempted: true, rejectionOrigin: null, failureOrigin: "provider",
    admissionReason: null, admissionClass: null, admissionRevision: null, providerRequestId: "req", rateLimit: HEALTHY, retryAfter: null, error: `stand-in ${status}`,
  };
}
/** The record of a request no answer came back for. */
export function transportRecord(call: ProviderCall): RequestRecord {
  return {
    run: call.run, arm: call.arm, requestId: call.request.requestId, workloadClass: call.request.workloadClass, scheduledOffsetMs: call.scheduledOffsetMs,
    dispatchDelayMs: +call.dispatchDelayMs.toFixed(2), ok: false, status: null, providerAttempted: call.arm !== "moflux", rejectionOrigin: null, failureOrigin: "transport",
    error: "fetch failed",
  };
}

/** A sender that answers from `answer` with no network, and notes every call it was given. */
export function scriptedSender(answer: (call: ProviderCall, index: number) => RequestRecord | Promise<RequestRecord> = okRecord) {
  const calls: ProviderCall[] = [];
  const providerRequest = async (call: ProviderCall): Promise<RequestRecord> => {
    calls.push(call);
    return answer(call, calls.length);
  };
  return { calls, providerRequest };
}

/** A summary of records with nothing in it but what `change` says. */
export function summaryOf(change: Partial<OverloadRecordsSummary> = {}): OverloadRecordsSummary {
  return {
    offered: 10, providerAttempts: 10, success: 10, failures: 0, successRate: 1, localRejects: 0, provider429s: 0, provider5xx: 0, providerOtherFailures: 0, gatewayFailures: 0,
    transportFailures: 0, ttftMs: { p50: 20, p95: 25 }, latencyMs: { p50: 30, p95: 40 }, goodputRps: 10, promptTokens: 200, completionTokens: 40,
    measuredSuccessfulUsageCostUsd: 0.000088, ...change,
  };
}

/** A recovery gate that passed at its first probe, or one that failed for `failureReason`. */
export function gateOf(change: Partial<RecoveryGate> = {}): RecoveryGate {
  const limit = (limitValue: number, remaining: number) => ({ limit: limitValue, remaining, ratio: +(remaining / limitValue).toFixed(4), reset: "1ms", resetMs: 1 });
  return {
    label: "gate", passed: true, targetRatio: 0.99, probes: 1, waitedMs: 12.5, startHeadroom: { requests: limit(100, 99), tokens: limit(100_000, 99_990) },
    measuredSuccessfulUsageCostUsd: 0.0000088, observations: [], ...change,
  };
}
