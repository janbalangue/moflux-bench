import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  BURST_PRIME_AT_MS,
  BURST_PRIME_REQUEST_ID,
  BURST_REPLAY_PROTOCOL,
  BURST_SETUP_AT_MS,
  BURST_SETUP_MAX_OBSERVATION_AGE_MS,
  BURST_SETUP_MAX_WAIT_MS,
  BURST_SETUP_REQUEST_ID,
  burstSetupVerdict,
  observeBurstSetup,
  pairedClockSample,
  replayBurstTrace,
  validateBurstReplayOptions,
} from "../load/burst-replay-lib.ts";
import type { BurstAttempt, BurstReplayOptions, BurstTraceEntry } from "../load/burst-replay-lib.ts";

const EPOCH = 1_800_000_000_000;
const ENTRIES: BurstTraceEntry[] = [
  { id: "interactive-warmup-1", class: "interactive", arrivalMs: 5_000 },
  { id: "batch-prime-1", class: "batch", arrivalMs: 41_000, inputChars: 400, maxTokens: 1 },
  { id: "batch-setup-1", class: "batch", arrivalMs: 42_000 },
  { id: "batch-setup-2", class: "batch", arrivalMs: 44_000 },
  { id: "batch-setup-3", class: "batch", arrivalMs: 46_000 },
  { id: "interactive-burst-1", class: "interactive", arrivalMs: 60_000 },
  { id: "interactive-burst-2", class: "interactive", arrivalMs: 60_000 },
  { id: "interactive-steady-1", class: "interactive", arrivalMs: 61_029 },
];
const OPTIONS: BurstReplayOptions = {
  burstRecoveryProtocol: BURST_REPLAY_PROTOCOL, burstSetupReadinessUrl: "http://127.0.0.1:8123/readiness",
  traceFile: "provided", backendAvailability: true, maxAttempts: 1,
};
const prime = (endedAtMs = 41_400): BurstAttempt =>
  ({ outcome: "completed", outputTokens: 1, outputTokensReported: true, endedAtEpochMs: EPOCH + endedAtMs });
/** A usable observation whose sample began at `atMs` on the simulated clock. */
const observation = (atMs: number, extra: Record<string, unknown> = {}) => ({
  sampleStartedAtEpochMs: EPOCH + atMs, observedAtEpochMs: EPOCH + atMs + 5, receivedAtEpochMs: EPOCH + atMs + 10,
  batchInFlight: 0, batchProtectedConcurrent: 1, ...extra,
});

describe("burst-recovery-v4 constants", () => {
  test("name the protocol, its schedule and the two requests the checkpoint watches", () => {
    assert.equal(BURST_REPLAY_PROTOCOL, "burst-recovery-v4");
    assert.deepEqual([BURST_PRIME_AT_MS, BURST_SETUP_AT_MS, BURST_SETUP_MAX_WAIT_MS, BURST_SETUP_MAX_OBSERVATION_AGE_MS],
      [41_000, 42_000, 15_000, 500]);
    assert.equal(BURST_PRIME_REQUEST_ID, "moflux-bench-batch-prime-1-a1");
    assert.equal(BURST_SETUP_REQUEST_ID, "moflux-bench-batch-setup-1-a1");
  });
});

describe("validateBurstReplayOptions", () => {
  test("is off unless a burst option is given, and on for a compatible set", () => {
    assert.equal(validateBurstReplayOptions({}, { entries: ENTRIES }), false);
    assert.equal(validateBurstReplayOptions({ burstRecoveryProtocol: "", burstSetupReadinessUrl: "" }, null), false);
    assert.equal(validateBurstReplayOptions(OPTIONS, { entries: ENTRIES }), true);
  });

  test("names what an incompatible set is missing", () => {
    const rejected: [BurstReplayOptions, RegExp][] = [
      [{ burstRecoveryProtocol: "burst-recovery-v3" }, /requires --burst-recovery-protocol=burst-recovery-v4/],
      [{ burstRecoveryProtocol: "" }, /requires --burst-recovery-protocol=burst-recovery-v4/],
      [{ backendAvailability: false }, /requires --backend-availability=true, --trace-file, and --max-attempts=1/],
      [{ traceFile: "" }, /requires --backend-availability=true/],
      [{ maxAttempts: 2 }, /requires --backend-availability=true/],
      [{ burstSetupReadinessUrl: "" }, /requires a loopback HTTP --burst-setup-readiness-url/],
      [{ burstSetupReadinessUrl: undefined }, /requires a loopback HTTP --burst-setup-readiness-url/],
      [{ burstSetupReadinessUrl: "http://example.com:8123/readiness" }, /must use HTTP, a loopback IP, and an explicit port/],
      [{ burstSetupReadinessUrl: "http://127.0.0.1/readiness" }, /explicit port/],
      [{ burstSetupReadinessUrl: "http://user:secret@127.0.0.1:8123/readiness" }, /without credentials/],
      [{ burstSetupReadinessUrl: "https://127.0.0.1:8123/readiness" }, /must use HTTP/],
      [{ burstSetupReadinessUrl: "http://127.0.0.1:8123/readiness#now" }, /or a fragment/],
    ];
    for (const [change, message] of rejected) {
      assert.throws(() => validateBurstReplayOptions({ ...OPTIONS, ...change }, { entries: ENTRIES }), message, JSON.stringify(change));
    }
    assert.equal(validateBurstReplayOptions({ ...OPTIONS, burstSetupReadinessUrl: "http://[::1]:8123/readiness" }, { entries: ENTRIES }), true);
  });

  test("requires the canonical prime, setup and return entries", () => {
    const canonical = /requires the canonical prime, setup, and return trace entries/;
    assert.throws(() => validateBurstReplayOptions(OPTIONS, null), canonical);
    assert.throws(() => validateBurstReplayOptions(OPTIONS, {}), canonical);
    assert.throws(() => validateBurstReplayOptions(OPTIONS, { entries: ENTRIES.filter((e) => e.id !== "batch-prime-1") }), canonical);
    assert.throws(() => validateBurstReplayOptions(OPTIONS, { entries: [...ENTRIES, ENTRIES[1]] }), canonical, "a duplicate");
    assert.throws(() => validateBurstReplayOptions(OPTIONS, {
      entries: ENTRIES.map((e) => (e.id === "batch-setup-2" ? { ...e, arrivalMs: 44_001 } : e)),
    }), canonical);
    assert.throws(() => validateBurstReplayOptions(OPTIONS, {
      entries: ENTRIES.map((e) => (e.id === "interactive-burst-1" ? { ...e, class: "batch" as const } : e)),
    }), canonical);
    assert.throws(() => validateBurstReplayOptions(OPTIONS, {
      entries: ENTRIES.map((e) => (e.id === "batch-prime-1" ? { ...e, maxTokens: 2 } : e)),
    }), canonical);
  });
});

describe("pairedClockSample", () => {
  test("pairs a wall reading with the midpoint and span of two monotonic reads", () => {
    const monotonic = [10, 12];
    assert.deepEqual(pairedClockSample(() => EPOCH, () => monotonic.shift() ?? 0), { epochMs: EPOCH, monotonicMs: 11, readSpanMs: 2 });
    const live = pairedClockSample();
    assert.ok(Math.abs(live.epochMs - Date.now()) < 1_000);
    assert.ok(live.readSpanMs >= 0);
  });
});

describe("burstSetupVerdict", () => {
  const sentAt = EPOCH + 42_000;

  test("is ready when the last observation before the send shows the required state", () => {
    const rows = [observation(41_300, { batchInFlight: 1 }), observation(41_900)];
    const verdict = burstSetupVerdict({ observations: rows, prime: prime(), setupSentAtEpochMs: sentAt });
    assert.deepEqual(verdict, {
      ready: true, reasons: [], observation: rows[1], primeEndedAtEpochMs: EPOCH + 41_400, setupSentAtEpochMs: sentAt,
      primeEndedBeforeSetupMs: 600, observationAgeMs: 100,
    });
    assert.equal(verdict.observation, rows[1], "the deciding row is returned as it was passed in");
  });

  test("names every reason the checkpoint was missed", () => {
    const ready = [observation(41_900)];
    const missed: [object, string[]][] = [
      [{ observations: ready, setupSentAtEpochMs: sentAt }, ["prime_attempt_missing"]],
      [{ observations: ready, prime: { endedAtEpochMs: null }, setupSentAtEpochMs: sentAt }, ["prime_not_completed"]],
      [{ observations: ready, prime: { ...prime(), outcome: "failed" }, setupSentAtEpochMs: sentAt }, ["prime_not_completed_with_one_reported_token"]],
      [{ observations: ready, prime: { ...prime(), outputTokens: 2 }, setupSentAtEpochMs: sentAt }, ["prime_not_completed_with_one_reported_token"]],
      [{ observations: ready, prime: { ...prime(), outputTokensReported: false }, setupSentAtEpochMs: sentAt }, ["prime_not_completed_with_one_reported_token"]],
      [{ observations: ready, prime: prime() }, ["setup_send_missing", "no_readiness_observation_before_setup"]],
      [{ observations: [], prime: prime(), setupSentAtEpochMs: sentAt }, ["no_readiness_observation_before_setup"]],
      [{ observations: [observation(42_500)], prime: prime(), setupSentAtEpochMs: sentAt }, ["no_readiness_observation_before_setup"]],
      [{ observations: [observation(41_900, { error: "timeout" })], prime: prime(), setupSentAtEpochMs: sentAt }, ["no_readiness_observation_before_setup"]],
      [{ observations: [observation(41_450)], prime: prime(), setupSentAtEpochMs: sentAt }, ["readiness_observation_stale"]],
      [{ observations: [observation(41_900, { batchInFlight: 1 })], prime: prime(), setupSentAtEpochMs: sentAt }, ["batch_request_in_flight"]],
      [{ observations: [observation(41_900, { batchInFlight: null })], prime: prime(), setupSentAtEpochMs: sentAt }, ["batch_request_in_flight"]],
      [{ observations: [observation(41_900, { batchProtectedConcurrent: 0 })], prime: prime(), setupSentAtEpochMs: sentAt }, ["batch_protected_floor_not_one"]],
      [{ observations: ready, prime: prime(49_200), setupSentAtEpochMs: sentAt },
        ["prime_completed_after_setup_send", "readiness_observed_before_prime_completed"]],
    ];
    for (const [input, reasons] of missed) {
      const verdict = burstSetupVerdict(input);
      assert.deepEqual(verdict.reasons, reasons, JSON.stringify(input));
      assert.equal(verdict.ready, false);
    }
    assert.equal(burstSetupVerdict({ observations: ready, prime: prime(49_200), setupSentAtEpochMs: sentAt }).primeEndedBeforeSetupMs, -7_200);
  });

  test("the 500 ms observation age is inclusive", () => {
    const at = (ageMs: number) => burstSetupVerdict({ observations: [observation(42_000 - ageMs)], prime: prime(41_000), setupSentAtEpochMs: sentAt });
    assert.equal(at(500).ready, true);
    assert.equal(at(500).observationAgeMs, 500);
    assert.deepEqual(at(501).reasons, ["readiness_observation_stale"]);
  });

  test("skips rows that are not usable observations", () => {
    const rows: unknown[] = [null, "row", 7, { sampleStartedAtEpochMs: "soon" },
      { ...observation(41_800), observedAtEpochMs: EPOCH + 41_700 }, observation(41_900, { batchProtectedConcurrent: 0 })];
    const verdict = burstSetupVerdict({ observations: rows, prime: prime(), setupSentAtEpochMs: sentAt });
    assert.deepEqual(verdict.reasons, ["batch_protected_floor_not_one"]);
    assert.equal(verdict.observation, rows[5]);
  });

  test("accepts anything read back from a file, and rejects null", () => {
    for (const input of [undefined, {}, { observations: "rows" }, { observations: null }, 7, "verdict"]) {
      assert.equal(burstSetupVerdict(input).ready, false, JSON.stringify(input));
    }
    assert.deepEqual(burstSetupVerdict().reasons, ["prime_attempt_missing", "setup_send_missing", "no_readiness_observation_before_setup"]);
    assert.deepEqual(burstSetupVerdict({ prime: 5, setupSentAtEpochMs: sentAt }).reasons,
      ["prime_not_completed", "no_readiness_observation_before_setup"]);
    assert.throws(() => burstSetupVerdict(null), TypeError);
  });
});

/** A simulated clock: sleeping and reading readiness advance it. */
function clock() {
  let now = 0;
  return {
    get now() { return now; },
    advance(ms: number) { now += ms; },
    set(ms: number) { now = Math.max(now, ms); },
    offsetMs: () => now,
    epochMs: () => EPOCH + now,
    sleep: async (ms: number) => { now += ms; },
  };
}

describe("observeBurstSetup", () => {
  async function checkpoint({ primeEndsAtMs = 41_400, setupSentAtMs = 42_000, latencyMs = 10, failReads = false, neverSent = false } = {}) {
    const time = clock();
    const reads: number[] = [];
    const result = await observeBurstSetup({
      offsetMs: time.offsetMs, epochMs: time.epochMs, sleep: time.sleep,
      getPrimeAttempt: () => (time.now >= primeEndsAtMs ? prime(primeEndsAtMs) : { endedAtEpochMs: null }),
      getSetupAttempt: () => (!neverSent && time.now >= setupSentAtMs ? { sentAtEpochMs: EPOCH + setupSentAtMs } : undefined),
      readReadiness: async (timeoutMs) => {
        reads.push(time.now);
        assert.equal(timeoutMs, 250);
        const sampleStartedAtEpochMs = EPOCH + time.now + 1;
        time.advance(latencyMs);
        if (failReads) throw new Error("readiness HTTP 503");
        return { sampleStartedAtEpochMs, observedAtEpochMs: EPOCH + time.now - 1,
          batchInFlight: time.now >= primeEndsAtMs + latencyMs ? 0 : 1, batchProtectedConcurrent: 1 };
      },
    });
    return { result, reads, now: time.now };
  }

  test("polls from the prime's send until setup request 1 is sent, then decides at once", async () => {
    const { result, reads, now } = await checkpoint();
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.status, "ready");
    assert.deepEqual(result.reasons, []);
    assert.equal(reads[0], 41_000, "observation begins with the prime, never earlier");
    assert.ok(now < 42_100);
    assert.equal(result.setupSentAtEpochMs, EPOCH + 42_000);
    assert.equal(result.primeEndedAtEpochMs, EPOCH + 41_400);
    assert.equal(result.decidedAtMs, now);
    assert.equal(result.decidedAtEpochMs, EPOCH + now);
    assert.equal(result.observations.length, reads.length);
    assert.equal(result.observations[0].batchInFlight, 1, "earlier observations are retained, not selected");
    assert.ok(result.observation && result.observation.receivedAtEpochMs <= EPOCH + 42_000);
    assert.equal(result.observation, result.observations.findLast((row) => row.receivedAtEpochMs <= EPOCH + 42_000));
  });

  test("a slow prime or failing reads miss the checkpoint, with every poll retained", async () => {
    const slow = await checkpoint({ primeEndsAtMs: 49_200 });
    assert.equal(slow.result.status, "missed");
    assert.deepEqual(slow.result.reasons, ["prime_not_completed", "batch_request_in_flight"]);
    const failing = await checkpoint({ failReads: true });
    assert.deepEqual(failing.result.reasons, ["no_readiness_observation_before_setup"]);
    assert.ok(failing.result.observations.length > 0);
    assert.deepEqual(failing.result.observations[0], {
      atMs: 41_000, requestedAtEpochMs: EPOCH + 41_000, receivedAtEpochMs: EPOCH + 41_010, sampleStartedAtEpochMs: null,
      observedAtEpochMs: null, batchInFlight: null, batchProtectedConcurrent: null, error: "readiness HTTP 503",
    });
    assert.equal(failing.result.observation, null);
  });

  test("gives up one second after the planned send when setup request 1 never goes out", async () => {
    const { result, now } = await checkpoint({ neverSent: true });
    assert.equal(result.status, "missed");
    assert.deepEqual(result.reasons, ["setup_send_missing", "no_readiness_observation_before_setup"]);
    assert.equal(result.setupSentAtEpochMs, null);
    assert.ok(now >= 43_000 && now <= 43_300);
  });

  test("a non-Error rejection is recorded as text", async () => {
    const time = clock();
    const result = await observeBurstSetup({
      offsetMs: time.offsetMs, epochMs: time.epochMs, sleep: time.sleep,
      getPrimeAttempt: () => undefined,
      getSetupAttempt: () => (time.now >= 41_200 ? { sentAtEpochMs: EPOCH + 41_200 } : null),
      readReadiness: async () => { time.advance(10); throw "readiness unreachable"; },
    });
    assert.equal(result.observations[0].error, "readiness unreachable");
    assert.deepEqual(result.reasons, ["prime_attempt_missing", "no_readiness_observation_before_setup"]);
  });
});

describe("replayBurstTrace", () => {
  interface BarrierOptions {
    primeCompletedMs?: number;
    attempt?: BurstAttempt;
    readinessAtMs?: number;
    requestLatencyMs?: number;
    missingPrime?: boolean;
    /** Replaces the default readiness answer. */
    read?: ((now: number) => unknown) | null;
  }

  async function barrier({ primeCompletedMs = 41_400, attempt = prime(primeCompletedMs), readinessAtMs = 42_000, requestLatencyMs = 0,
    missingPrime = false, read = null }: BarrierOptions = {}) {
    const time = clock();
    const sent: { id: string; arrivalMs: number; baseArrivalMs?: number }[] = [];
    const timeouts: number[] = [];
    const result = await replayBurstTrace({
      entries: ENTRIES,
      scheduleEntry: async (entry) => { time.set(entry.arrivalMs); sent.push(entry); },
      offsetMs: time.offsetMs, epochMs: time.epochMs, sleep: time.sleep,
      getPrimeAttempt: () => (missingPrime ? null : time.now >= primeCompletedMs ? attempt : { endedAtEpochMs: null }),
      readReadiness: async (timeoutMs) => {
        timeouts.push(timeoutMs);
        time.advance(requestLatencyMs);
        if (read) return read(time.now);
        return { ready: time.now >= readinessAtMs, observedAtEpochMs: EPOCH + time.now };
      },
    });
    return { result, sent, timeouts, now: time.now };
  }

  test("releases the rest of the trace unshifted when the floor is ready on time", async () => {
    const { result, sent } = await barrier();
    assert.deepEqual(result, { status: "ready", shiftMs: 0, readyAtEpochMs: EPOCH + 42_000, primeCompletedAtEpochMs: EPOCH + 41_400,
      readiness: { ready: true, observedAtEpochMs: EPOCH + 42_000 }, maxWaitMs: 15_000 });
    assert.deepEqual(sent.map((e) => e.arrivalMs), ENTRIES.map((e) => e.arrivalMs));
  });

  test("a slow prime shifts every later arrival by one common offset", async () => {
    const { result, sent } = await barrier({ primeCompletedMs: 49_200, readinessAtMs: 49_400 });
    assert.equal(result.status, "ready");
    assert.equal(result.status === "ready" && result.shiftMs, 7_400);
    assert.deepEqual(sent.map((e) => [e.id, e.arrivalMs, e.baseArrivalMs]), [
      ["interactive-warmup-1", 5_000, undefined],
      ["batch-prime-1", 41_000, undefined],
      ["batch-setup-1", 49_400, 42_000],
      ["batch-setup-2", 51_400, 44_000],
      ["batch-setup-3", 53_400, 46_000],
      ["interactive-burst-1", 67_400, 60_000],
      ["interactive-burst-2", 67_400, 60_000],
      ["interactive-steady-1", 68_429, 61_029],
    ]);
  });

  test("never releases the later arrivals when the barrier fails", async () => {
    const failures: [BarrierOptions, string][] = [
      [{ missingPrime: true }, "prime_attempt_missing"],
      [{ attempt: { ...prime(), outcome: "failed" } }, "prime_not_successfully_completed_with_one_reported_token"],
      [{ attempt: { ...prime(), outputTokens: 2 } }, "prime_not_successfully_completed_with_one_reported_token"],
      [{ attempt: { ...prime(), outputTokensReported: false } }, "prime_not_successfully_completed_with_one_reported_token"],
      [{ primeCompletedMs: Number.POSITIVE_INFINITY }, "prime_completion_timeout"],
      [{ readinessAtMs: Number.POSITIVE_INFINITY }, "readiness_timeout"],
      [{ read: () => { throw new Error("readiness unavailable"); } }, "readiness_timeout"],
      [{ read: () => ({ ready: true }) }, "readiness_timeout"],
    ];
    for (const [options, reason] of failures) {
      const { result, sent, now } = await barrier(options);
      assert.equal(result.status, "failed", reason);
      assert.equal(result.status === "failed" && result.reason, reason);
      assert.equal(result.maxWaitMs, 15_000);
      assert.deepEqual(sent.map((e) => e.id), ["interactive-warmup-1", "batch-prime-1"]);
      assert.ok(now <= 57_000);
    }
  });

  test("a readiness answer that arrives after the bound is kept as evidence and releases nothing", async () => {
    const { result, sent, timeouts } = await barrier({ requestLatencyMs: 1_000, readinessAtMs: 56_800 });
    assert.equal(result.status, "failed");
    assert.equal(result.status === "failed" && result.reason, "readiness_timeout");
    const readiness = result.readiness;
    assert.ok(typeof readiness === "object" && readiness !== null && "ready" in readiness && "observedAtEpochMs" in readiness);
    assert.equal(readiness.ready, true, "the late answer said ready");
    assert.ok(typeof readiness.observedAtEpochMs === "number" && readiness.observedAtEpochMs >= EPOCH + 57_000, "and it arrived after the bound");
    assert.equal(sent.length, 2);
    assert.ok(timeouts.every((timeoutMs) => timeoutMs <= 1_000));
  });

  test("records why the last readiness read failed", async () => {
    const { result } = await barrier({ read: () => { throw "connection refused"; } });
    assert.equal(result.status === "failed" && result.readinessError, "connection refused");
    assert.equal(result.status === "failed" && result.failedAtEpochMs >= EPOCH + 57_000, true);
    assert.equal(result.status === "failed" && result.waitedMs >= 15_000, true);
  });
});
