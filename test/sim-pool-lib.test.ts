import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import {
  createSimCounters,
  createSimPool,
  finish,
  recordModelRequest,
  recordOccupancy,
  resetCounters,
  sendJson,
  startStream,
  tick,
  tryStart,
  writeSse,
} from "../sim/pool-lib.ts";
import { parseArgs, simConfig } from "../sim/sim-config-lib.ts";
import type { SimJob, SimPool, SimResponse } from "../types/sim.ts";

const START = 1_800_000_000_000;

/** A pool whose clock the test controls. */
function poolAt(t: TestContext, ...flags: string[]): SimPool {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: START });
  return createSimPool(simConfig(parseArgs(["--r1=1000", "--prefill-r1=100000", "--sigma=1", ...flags])));
}

/** A response that records what the simulator wrote to it. */
function recorder() {
  const written: string[] = [];
  const state: { status: number; headers: Record<string, string | number>; ended: boolean; destroyed: boolean } =
    { status: 0, headers: {}, ended: false, destroyed: false };
  const res: SimResponse = {
    writeHead(status, headers) { state.status = status; state.headers = headers; },
    write(chunk) { written.push(chunk); },
    end(chunk) { if (chunk !== undefined) written.push(chunk); state.ended = true; },
    destroy() { state.destroyed = true; },
  };
  return { res, written, state };
}

/** A request about to enter the pool. */
function job(res: SimResponse, overrides: Partial<SimJob> = {}): SimJob {
  return {
    id: "simcmpl_trace-1", api: "openai-chat", res, model: "sim-model", stream: true, receivedAt: START, enqueuedAt: START,
    inputTokens: 100, targetOutput: 3, prefillRemaining: 100, notBefore: START, tokenCredit: 0, emitted: 0, aborted: false,
    settled: false, headersSent: false, injectFault: null, timer: null, ...overrides,
  };
}

/** Enters a request and advances the clock by `ms`, ticking once. */
function admitAndTick(t: TestContext, pool: SimPool, entered: SimJob, ms: number): void {
  pool.waiting.push(entered);
  tryStart(pool);
  t.mock.timers.tick(ms);
  tick(pool);
}

const data = (payload: object) => `data: ${JSON.stringify(payload)}\n\n`;

describe("counters", () => {
  test("start at zero, in the order /admin/stats serves them", () => {
    assert.deepEqual(Object.keys(createSimCounters()), [
      "received", "admitted", "rejected429", "failed500", "completed", "disconnected", "trueInputTokens",
      "trueOutputTokens", "peakActive", "peakQueue", "peakActiveBySecond", "firstRequestReceivedAtEpochMsByModel",
      "receivedByModel", "emittedTokens", "ticks", "tickDtSum",
    ]);
  });

  test("recordModelRequest counts per model and keeps the first arrival", () => {
    const counters = createSimCounters();
    recordModelRequest(counters, "sim-model-batch", 100);
    recordModelRequest(counters, "sim-model-batch", 250);
    recordModelRequest(counters, "", 300);
    recordModelRequest(counters, undefined, 400);
    assert.deepEqual(counters.receivedByModel, { "sim-model-batch": 2, "sim-model": 2 });
    assert.deepEqual(counters.firstRequestReceivedAtEpochMsByModel, { "sim-model-batch": 100, "sim-model": 300 });
  });

  test("resetCounters zeroes everything in place", () => {
    const counters = createSimCounters();
    const { peakActiveBySecond, receivedByModel, firstRequestReceivedAtEpochMsByModel } = counters;
    Object.assign(counters, { received: 5, admitted: 4, rejected429: 1, failed500: 1, completed: 3, disconnected: 1,
      trueInputTokens: 9, trueOutputTokens: 8, peakActive: 2, peakQueue: 1, emittedTokens: 8, ticks: 7, tickDtSum: 0.5 });
    peakActiveBySecond.push(1, 2);
    recordModelRequest(counters, "m", 1);
    resetCounters(counters);
    assert.deepEqual(counters, createSimCounters());
    assert.equal(counters.peakActiveBySecond, peakActiveBySecond, "the same list, emptied");
    assert.equal(counters.receivedByModel, receivedByModel);
    assert.equal(counters.firstRequestReceivedAtEpochMsByModel, firstRequestReceivedAtEpochMsByModel);
  });
});

describe("admission into the pool", () => {
  test("fills the envelope in arrival order and leaves the rest waiting", (t) => {
    const pool = poolAt(t, "--envelope=2");
    const jobs = [1, 2, 3].map((n) => job(recorder().res, { id: `job-${n}` }));
    pool.waiting.push(...jobs);
    t.mock.timers.tick(40);
    tryStart(pool);
    assert.deepEqual([...pool.active].map((entered) => entered.id), ["job-1", "job-2"]);
    assert.deepEqual(pool.waiting.map((waiting) => waiting.id), ["job-3"]);
    assert.equal(pool.counters.admitted, 2);
    assert.equal(pool.counters.peakActive, 2);
    assert.equal(jobs[0].queuedMs, 40);
    assert.deepEqual(pool.counters.peakActiveBySecond, [2]);
  });

  test("skips a request whose client left while it waited", (t) => {
    const pool = poolAt(t, "--envelope=1");
    const gone = job(recorder().res, { id: "gone", aborted: true });
    const live = job(recorder().res, { id: "live" });
    pool.waiting.push(gone, live);
    tryStart(pool);
    assert.deepEqual([...pool.active], [live]);
    assert.equal(pool.counters.admitted, 1);
    assert.equal(gone.queuedMs, undefined);
  });

  test("occupancy buckets are filled with what held through skipped seconds", (t) => {
    const pool = poolAt(t);
    recordOccupancy(pool);
    assert.deepEqual(pool.counters.peakActiveBySecond, [0]);
    pool.active.add(job(recorder().res));
    t.mock.timers.tick(2500);
    recordOccupancy(pool);
    assert.deepEqual(pool.counters.peakActiveBySecond, [0, 1, 1]);
    pool.active.add(job(recorder().res, { id: "second" }));
    pool.active.add(job(recorder().res, { id: "third" }));
    recordOccupancy(pool);
    assert.deepEqual(pool.counters.peakActiveBySecond, [0, 1, 3], "the peak within a second wins");
    pool.active.clear();
    recordOccupancy(pool);
    assert.deepEqual(pool.counters.peakActiveBySecond, [0, 1, 3], "a lower reading does not lower the peak");
    t.mock.timers.tick(3_600_000);
    recordOccupancy(pool);
    assert.equal(pool.counters.peakActiveBySecond.length, 3, "nothing is recorded past the first hour");
  });
});

describe("tick", () => {
  test("a streamed chat request prefills, emits and completes", (t) => {
    const pool = poolAt(t);
    const out = recorder();
    const entered = job(out.res);
    admitAndTick(t, pool, entered, 10);
    assert.equal(entered.ttftMs, 10);
    assert.equal(out.state.status, 200);
    assert.deepEqual(out.state.headers, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    assert.deepEqual(out.written, [
      data({ id: "simcmpl_trace-1", object: "chat.completion.chunk", model: "sim-model",
        choices: [{ index: 0, delta: { content: "lorem ipsum " }, finish_reason: null }] }),
      data({ id: "simcmpl_trace-1", object: "chat.completion.chunk", model: "sim-model",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103 } }),
      "data: [DONE]\n\n",
    ]);
    assert.equal(out.state.ended, true);
    assert.equal(entered.settled, true);
    assert.equal(pool.active.size, 0);
    assert.deepEqual([pool.counters.completed, pool.counters.trueInputTokens, pool.counters.trueOutputTokens, pool.counters.emittedTokens,
      pool.counters.ticks], [1, 100, 3, 3, 1]);
    assert.ok(Math.abs(pool.counters.tickDtSum - 0.01) < 1e-9);
  });

  test("a request does no work before its fixed overhead has passed, or while prefill remains", (t) => {
    const pool = poolAt(t, "--prefill-r1=1000");
    const out = recorder();
    const entered = job(out.res, { notBefore: START + 15, prefillRemaining: 30, targetOutput: 100 });
    admitAndTick(t, pool, entered, 10);
    assert.equal(entered.prefillRemaining, 30, "still inside the fixed overhead");
    t.mock.timers.tick(10);
    tick(pool);
    assert.equal(entered.prefillRemaining, 20, "ten milliseconds of prefill at 1000 tokens a second");
    assert.equal(entered.headersSent, false);
    assert.deepEqual(out.written, []);
    t.mock.timers.tick(30);
    tick(pool);
    assert.equal(entered.ttftMs, 50);
    assert.equal(entered.emitted, 30, "decode starts in the tick that finishes prefill");
  });

  test("streams share the pool's degraded rate", (t) => {
    const pool = poolAt(t);
    const [a, b] = [job(recorder().res, { id: "a", targetOutput: 1000, prefillRemaining: 0 }),
      job(recorder().res, { id: "b", targetOutput: 1000, prefillRemaining: 0 })];
    pool.waiting.push(a, b);
    tryStart(pool);
    t.mock.timers.tick(10);
    tick(pool);
    assert.equal(a.emitted, 5, "sigma 1 serializes: two streams get half the single-stream rate each");
    assert.equal(b.emitted, 5);
    finish(pool, b);
    t.mock.timers.tick(10);
    tick(pool);
    assert.equal(a.emitted, 15, "alone again, it runs at the full rate");
  });

  test("fractional credit carries over between ticks", (t) => {
    const pool = poolAt(t, "--r1=250");
    const entered = job(recorder().res, { targetOutput: 1000, prefillRemaining: 0 });
    admitAndTick(t, pool, entered, 10);
    assert.equal(entered.emitted, 2);
    assert.ok(Math.abs(entered.tokenCredit - 0.5) < 1e-9);
    t.mock.timers.tick(10);
    tick(pool);
    assert.equal(entered.emitted, 5);
  });

  test("does nothing when no time has passed or the pool is empty, and drops an abandoned request", (t) => {
    const pool = poolAt(t);
    tick(pool);
    assert.equal(pool.counters.ticks, 0);
    t.mock.timers.tick(10);
    tick(pool);
    assert.equal(pool.counters.ticks, 1);
    const out = recorder();
    const left = job(out.res, { aborted: true });
    pool.active.add(left);
    t.mock.timers.tick(10);
    tick(pool);
    assert.equal(pool.active.size, 0);
    assert.deepEqual(out.written, []);
    assert.equal(pool.counters.completed, 0);
  });

  test("an Anthropic stream sends cumulative usage beside each text delta", (t) => {
    const pool = poolAt(t);
    const out = recorder();
    admitAndTick(t, pool, job(out.res, { id: "simmsg_trace-8", api: "anthropic", model: "sim-model-batch", targetOutput: 2 }), 10);
    const event = (type: string, payload: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
    assert.deepEqual(out.written, [
      event("message_start", { message: { id: "simmsg_trace-8", type: "message", role: "assistant", model: "sim-model-batch",
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } }),
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "lorem ip" } }),
      event("message_delta", { delta: { stop_reason: null, stop_sequence: null }, usage: { output_tokens: 2 } }),
      event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
      event("content_block_stop", { index: 0 }),
      event("message_stop", {}),
    ]);
  });

  test("a Responses stream is created, streams deltas, and completes with usage", (t) => {
    const pool = poolAt(t);
    const out = recorder();
    admitAndTick(t, pool, job(out.res, { id: "simresp_trace-202", api: "openai-responses", model: "sim-resp", targetOutput: 2 }), 10);
    const event = (type: string, payload: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
    const output = [{ type: "message", id: "simresp_trace-202_message", status: "completed", role: "assistant",
      content: [{ type: "output_text", text: "lorem ip", annotations: [] }] }];
    assert.deepEqual(out.written, [
      event("response.created", { response: { id: "simresp_trace-202", object: "response", status: "in_progress", model: "sim-resp", output: [], usage: null } }),
      event("response.output_text.delta", { response_id: "simresp_trace-202", output_index: 0, content_index: 0, delta: "lorem ip" }),
      event("response.output_text.done", { output_index: 0, content_index: 0, text: "lorem ip" }),
      event("response.completed", { response: { id: "simresp_trace-202", object: "response", status: "completed", model: "sim-resp", output,
        usage: { input_tokens: 100, output_tokens: 2, total_tokens: 102 } } }),
    ]);
  });

  test("an injected fault fires when the request would have completed", (t) => {
    const pool = poolAt(t, "--stall-ms=150");
    const failed = recorder();
    admitAndTick(t, pool, job(failed.res, { injectFault: "500" }), 10);
    assert.equal(pool.counters.failed500, 1);
    assert.equal(pool.counters.completed, 0);
    assert.equal(failed.written.at(-1), '{"error":{"type":"sim_upstream_error"}}');
    assert.equal(failed.state.status, 200, "the stream had already started");

    const stalled = recorder();
    admitAndTick(t, pool, job(stalled.res, { id: "stalled", injectFault: "stall" }), 10);
    assert.equal(stalled.state.ended, false);
    assert.equal(stalled.state.destroyed, false);
    assert.equal(pool.active.size, 0, "a stalled request gives its slot back");
    t.mock.timers.tick(150);
    assert.equal(stalled.state.destroyed, true, "then the socket is dropped");
  });
});

describe("finish", () => {
  /** A request that has emitted its three tokens without streaming. */
  const complete = (res: SimResponse, overrides: Partial<SimJob>) => job(res, { stream: false, emitted: 3, ...overrides });
  const body = (written: string[]) => JSON.parse(written[0]);

  test("answers a non-streaming request in its API's shape", (t) => {
    const pool = poolAt(t);
    const chat = recorder();
    finish(pool, complete(chat.res, {}));
    assert.equal(chat.state.status, 200);
    assert.equal(chat.state.headers["content-type"], "application/json");
    assert.equal(chat.state.headers["content-length"], Buffer.byteLength(chat.written[0]));
    assert.deepEqual(body(chat.written), { id: "simcmpl_trace-1", object: "chat.completion", model: "sim-model",
      choices: [{ index: 0, message: { role: "assistant", content: "lorem ipsum " }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103 } });

    const messages = recorder();
    finish(pool, complete(messages.res, { id: "simmsg_trace-7", api: "anthropic" }));
    assert.deepEqual(body(messages.written), { id: "simmsg_trace-7", type: "message", role: "assistant", model: "sim-model",
      content: [{ type: "text", text: "lorem ipsum " }], stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 3 } });

    const responses = recorder();
    finish(pool, complete(responses.res, { id: "simresp_trace-201", api: "openai-responses" }));
    assert.deepEqual(body(responses.written), { id: "simresp_trace-201", object: "response", status: "completed", model: "sim-model",
      output: [{ type: "message", id: "simresp_trace-201_message", status: "completed", role: "assistant",
        content: [{ type: "output_text", text: "lorem ipsum ", annotations: [] }] }],
      usage: { input_tokens: 100, output_tokens: 3, total_tokens: 103 } });
    assert.deepEqual([pool.counters.completed, pool.counters.trueInputTokens, pool.counters.trueOutputTokens], [3, 300, 9]);
  });

  test("an injected 500 is JSON before a stream starts and a bare body after", (t) => {
    const pool = poolAt(t);
    const plain = recorder();
    finish(pool, complete(plain.res, {}), { error: "500" });
    assert.equal(plain.state.status, 500);
    assert.deepEqual(body(plain.written), { error: { type: "sim_upstream_error" } });

    const unstarted = recorder();
    finish(pool, job(unstarted.res), { error: "500" });
    assert.equal(unstarted.state.status, 500);
    assert.deepEqual(unstarted.state.headers, { "content-type": "application/json" });
    assert.deepEqual(unstarted.written, ['{"error":{"type":"sim_upstream_error"}}']);
    assert.equal(pool.counters.failed500, 2);
    assert.equal(pool.counters.completed, 0);
  });

  test("frees the slot for the next waiter and clears a pending timer", (t) => {
    const pool = poolAt(t, "--envelope=1");
    const first = job(recorder().res, { id: "first", stream: false });
    const second = job(recorder().res, { id: "second" });
    pool.waiting.push(first, second);
    tryStart(pool);
    let fired = false;
    first.timer = setTimeout(() => { fired = true; }, 50);
    finish(pool, first);
    assert.deepEqual([...pool.active], [second]);
    assert.equal(first.settled, true);
    t.mock.timers.tick(100);
    assert.equal(fired, false);
  });
});

describe("response helpers", () => {
  test("sendJson states the byte length and merges extra headers", () => {
    const out = recorder();
    sendJson(out.res, 429, { error: { message: "saturé" } }, { "retry-after": "1" });
    assert.equal(out.state.status, 429);
    assert.deepEqual(out.state.headers, { "content-type": "application/json", "content-length": 31, "retry-after": "1" });
    assert.deepEqual(out.written, ['{"error":{"message":"saturé"}}']);
    assert.equal(out.state.ended, true);
  });

  test("writeSse names the event only for Anthropic and Responses frames", () => {
    const chat = recorder();
    writeSse(job(chat.res), { type: "ignored", id: 1 });
    assert.deepEqual(chat.written, ['data: {"type":"ignored","id":1}\n\n']);
    const anthropic = recorder();
    writeSse(job(anthropic.res, { api: "anthropic" }), { type: "message_stop" });
    writeSse(job(anthropic.res, { api: "anthropic" }), { id: 1 });
    assert.deepEqual(anthropic.written, ['event: message_stop\ndata: {"type":"message_stop"}\n\n', 'data: {"id":1}\n\n']);
  });

  test("startStream sends headers once, and never for a non-streaming request", () => {
    const out = recorder();
    const streaming = job(out.res);
    startStream(streaming);
    startStream(streaming);
    assert.equal(out.state.status, 200);
    assert.equal(streaming.headersSent, true);
    assert.deepEqual(out.written, [], "a chat stream has no opening frame");
    const silent = recorder();
    startStream(job(silent.res, { stream: false }));
    assert.equal(silent.state.status, 0);
  });
});
