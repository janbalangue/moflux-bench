/**
 * The simulated pool: admission into the envelope, the tick that accrues
 * tokens at the current degraded rate, and the three response shapes.
 */
import { fillerFor } from "./sampling-lib.ts";
import { perStreamRate } from "./usl-lib.ts";
import { keysOf } from "../load/json-lib.ts";
import type { SimConfig, SimCounters, SimJob, SimPool, SimResponse } from "../types/sim.ts";

/** Bound the array so a long-running simulator cannot grow it without limit. */
const MAX_OCCUPANCY_SECONDS = 3600;

export function createSimCounters(): SimCounters {
  return {
    received: 0,
    admitted: 0,
    rejected429: 0,
    failed500: 0,
    completed: 0,
    disconnected: 0,
    trueInputTokens: 0,
    trueOutputTokens: 0,
    peakActive: 0,
    peakQueue: 0,
    /**
     * Highest concurrent occupancy observed in each whole second since the
     * simulator started, indexed by second.
     *
     * The lending measurement is "what did occupancy reach while the batch pool
     * was idle, versus after batch arrived" — a question a single cumulative
     * high-water mark cannot answer, because one late spike hides an entire
     * quiet window. Per-second buckets let any window be reconstructed after the
     * fact without the simulator needing to know the workload's phase layout.
     */
    peakActiveBySecond: [],
    /**
     * First request arrival at the provider by model. Tyr dispatches upstream
     * only after its local bulkhead has admitted the request, so this is a
     * tight upper bound on data-plane admission that is independent of TTFT.
     */
    firstRequestReceivedAtEpochMsByModel: {},
    receivedByModel: {},
    emittedTokens: 0,
    ticks: 0,
    tickDtSum: 0,
  };
}

/** An empty pool. Its occupancy buckets and its tick clock start now. */
export function createSimPool(config: Readonly<SimConfig>): SimPool {
  const now = Date.now();
  return {
    config,
    active: new Set(),
    waiting: [],
    counters: createSimCounters(),
    lastTick: now,
    occupancyEpochMs: now,
  };
}

export function recordModelRequest(counters: SimCounters, model: unknown, receivedAtEpochMs: number): void {
  const key = typeof model === "string" && model !== "" ? model : "sim-model";
  counters.receivedByModel[key] = Number(counters.receivedByModel[key] ?? 0) + 1;
  if (counters.firstRequestReceivedAtEpochMsByModel[key] === undefined) {
    counters.firstRequestReceivedAtEpochMsByModel[key] = receivedAtEpochMs;
  }
}

/** The counters that are plain numbers. */
type NumericCounter = { [K in keyof SimCounters]: SimCounters[K] extends number ? K : never }[keyof SimCounters];

/** Every numeric counter. A counter added without an entry here fails the type check. */
const NUMERIC_COUNTERS: Record<NumericCounter, true> = {
  received: true,
  admitted: true,
  rejected429: true,
  failed500: true,
  completed: true,
  disconnected: true,
  trueInputTokens: true,
  trueOutputTokens: true,
  peakActive: true,
  peakQueue: true,
  emittedTokens: true,
  ticks: true,
  tickDtSum: true,
};

/** Zeroes every counter in place: numbers to 0, the list and the maps emptied. */
export function resetCounters(counters: SimCounters): void {
  for (const key of keysOf(NUMERIC_COUNTERS)) counters[key] = 0;
  counters.peakActiveBySecond.length = 0;
  for (const byModel of [counters.firstRequestReceivedAtEpochMsByModel, counters.receivedByModel]) {
    for (const model of Object.keys(byModel)) delete byModel[model];
  }
}

export function sendJson(res: SimResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

// ── admission into the simulated pool ────────────────────────────────

/** Moves waiters into the envelope while there is room. */
export function tryStart(pool: SimPool): void {
  const { active, waiting, counters, config } = pool;
  while (waiting.length > 0 && active.size < config.envelope) {
    const job = waiting.shift();
    if (!job || job.aborted) continue;
    job.queuedMs = Date.now() - job.enqueuedAt;
    active.add(job);
    counters.admitted += 1;
    if (active.size > counters.peakActive) counters.peakActive = active.size;
    recordOccupancy(pool);
  }
}

/**
 * Records current occupancy in this second's bucket.
 *
 * Occupancy is sampled on a timer as well as on admission, because a busy
 * provider can go a whole second without either an admission or a completion.
 * Event-driven sampling alone leaves gaps exactly when the pool is most full.
 */
export function recordOccupancy(pool: SimPool): void {
  const second = Math.floor((Date.now() - pool.occupancyEpochMs) / 1000);
  if (second < 0 || second >= MAX_OCCUPANCY_SECONDS) return;
  const buckets = pool.counters.peakActiveBySecond;
  // Backfill skipped seconds with the occupancy that actually held through
  // them, not zero. A second can pass with no admission and no completion
  // while the pool is full — recording 0 there would claim the provider went
  // idle, and a window containing only such seconds would read as empty.
  const current = pool.active.size;
  while (buckets.length <= second) buckets.push(current);
  if (current > buckets[second]) buckets[second] = current;
}

/** Writes one server-sent event. Anthropic and Responses frames name their event. */
export function writeSse(job: SimJob, payload: { type?: string } & Record<string, unknown>): void {
  const event = (job.api === "anthropic" || job.api === "openai-responses") && typeof payload?.type === "string"
    ? `event: ${payload.type}\n`
    : "";
  job.res.write(`${event}data: ${JSON.stringify(payload)}\n\n`);
}

/** Sends the stream's headers and opening frames, once. */
export function startStream(job: SimJob): void {
  if (!job.stream || job.headersSent) return;
  job.headersSent = true;
  job.res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  if (job.api === "anthropic") {
    writeSse(job, {
      type: "message_start",
      message: {
        id: job.id,
        type: "message",
        role: "assistant",
        model: job.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: job.inputTokens, output_tokens: 0 },
      },
    });
    writeSse(job, {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
  } else if (job.api === "openai-responses") {
    writeSse(job, {
      type: "response.created",
      response: {
        id: job.id,
        object: "response",
        status: "in_progress",
        model: job.model,
        output: [],
        usage: null,
      },
    });
  }
}

/** Ends a request: a completion, an injected 500, or an injected stall. */
export function finish(pool: SimPool, job: SimJob, { error }: { error?: "500" | "stall" } = {}): void {
  const { counters, config } = pool;
  recordOccupancy(pool);
  job.settled = true;
  pool.active.delete(job);
  if (job.timer) clearTimeout(job.timer);

  if (error === "stall") {
    // Hold the socket open without completing, then hang up.
    job.timer = setTimeout(() => {
      try {
        job.res.destroy();
      } catch {
        /* client already gone */
      }
    }, config.stallMs);
    tryStart(pool);
    return;
  }

  if (error === "500") {
    counters.failed500 += 1;
    if (job.stream) {
      if (!job.headersSent) {
        job.res.writeHead(500, { "content-type": "application/json" });
      }
      job.res.end(JSON.stringify({ error: { type: "sim_upstream_error" } }));
    } else {
      sendJson(job.res, 500, { error: { type: "sim_upstream_error" } });
    }
    tryStart(pool);
    return;
  }

  counters.completed += 1;
  counters.trueInputTokens += job.inputTokens;
  counters.trueOutputTokens += job.emitted;

  if (job.api === "anthropic") {
    const usage = { input_tokens: job.inputTokens, output_tokens: job.emitted };
    if (job.stream) {
      startStream(job);
      writeSse(job, {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: job.emitted },
      });
      writeSse(job, { type: "content_block_stop", index: 0 });
      writeSse(job, { type: "message_stop" });
      job.res.end();
    } else {
      sendJson(job.res, 200, {
        id: job.id,
        type: "message",
        role: "assistant",
        model: job.model,
        content: [{ type: "text", text: fillerFor(job.emitted) }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage,
      });
    }
  } else if (job.api === "openai-responses") {
    const usage = {
      input_tokens: job.inputTokens,
      output_tokens: job.emitted,
      total_tokens: job.inputTokens + job.emitted,
    };
    const output = [
      {
        type: "message",
        id: `${job.id}_message`,
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: fillerFor(job.emitted), annotations: [] }],
      },
    ];
    if (job.stream) {
      startStream(job);
      writeSse(job, {
        type: "response.output_text.done",
        output_index: 0,
        content_index: 0,
        text: fillerFor(job.emitted),
      });
      writeSse(job, {
        type: "response.completed",
        response: {
          id: job.id,
          object: "response",
          status: "completed",
          model: job.model,
          output,
          usage,
        },
      });
      job.res.end();
    } else {
      sendJson(job.res, 200, {
        id: job.id,
        object: "response",
        status: "completed",
        model: job.model,
        output,
        usage,
      });
    }
  } else {
    const usage = {
      prompt_tokens: job.inputTokens,
      completion_tokens: job.emitted,
      total_tokens: job.inputTokens + job.emitted,
    };
    if (job.stream) {
      startStream(job);
      writeSse(job, {
        id: job.id,
        object: "chat.completion.chunk",
        model: job.model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage,
      });
      job.res.write("data: [DONE]\n\n");
      job.res.end();
    } else {
      sendJson(job.res, 200, {
        id: job.id,
        object: "chat.completion",
        model: job.model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: fillerFor(job.emitted) },
            finish_reason: "stop",
          },
        ],
        usage,
      });
    }
  }
  tryStart(pool);
}

// ── the tick: accrue tokens at the current degraded rate ─────────────

/**
 * Advances every active request by the time since the last tick. Each accrues
 * tokens at the current per-stream rate, so a request that starts alone and is
 * later joined by others slows down mid-stream.
 */
export function tick(pool: SimPool): void {
  const { active, counters, config } = pool;
  const now = Date.now();
  const dt = (now - pool.lastTick) / 1000;
  pool.lastTick = now;
  if (dt <= 0) return;

  counters.ticks += 1;
  counters.tickDtSum += dt;
  const n = active.size;
  if (n === 0) return;

  const decodeRate = perStreamRate(config, n, config.r1);
  const prefillRate = perStreamRate(config, n, config.prefillR1);

  for (const job of [...active]) {
    if (job.aborted) {
      active.delete(job);
      continue;
    }

    if (now < job.notBefore) continue; // fixed pre-prefill overhead
    if (job.prefillRemaining > 0) {
      job.prefillRemaining -= prefillRate * dt;
      if (job.prefillRemaining > 0) continue;
      // prefill done -> TTFT
      job.ttftMs = now - job.receivedAt;
      startStream(job);
    }

    job.tokenCredit += decodeRate * dt;
    const whole = Math.floor(job.tokenCredit);
    if (whole <= 0) continue;
    job.tokenCredit -= whole;

    const remaining = job.targetOutput - job.emitted;
    const emit = Math.min(whole, remaining);
    job.emitted += emit;
    counters.emittedTokens += emit;

    if (job.stream && emit > 0) {
      if (job.api === "anthropic") {
        writeSse(job, {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: fillerFor(emit) },
        });
        // Anthropic message_delta usage is cumulative. Emitting it alongside
        // each content chunk gives Tyr a live, monotonic signal to reconcile.
        writeSse(job, {
          type: "message_delta",
          delta: { stop_reason: null, stop_sequence: null },
          usage: { output_tokens: job.emitted },
        });
      } else if (job.api === "openai-responses") {
        writeSse(job, {
          type: "response.output_text.delta",
          response_id: job.id,
          output_index: 0,
          content_index: 0,
          delta: fillerFor(emit),
        });
      } else {
        writeSse(job, {
          id: job.id,
          object: "chat.completion.chunk",
          model: job.model,
          choices: [{ index: 0, delta: { content: fillerFor(emit) }, finish_reason: null }],
        });
      }
    }

    if (job.emitted >= job.targetOutput) {
      if (job.injectFault === "500") finish(pool, job, { error: "500" });
      else if (job.injectFault === "stall") finish(pool, job, { error: "stall" });
      else finish(pool, job);
    }
  }
}
