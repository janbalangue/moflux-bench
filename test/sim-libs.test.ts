import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createSimPool } from "../sim/pool-lib.ts";
import { fillerFor, normal, sampleOutputTokens, textLength, trueInputTokens, uniform } from "../sim/sampling-lib.ts";
import { parseArgs, simConfig } from "../sim/sim-config-lib.ts";
import { renderMetrics } from "../sim/sim-metrics-lib.ts";
import { aggregateRate, perStreamRate, speedup } from "../sim/usl-lib.ts";

const configFrom = (...flags: string[]) => simConfig(parseArgs(flags));

// The simulator the recorded values came from: sim/provider-sim.mjs at v0.54.0
// with --seed=4 --output-mu=3.4 --output-sigma=0.4.
const RECORDED = configFrom("--seed=4", "--output-mu=3.4", "--output-sigma=0.4");
const chat = (chars: number) => ({ messages: [{ role: "user", content: "x".repeat(chars) }] });

describe("simConfig", () => {
  test("applies the documented defaults", () => {
    assert.deepEqual(simConfig(new Map()), {
      port: 9000, envelope: 40, queue: 20, sigma: 0.35, kappa: 0, r1: 90, prefillR1: 4000, inputCharRatio: 3.6,
      inputJitter: 0.04, outputMu: 5.3, outputSigma: 0.9, failRate: 0, stallRate: 0, stallMs: 30000, ttftBaseMs: 40,
      tickMs: 20, seed: 1,
    });
    assert.equal(Object.isFrozen(simConfig(new Map())), true);
  });

  test("reads every option as a number and rejects one that is not", () => {
    const config = configFrom("--port=9100", "--sigma=0", "--kappa=0.005", "--prefill-r1=200000", "--fail-rate=0.25", "--ignored");
    assert.deepEqual([config.port, config.sigma, config.kappa, config.prefillR1, config.failRate], [9100, 0, 0.005, 200000, 0.25]);
    assert.throws(() => configFrom("--port=abc"), /^Error: --port must be a finite number$/);
    assert.throws(() => configFrom("--envelope"), /^Error: --envelope must be a finite number$/);
    assert.throws(() => configFrom("--r1=Infinity"), /--r1 must be a finite number/);
  });
});

describe("the USL curve", () => {
  test("speedup is linear without contention and flattens with it", () => {
    assert.equal(speedup(1, 0.35, 0), 1);
    assert.equal(speedup(40, 0, 0), 40);
    assert.equal(speedup(40, 1, 0), 1, "fully serialized");
    assert.ok(Math.abs(speedup(40, 0.35, 0) - 40 / 14.65) < 1e-12);
    assert.equal(speedup(0, 0.35, 0), 0);
    assert.equal(speedup(-3, 0.35, 0), 0);
  });

  test("a coherency term makes aggregate throughput fall past a peak", () => {
    const at = (n: number) => speedup(n, 0.05, 0.01);
    assert.ok(at(10) > at(5));
    assert.ok(at(40) < at(10));
  });

  test("aggregate and per-stream rates follow from the single-stream rate", () => {
    const curve = { sigma: 0.35, kappa: 0 };
    assert.equal(aggregateRate(curve, 1, 90), 90);
    assert.ok(Math.abs(aggregateRate(curve, 40, 90) - 90 * 40 / 14.65) < 1e-9);
    assert.ok(Math.abs(perStreamRate(curve, 40, 90) - 90 / 14.65) < 1e-9);
    assert.equal(perStreamRate(curve, 1, 90), 90);
    assert.equal(perStreamRate(curve, 0, 90), 90, "an empty pool runs at the single-stream rate");
    assert.equal(aggregateRate(curve, 0, 90), 0);
  });
});

describe("request-keyed sampling", () => {
  test("uniform is a fixed draw in [0, 1) for a seed, key and salt", () => {
    const draw = uniform(4, "trace-101", "fault");
    assert.ok(draw >= 0 && draw < 1);
    assert.equal(uniform(4, "trace-101", "fault"), draw);
    assert.notEqual(uniform(5, "trace-101", "fault"), draw);
    assert.notEqual(uniform(4, "trace-102", "fault"), draw);
    assert.notEqual(uniform(4, "trace-101", "input-jitter"), draw);
  });

  test("normal is deterministic and roughly standard", () => {
    assert.equal(normal(4, "trace-101", "output"), normal(4, "trace-101", "output"));
    const draws = Array.from({ length: 2000 }, (_, index) => normal(1, `trace-${index}`, "output"));
    const mean = draws.reduce((sum, value) => sum + value, 0) / draws.length;
    const variance = draws.reduce((sum, value) => sum + (value - mean) ** 2, 0) / draws.length;
    assert.ok(Math.abs(mean) < 0.1, `mean ${mean}`);
    assert.ok(Math.abs(variance - 1) < 0.15, `variance ${variance}`);
  });

  test("output lengths match the recorded simulator, and the cap binds", () => {
    assert.equal(sampleOutputTokens(RECORDED, 60, "trace-101"), 30);
    assert.equal(sampleOutputTokens(RECORDED, 60, "trace-102"), 16);
    assert.equal(sampleOutputTokens(RECORDED, 4096, "trace-104"), 46);
    assert.equal(sampleOutputTokens(RECORDED, 30, "trace-201"), 28);
    assert.equal(sampleOutputTokens(RECORDED, 9, "trace-103"), 9, "capped by the request");
    assert.equal(sampleOutputTokens(RECORDED, 40, "trace-moflux-bench:7"), 15);
    assert.equal(sampleOutputTokens({ seed: 1, outputMu: -50, outputSigma: 0 }, 100, "any"), 1, "never below one token");
    assert.equal(sampleOutputTokens({ seed: 1, outputMu: 5.3, outputSigma: 0 }, 4096, "any"), 200, "sigma 0 is the median");
  });

  test("input token counts match the recorded simulator", () => {
    assert.equal(trueInputTokens(RECORDED, chat(720), "trace-101"), 204);
    assert.equal(trueInputTokens(RECORDED, chat(720), "trace-102"), 207);
    assert.equal(trueInputTokens(RECORDED, chat(720), "trace-104"), 205);
    assert.equal(trueInputTokens(RECORDED, { messages: [{ role: "user", content: "y".repeat(360) }] }, "trace-moflux-bench:7"), 97);
    assert.equal(
      trueInputTokens(RECORDED, { system: [{ type: "text", text: "s".repeat(90) }], messages: [{ role: "user", content: [
        { type: "text", text: "a".repeat(180) }, { type: "image" }, { content: "b".repeat(36) },
        { content: [{ type: "input_text", text: "c".repeat(72) }] },
      ] }] }, "trace-103"),
      107,
    );
    assert.equal(
      trueInputTokens(RECORDED, { instructions: "i".repeat(36), input: [{ role: "user", content: [{ type: "input_text", text: "z".repeat(360) }] }] }, "trace-201"),
      108,
    );
  });

  test("a request without text is one token, whatever its shape", () => {
    for (const body of [{ messages: [] }, {}, null, "text", { messages: "abc" }, { messages: [null, 7] }]) {
      assert.equal(trueInputTokens(RECORDED, body, "untraced-5"), 1, JSON.stringify(body));
    }
  });

  test("jitter stays within its fraction of the true size", () => {
    const config = { seed: 9, inputCharRatio: 4, inputJitter: 0.04 };
    for (let index = 0; index < 200; index += 1) {
      const tokens = trueInputTokens(config, chat(4000), `trace-${index}`);
      assert.ok(tokens >= 960 && tokens <= 1040, String(tokens));
    }
    assert.equal(trueInputTokens({ ...config, inputJitter: 0 }, chat(4000), "trace-1"), 1000);
  });

  test("textLength reads all three API shapes", () => {
    assert.equal(textLength("hello"), 5);
    assert.equal(textLength([{ type: "text", text: "abc" }, { type: "input_text", text: "de" }]), 5);
    assert.equal(textLength([{ content: "abcd" }, { content: [{ type: "text", text: "ef" }] }, { type: "image" }, null]), 6);
    assert.equal(textLength([{ type: "text", text: 5 }]), 0);
    assert.equal(textLength({ content: "abc" }), 0);
    assert.equal(textLength(undefined), 0);
  });

  test("fillerFor is four characters per token, and never empty", () => {
    assert.equal(fillerFor(3), "lorem ipsum ");
    assert.equal(fillerFor(5), "lorem ipsum dolor si");
    assert.equal(fillerFor(100).length, 400);
    assert.equal(fillerFor(0), "l");
  });
});

describe("simulator metrics", () => {
  test("report the configuration, the live rates and the counters", () => {
    const pool = createSimPool(configFrom("--envelope=40", "--queue=20", "--r1=90"));
    Object.assign(pool.counters, { received: 10, admitted: 9, rejected429: 1, failed500: 2, completed: 6, disconnected: 1,
      trueInputTokens: 1333, trueOutputTokens: 244, emittedTokens: 250, peakActive: 3, peakQueue: 2 });
    const text = renderMetrics(pool);
    assert.ok(text.endsWith("\n"));
    assert.deepEqual(text.split("\n").filter((line) => line !== "" && !line.startsWith("#")), [
      "sim_envelope 40", "sim_queue_bound 20", "sim_sigma 0.35", "sim_kappa 0", "sim_r1_tokens_per_second 90",
      "sim_active 0", "sim_queued 0", "sim_per_stream_tokens_per_second 90.000", "sim_aggregate_tokens_per_second 0.000",
      "sim_peak_active 3", "sim_peak_queued 2", "sim_requests_received_total 10", "sim_requests_admitted_total 9",
      "sim_rejected_429_total 1", "sim_failed_500_total 2", "sim_completed_total 6", "sim_disconnected_total 1",
      "sim_input_tokens_total 1333", "sim_output_tokens_total 244", "sim_emitted_tokens_total 250",
    ]);
    assert.ok(text.startsWith("# HELP sim_envelope Max concurrent requests the simulated pool will serve.\n# TYPE sim_envelope gauge\nsim_envelope 40\n"));
    assert.equal(text.split("\n").filter((line) => line.startsWith("# TYPE ") && line.endsWith(" counter")).length, 9);
  });
});
