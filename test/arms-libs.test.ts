import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  RELEASE_LUA,
  RESERVE_LUA,
  createClassPolicies,
  createRedisPolicy,
  createStaticCapPolicy,
  estimateReservation,
  passthroughPolicy,
  textLength,
} from "../arms/admission-policy-lib.ts";
import type { CoordinatorClient } from "../arms/admission-policy-lib.ts";
import { encodeCommand, parseReply } from "../arms/redis-client.ts";
import type { RedisArgument, RespValue } from "../arms/redis-client.ts";
import { VALID_ARMS, parseArgs, replicaConfig, replicaConfigProblem } from "../arms/replica-config-lib.ts";
import { createReplicaState, renderMetrics } from "../arms/replica-metrics-lib.ts";
import type { AdmissionDecision } from "../types/replica.ts";

const configFrom = (...flags: string[]) => replicaConfig(parseArgs(flags));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Asserts the request was admitted and returns the admission. */
function admitted(decision: AdmissionDecision) {
  assert.equal(decision.ok, true);
  if (!decision.ok) throw new Error("unreachable");
  return decision;
}

describe("replicaConfig", () => {
  test("applies the documented defaults", () => {
    assert.deepEqual(replicaConfig(new Map()), {
      port: 8100, upstream: "http://127.0.0.1:9000", arm: "passthrough", id: "r1", maxConcurrent: 8,
      interactiveMaxConcurrent: 8, batchMaxConcurrent: 8, maxQueue: 0, queueTimeoutMs: 2000, redisHost: "127.0.0.1",
      redisPort: 6379, coordinatorLatencyMs: 0, tokenBudget: 0, leaseTtlMs: 120000, keyPrefix: "bench", charRatio: 4,
      defaultMaxTokens: 2048,
    });
    assert.equal(Object.isFrozen(replicaConfig(new Map())), true);
  });

  test("the class caps default to --max-concurrent", () => {
    const config = configFrom("--arm=static-partition", "--max-concurrent=6", "--batch-max-concurrent=2", "--id=r3");
    assert.equal(config.interactiveMaxConcurrent, 6);
    assert.equal(config.batchMaxConcurrent, 2);
    assert.equal(config.id, "r3");
    assert.deepEqual([...parseArgs(["--arm=redis", "--verbose", "ignored"])], [["arm", "redis"], ["verbose", "true"]]);
  });
});

describe("replicaConfigProblem", () => {
  test("accepts every arm with its defaults", () => {
    assert.deepEqual([...VALID_ARMS], ["passthrough", "static-cap", "static-partition", "redis"]);
    for (const arm of VALID_ARMS) assert.equal(replicaConfigProblem(configFrom(`--arm=${arm}`)), null, arm);
  });

  // The messages are what arms/replica.mjs printed at v0.54.0.
  test("names the first option a replica cannot start with", () => {
    const rejected: [string[], string][] = [
      [["--arm=magic"], "unknown --arm=magic; expected one of passthrough, static-cap, static-partition, redis"],
      [["--port=0"], "invalid --port=0; expected an integer >= 1"],
      [["--max-queue=-1"], "invalid --max-queue=-1; expected an integer >= 0"],
      [["--queue-timeout-ms=0"], "invalid --queue-timeout-ms=0; expected an integer >= 1"],
      [["--token-budget=1.5"], "invalid --token-budget=1.5; expected an integer >= 0"],
      [["--lease-ttl-ms=0"], "invalid --lease-ttl-ms=0; expected an integer >= 1"],
      [["--char-ratio=0"], "invalid --char-ratio=0; expected a finite number > 0"],
      [["--char-ratio=fast"], "invalid --char-ratio=NaN; expected a finite number > 0"],
      [["--default-max-tokens=0"], "invalid --default-max-tokens=0; expected an integer >= 1"],
      [["--arm=static-cap", "--max-concurrent=0"], "invalid --max-concurrent=0; expected an integer >= 1"],
      [["--arm=static-partition", "--interactive-max-concurrent=0"], "invalid --interactive-max-concurrent=0; expected an integer >= 1"],
      [["--arm=static-partition", "--batch-max-concurrent=x"], "invalid --batch-max-concurrent=NaN; expected an integer >= 1"],
    ];
    for (const [flags, message] of rejected) assert.equal(replicaConfigProblem(configFrom(...flags)), message, flags.join(" "));
  });

  test("checks the caps only for the arms that use them, and the arm first", () => {
    assert.equal(replicaConfigProblem(configFrom("--arm=passthrough", "--max-concurrent=0")), null);
    assert.equal(replicaConfigProblem(configFrom("--arm=static-cap", "--batch-max-concurrent=0")), null);
    assert.match(String(replicaConfigProblem(configFrom("--arm=magic", "--port=0"))), /^unknown --arm/);
    assert.match(String(replicaConfigProblem(configFrom("--port=0", "--max-queue=-1"))), /--port=0/);
  });
});

describe("static cap policy", () => {
  test("admits up to the cap and refuses the rest when there is no queue", async () => {
    const state = createReplicaState();
    const policy = createStaticCapPolicy(configFrom("--max-concurrent=2"), state);
    const first = admitted(await policy.acquire(0));
    admitted(await policy.acquire(0));
    assert.deepEqual(await policy.acquire(0), { ok: false, reason: "concurrency_limit" });
    assert.equal(first.reserved, 0);
    first.release();
    admitted(await policy.acquire(0));
    assert.equal(state.queueDepth, 0);
  });

  test("queues up to the bound and admits a waiter when a slot frees", async () => {
    const state = createReplicaState();
    const policy = createStaticCapPolicy(configFrom("--max-concurrent=1", "--max-queue=1", "--queue-timeout-ms=5000"), state);
    const holder = admitted(await policy.acquire(0));
    const waiting = policy.acquire(0);
    assert.equal(state.queueDepth, 1);
    assert.deepEqual(await policy.acquire(0), { ok: false, reason: "concurrency_limit" }, "the queue is full");
    holder.release();
    const served = admitted(await waiting);
    assert.equal(state.queueDepth, 0);
    served.release();
    admitted(await policy.acquire(0));
  });

  test("a waiter that is not served in time is refused with queue_timeout", async () => {
    const state = createReplicaState();
    const policy = createStaticCapPolicy(configFrom("--max-concurrent=1", "--max-queue=2", "--queue-timeout-ms=20"), state);
    const holder = admitted(await policy.acquire(0));
    assert.deepEqual(await policy.acquire(0), { ok: false, reason: "queue_timeout" });
    assert.equal(state.queueDepth, 0);
    holder.release();
    await sleep(30);
    admitted(await policy.acquire(0));
  });

  test("an explicit cap overrides the configured one", async () => {
    const policy = createStaticCapPolicy(configFrom("--max-concurrent=8"), createReplicaState(), 1);
    admitted(await policy.acquire(0));
    assert.equal((await policy.acquire(0)).ok, false);
  });
});

describe("passthrough policy and class policies", () => {
  test("passthrough admits everything and reserves nothing", async () => {
    const decision = admitted(await passthroughPolicy.acquire(999));
    assert.equal(decision.reserved, 0);
    assert.doesNotThrow(() => decision.release());
  });

  test("only static-partition gives the classes separate policies", async () => {
    const passthrough = await createClassPolicies(configFrom("--arm=passthrough"), createReplicaState());
    assert.equal(passthrough.policies.interactive, passthroughPolicy);
    assert.equal(passthrough.policies.batch, passthroughPolicy);
    assert.equal(passthrough.coordinator, null);

    const shared = await createClassPolicies(configFrom("--arm=static-cap", "--max-concurrent=1"), createReplicaState());
    assert.equal(shared.policies.interactive, shared.policies.batch);
    admitted(await shared.policies.interactive.acquire(0));
    assert.equal((await shared.policies.batch.acquire(0)).ok, false, "one cap for both classes");

    const split = await createClassPolicies(
      configFrom("--arm=static-partition", "--interactive-max-concurrent=1", "--batch-max-concurrent=1"), createReplicaState());
    assert.notEqual(split.policies.interactive, split.policies.batch);
    admitted(await split.policies.interactive.acquire(0));
    assert.equal((await split.policies.interactive.acquire(0)).ok, false);
    admitted(await split.policies.batch.acquire(0));
    assert.equal(split.coordinator, null);
  });
});

describe("redis policy", () => {
  /** A coordinator that answers reserve calls from a list and records every call. */
  function fakeCoordinator(replies: RespValue[]) {
    const calls: { script: string; keys: readonly string[]; argv: readonly RedisArgument[] }[] = [];
    const loaded: string[] = [];
    let connected = 0;
    let closed = 0;
    const client: CoordinatorClient = {
      async connect() { connected += 1; },
      async loadScript(source) {
        loaded.push(source);
        const script = source === RESERVE_LUA ? "reserve" : "release";
        return {
          async eval(keys, argv) {
            calls.push({ script, keys, argv });
            if (script === "release") throw new Error("coordinator went away");
            return replies.shift() ?? null;
          },
        };
      },
      close() { closed += 1; },
    };
    return { client, calls, loaded, connections: () => connected, closes: () => closed };
  }

  test("reserves through one script and releases through the other", async () => {
    const state = createReplicaState();
    const fake = fakeCoordinator([[1, "admitted", 1, 300]]);
    const config = configFrom("--arm=redis", "--id=r2", "--max-concurrent=4", "--token-budget=9000", "--lease-ttl-ms=5000", "--key-prefix=run7");
    const policy = await createRedisPolicy(config, state, fake.client);
    assert.equal(fake.connections(), 1);
    assert.deepEqual(fake.loaded, [RESERVE_LUA, RELEASE_LUA]);
    assert.equal(policy.client, fake.client);

    const before = Date.now();
    const decision = admitted(await policy.acquire(300));
    assert.equal(decision.reserved, 300);
    const reserve = fake.calls[0];
    assert.equal(reserve.script, "reserve");
    assert.deepEqual(reserve.keys, ["run7:leases", "run7:tokens", "run7:inflight"]);
    const [now, ttl, maxConcurrent, budget, want, leaseId] = reserve.argv;
    assert.ok(typeof now === "number" && now >= before && now <= Date.now());
    assert.deepEqual([ttl, maxConcurrent, budget, want], [5000, 4, 9000, 300]);
    assert.match(String(leaseId), /^r2:[0-9a-f-]{36}$/);

    assert.equal(state.counters.admissionOverheadCount, 1);
    assert.ok(state.counters.admissionOverheadMsSum >= 0);
    assert.equal(state.counters.admissionOverheadByOutcome.admitted.count, 1);
    assert.equal(state.counters.admissionOverheadByOutcome.rejected.count, 0);

    decision.release();
    await sleep(5);
    assert.deepEqual(fake.calls[1], { script: "release", keys: reserve.keys, argv: [leaseId] },
      "a failed release is swallowed: the lease is swept by its TTL");
  });

  test("a refusal carries the script's reason and is timed as a rejection", async () => {
    const state = createReplicaState();
    const fake = fakeCoordinator([[0, "budget_limit", 2, 9000], [0, "concurrency_limit", 4, 0], "unexpected", null]);
    const policy = await createRedisPolicy(configFrom("--arm=redis"), state, fake.client);
    assert.deepEqual(await policy.acquire(500), { ok: false, reason: "budget_limit" });
    assert.deepEqual(await policy.acquire(500), { ok: false, reason: "concurrency_limit" });
    assert.deepEqual(await policy.acquire(500), { ok: false, reason: "undefined" }, "a reply that is not a list admits nothing");
    assert.deepEqual(await policy.acquire(500), { ok: false, reason: "undefined" });
    assert.equal(state.counters.admissionOverheadByOutcome.rejected.count, 4);
    assert.equal(state.counters.admissionOverheadCount, 4);
    assert.equal(fake.calls.every((call) => call.script === "reserve"), true);
  });
});

describe("token estimate", () => {
  test("textLength counts strings and text blocks", () => {
    assert.equal(textLength("hello"), 5);
    assert.equal(textLength([{ type: "text", text: "abc" }, { type: "image" }, { type: "text", text: 7 }, null, "x"]), 3);
    assert.equal(textLength({ type: "text", text: "abc" }), 0);
    assert.equal(textLength(undefined), 0);
  });

  test("estimateReservation is input characters over the ratio plus the output cap", () => {
    const config = { charRatio: 4, defaultMaxTokens: 2048 };
    const messages = [{ role: "user", content: "x".repeat(41) }, { role: "user", content: [{ type: "text", text: "y".repeat(40) }] }];
    assert.equal(estimateReservation(config, { messages, max_tokens: 100 }), 21 + 100);
    assert.equal(estimateReservation(config, { messages, system: "z".repeat(19), max_completion_tokens: 50 }), 25 + 50);
    assert.equal(estimateReservation(config, { messages }), 21 + 2048);
    assert.equal(estimateReservation(config, { messages, max_tokens: "many" }), 21 + 2048);
    assert.equal(estimateReservation({ charRatio: 2, defaultMaxTokens: 10 }, { messages: [{ content: "abcd" }] }), 2 + 10);
  });

  test("a body without usable messages has no input text", () => {
    const config = { charRatio: 4, defaultMaxTokens: 2048 };
    for (const body of [null, "text", {}, { messages: "abc" }, { messages: {} }, { messages: [null, 5] }]) {
      assert.equal(estimateReservation(config, body), 2048, JSON.stringify(body));
    }
  });
});

describe("renderMetrics", () => {
  const samples = (text: string) => text.split("\n").filter((line) => line !== "" && !line.startsWith("#"));

  test("a passthrough replica reports its counters under its arm and id", () => {
    const state = createReplicaState();
    Object.assign(state.counters, { received: 6, admitted: 6, upstream2xx: 3, upstream429: 1, upstream5xx: 1, transportErrors: 1, tokensActual: 14 });
    const text = renderMetrics(configFrom("--arm=passthrough", "--id=r9"), state);
    assert.ok(text.endsWith("\n"));
    const labels = '{arm="passthrough",replica="r9"}';
    assert.deepEqual(samples(text), [
      `replica_in_flight${labels} 0`, `replica_queue_depth${labels} 0`, `replica_max_concurrent${labels} 8`,
      `replica_token_budget${labels} 0`, `replica_admission_overhead_ms_avg${labels} 0`,
      `replica_admission_overhead_ms_sum${labels} 0.0000`, `replica_admission_overhead_decisions_total${labels} 0`,
      `replica_received_total${labels} 6`, `replica_admitted_total${labels} 6`, `replica_rejected_concurrency_total${labels} 0`,
      `replica_rejected_budget_total${labels} 0`, `replica_rejected_queue_timeout_total${labels} 0`,
      `replica_upstream_2xx_total${labels} 3`, `replica_upstream_429_total${labels} 1`, `replica_upstream_5xx_total${labels} 1`,
      `replica_transport_errors_total${labels} 1`, `replica_client_disconnects_total${labels} 0`,
      `replica_tokens_reserved_total${labels} 0`, `replica_tokens_actual_total${labels} 14`,
    ]);
    assert.ok(text.includes("# HELP replica_in_flight Requests currently forwarded upstream.\n# TYPE replica_in_flight gauge\n"));
    assert.ok(text.includes("# TYPE replica_received_total counter\n"));
  });

  test("static-partition adds the two class caps", () => {
    const state = createReplicaState();
    state.inFlight = 2;
    state.queueDepth = 1;
    const lines = samples(renderMetrics(
      configFrom("--arm=static-partition", "--max-concurrent=4", "--interactive-max-concurrent=1", "--batch-max-concurrent=3"), state));
    const labels = '{arm="static-partition",replica="r1"}';
    assert.deepEqual(lines.slice(0, 6), [
      `replica_in_flight${labels} 2`, `replica_queue_depth${labels} 1`, `replica_max_concurrent${labels} 4`,
      `replica_interactive_max_concurrent${labels} 1`, `replica_batch_max_concurrent${labels} 3`, `replica_token_budget${labels} 0`,
    ]);
  });

  test("the redis arm adds the decision cost, in total and by outcome", () => {
    const state = createReplicaState();
    Object.assign(state.counters, { admissionOverheadMsSum: 3, admissionOverheadCount: 4 });
    state.counters.admissionOverheadByOutcome = { admitted: { sumMs: 2.5, count: 3 }, rejected: { sumMs: 0.5, count: 1 } };
    const lines = samples(renderMetrics(configFrom("--arm=redis", "--token-budget=9000"), state));
    const labels = 'arm="redis",replica="r1"';
    for (const expected of [
      `replica_token_budget{${labels}} 9000`,
      `replica_admission_overhead_ms_avg{${labels}} 0.7500`,
      `replica_admission_overhead_ms_sum{${labels}} 3.0000`,
      `replica_admission_overhead_decisions_total{${labels}} 4`,
      `replica_admission_decision_seconds_sum{${labels},outcome="admitted"} 0.002500000`,
      `replica_admission_decision_seconds_count{${labels},outcome="admitted"} 3`,
      `replica_admission_decision_seconds_sum{${labels},outcome="rejected"} 0.000500000`,
      `replica_admission_decision_seconds_count{${labels},outcome="rejected"} 1`,
    ]) assert.ok(lines.includes(expected), expected);
  });
});

describe("RESP encoding", () => {
  test("encodeCommand writes an array of bulk strings with byte lengths", () => {
    assert.equal(encodeCommand(["SET", "k", "v"]), "*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$1\r\nv\r\n");
    assert.equal(encodeCommand(["EVALSHA", "abc", 2, "a", "b", 1.5]), "*6\r\n$7\r\nEVALSHA\r\n$3\r\nabc\r\n$1\r\n2\r\n$1\r\na\r\n$1\r\nb\r\n$3\r\n1.5\r\n");
    assert.equal(encodeCommand(["é"]), "*1\r\n$2\r\né\r\n");
    assert.equal(encodeCommand([]), "*0\r\n");
  });

  test("parseReply decodes each reply type and says where the next one starts", () => {
    assert.deepEqual(parseReply("+OK\r\n", 0), { value: "OK", next: 5 });
    assert.deepEqual(parseReply(":42\r\n", 0), { value: 42, next: 5 });
    assert.deepEqual(parseReply("$3\r\nfoo\r\n", 0), { value: "foo", next: 9 });
    assert.deepEqual(parseReply("$-1\r\n", 0), { value: null, next: 5 });
    assert.deepEqual(parseReply("*-1\r\n", 0), { value: null, next: 5 });
    assert.deepEqual(parseReply("*3\r\n:1\r\n$9\r\nadmitted\n\r\n*1\r\n+x\r\n", 0), { value: [1, "admitted\n", ["x"]], next: 31 });
    assert.deepEqual(parseReply("+OK\r\n:7\r\n", 5), { value: 7, next: 9 });
    const error = parseReply("-ERR no such script\r\n", 0);
    assert.ok(error && error.value instanceof Error);
    assert.equal(error.value.message, "ERR no such script");
  });

  test("parseReply waits for a complete reply and rejects an unknown type", () => {
    for (const partial of ["", "+OK", "$3\r\nfo", "$3\r\nfoo", "*2\r\n:1\r\n"]) assert.equal(parseReply(partial, 0), null, JSON.stringify(partial));
    assert.equal(parseReply("+OK\r\n", 5), null);
    assert.throws(() => parseReply("?what\r\n", 0), /unsupported RESP type byte: "\?"/);
  });
});
