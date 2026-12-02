import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DEFAULT_CONTROL_ARM_NAMES,
  dividedStaticCap,
  partitionStaticCap,
  resolveControlArmNames,
} from "../demo/control-arm-lib.ts";
import { bootstrapCapacityGroup, findFreshDemandReport } from "../demo/demand-bootstrap-lib.ts";
import {
  OPENAI_API_CHAT_COMPLETIONS,
  OPENAI_API_RESPONSES,
  OPENAI_API_VALUES,
  buildOpenAIRequestBody,
  normalizeOpenAIApi,
  observeOpenAIStreamEvent,
  openAIPath,
} from "../demo/openai-api-lib.ts";
import { versionAtLeast, versionTuple } from "../demo/version-lib.ts";
import { dig } from "../load/json-lib.ts";
import { correlateReturnEvidence, summarizeBorrowAccounting } from "../demo/vllm-reporting-lib.ts";

describe("versionTuple", () => {
  test("reads the leading major.minor.patch", () => {
    assert.deepEqual(versionTuple("1.2.3"), [1, 2, 3]);
    assert.deepEqual(versionTuple("0.35.0-rc1"), [0, 35, 0]);
    assert.deepEqual(versionTuple(" 1.2.3 "), [1, 2, 3]);
    assert.deepEqual(versionTuple("10.20.30.40"), [10, 20, 30]);
    assert.deepEqual(versionTuple({ toString: () => "4.5.6" }), [4, 5, 6]);
  });

  test("anything else is not a version", () => {
    for (const value of ["v1.2.3", "", null, undefined, 123, "1.2"]) assert.equal(versionTuple(value), null);
  });
});

describe("versionAtLeast", () => {
  test("compares major, then minor, then patch", () => {
    assert.equal(versionAtLeast("1.2.3", [1, 2, 3]), true);
    assert.equal(versionAtLeast("1.2.3", [1, 2, 4]), false);
    assert.equal(versionAtLeast("1.3.0", [1, 2, 9]), true);
    assert.equal(versionAtLeast("2.0.0", [1, 9, 9]), true);
    assert.equal(versionAtLeast("0.9.9", [1, 0, 0]), false);
    assert.equal(versionAtLeast("0.35.0-rc1", [0, 35, 0]), true);
  });

  test("an unknown runtime is never credited with a capability", () => {
    assert.equal(versionAtLeast("nope", [0, 0, 0]), false);
    assert.equal(versionAtLeast(null, [0, 0, 0]), false);
  });
});

describe("resolveControlArmNames", () => {
  const available = ["static-cap", "redis", "static-partition"];

  test("all means the two buy-versus-build arms, not the partition control", () => {
    assert.deepEqual(DEFAULT_CONTROL_ARM_NAMES, ["static-cap", "redis"]);
    assert.ok(Object.isFrozen(DEFAULT_CONTROL_ARM_NAMES));
    assert.deepEqual(resolveControlArmNames("all", available), ["static-cap", "redis"]);
    assert.deepEqual(resolveControlArmNames(" all ", available), ["static-cap", "redis"]);
    assert.notEqual(resolveControlArmNames("all", available), DEFAULT_CONTROL_ARM_NAMES);
  });

  test("an empty value selects no arm", () => {
    for (const raw of ["", "  ", null, undefined]) assert.deepEqual(resolveControlArmNames(raw, available), []);
  });

  test("a list keeps its order and drops empty entries", () => {
    assert.deepEqual(resolveControlArmNames("redis", available), ["redis"]);
    assert.deepEqual(resolveControlArmNames("redis, static-cap", available), ["redis", "static-cap"]);
    assert.deepEqual(resolveControlArmNames("static-partition,,redis,", available), ["static-partition", "redis"]);
    assert.deepEqual(resolveControlArmNames("redis,redis", available), ["redis", "redis"]);
  });

  test("a name the caller cannot run is refused", () => {
    const refusal = (name: string) => ({
      message: `unsupported --control-arms entry "${name}"; expected static-cap, redis, static-partition or all`,
    });
    assert.throws(() => resolveControlArmNames("static-capp", available), refusal("static-capp"));
    assert.throws(() => resolveControlArmNames("ALL", available), refusal("ALL"));
    assert.throws(() => resolveControlArmNames(5, available), refusal("5"));
    assert.throws(() => resolveControlArmNames("all", ["redis"]), {
      message: 'unsupported --control-arms entry "static-cap"; expected redis or all',
    });
  });
});

describe("dividedStaticCap", () => {
  test("gives every replica the same whole share", () => {
    assert.equal(dividedStaticCap({ envelope: 32, replicaCount: 4 }), 8);
    assert.equal(dividedStaticCap({ envelope: 31, replicaCount: 4 }), 7);
    assert.equal(dividedStaticCap({ envelope: 28, replicaCount: 4 }), 7);
    assert.equal(dividedStaticCap({ envelope: 4, replicaCount: 4 }), 1);
    assert.equal(dividedStaticCap({ envelope: 1, replicaCount: 1 }), 1);
  });

  test("refuses a missing or non-integer topology value", () => {
    assert.throws(() => dividedStaticCap({ envelope: 32 }), { message: "Arm 2 requires a positive integer replica count; got undefined" });
    assert.throws(() => dividedStaticCap({ replicaCount: 4 }), { message: "Arm 2 requires a positive integer envelope; got undefined" });
    assert.throws(() => dividedStaticCap({ envelope: NaN, replicaCount: 4 }), { message: "Arm 2 requires a positive integer envelope; got NaN" });
    assert.throws(() => dividedStaticCap({ envelope: 32.5, replicaCount: 4 }), { message: "Arm 2 requires a positive integer envelope; got 32.5" });
    assert.throws(() => dividedStaticCap({ envelope: 0, replicaCount: 4 }), { message: "Arm 2 requires a positive integer envelope; got 0" });
    assert.throws(() => dividedStaticCap({ envelope: -4, replicaCount: 2 }), { message: "Arm 2 requires a positive integer envelope; got -4" });
    assert.throws(() => dividedStaticCap({ envelope: 2 ** 53, replicaCount: 2 }), { message: "Arm 2 requires a positive integer envelope; got 9007199254740992" });
    assert.throws(() => dividedStaticCap({ envelope: 32, replicaCount: 0 }), { message: "Arm 2 requires a positive integer replica count; got 0" });
    assert.throws(() => dividedStaticCap({ envelope: 4, replicaCount: -2 }), { message: "Arm 2 requires a positive integer replica count; got -2" });
  });

  test("refuses a split that leaves a replica with no slot", () => {
    assert.throws(() => dividedStaticCap({ envelope: 3, replicaCount: 4 }), {
      message: "Arm 2 cannot divide envelope 3 across 4 replicas: the resulting local cap would be zero",
    });
  });
});

describe("partitionStaticCap", () => {
  test("hands the remainder to the earlier replicas so the sum is exact", () => {
    assert.deepEqual(partitionStaticCap({ envelope: 32, replicaCount: 4 }), [8, 8, 8, 8]);
    assert.deepEqual(partitionStaticCap({ envelope: 31, replicaCount: 4 }), [8, 8, 8, 7]);
    assert.deepEqual(partitionStaticCap({ envelope: 28, replicaCount: 4 }), [7, 7, 7, 7]);
    assert.deepEqual(partitionStaticCap({ envelope: 4, replicaCount: 4 }), [1, 1, 1, 1]);
    assert.deepEqual(partitionStaticCap({ envelope: 1, replicaCount: 1 }), [1]);
  });

  test("refuses a missing value or a replica without a share", () => {
    assert.throws(() => partitionStaticCap({ envelope: 32 }), { message: "static partition requires a positive integer replica count; got undefined" });
    assert.throws(() => partitionStaticCap({ replicaCount: 4 }), { message: "static partition requires a positive integer envelope; got undefined" });
    assert.throws(() => partitionStaticCap({ envelope: 32.5, replicaCount: 4 }), { message: "static partition requires a positive integer envelope; got 32.5" });
    assert.throws(() => partitionStaticCap({ envelope: 32, replicaCount: 0 }), { message: "static partition requires a positive integer replica count; got 0" });
    assert.throws(() => partitionStaticCap({ envelope: 3, replicaCount: 4 }), { message: "cannot give 4 replicas a usable share of envelope 3" });
  });
});

describe("bootstrapCapacityGroup", () => {
  const live = Object.freeze({
    name: "adaptive-28-4",
    globalMaxConcurrent: 32,
    globalTokenBudget: 64_000,
    demandPolicy: Object.freeze({ enabled: true, reportStaleAfterMs: 6_000, idleAfterMs: 3_000, maxStarvationMs: 5_000 }),
    members: Object.freeze([
      Object.freeze({ pool: "sim-interactive", guaranteedMaxConcurrent: 28, headroomLending: Object.freeze({ minConcurrentHeadroom: 4 }) }),
      Object.freeze({ pool: "sim-batch", guaranteedMaxConcurrent: 4 }),
      null,
      "text",
      7,
    ]),
  });

  test("copies the group with lending switched off", () => {
    const bootstrap = bootstrapCapacityGroup(live);
    assert.notEqual(bootstrap, live);
    assert.deepEqual(bootstrap, {
      name: "adaptive-28-4",
      globalMaxConcurrent: 32,
      globalTokenBudget: 64_000,
      demandPolicy: { enabled: false, reportStaleAfterMs: 6_000, idleAfterMs: 3_000, maxStarvationMs: 5_000 },
      members: [{ pool: "sim-interactive", guaranteedMaxConcurrent: 28 }, { pool: "sim-batch", guaranteedMaxConcurrent: 4 }, null, "text", 7],
    });
    assert.deepEqual(
      [Object.isFrozen(bootstrap), Object.isFrozen(bootstrap.members), Object.isFrozen(bootstrap.demandPolicy), Object.isFrozen(bootstrap.members[0])],
      [true, true, true, true],
    );
  });

  test("keeps members that had no headroom lending, and leaves the live group alone", () => {
    const bootstrap = bootstrapCapacityGroup(live);
    assert.deepEqual(bootstrap.members.map((member, index) => member === live.members[index]), [false, true, true, true, true]);
    assert.equal(live.demandPolicy.enabled, true);
    assert.deepEqual(live.members[0], { pool: "sim-interactive", guaranteedMaxConcurrent: 28, headroomLending: { minConcurrentHeadroom: 4 } });
  });

  test("a group with no demand policy, or no group, is returned as it is", () => {
    const noPolicy = { name: "x", members: [] };
    const nullPolicy = { name: "x", demandPolicy: null };
    assert.equal(bootstrapCapacityGroup(null), null);
    assert.equal(bootstrapCapacityGroup(undefined), undefined);
    assert.equal(bootstrapCapacityGroup(noPolicy), noPolicy);
    assert.equal(bootstrapCapacityGroup(nullPolicy), nullPolicy);
  });

  test("members that are not a list pass through, and absent members stay absent", () => {
    const bare = bootstrapCapacityGroup({ demandPolicy: {} });
    assert.deepEqual(bare, { demandPolicy: { enabled: false } });
    assert.equal("members" in bare, false);
    assert.deepEqual(bootstrapCapacityGroup({ demandPolicy: { enabled: true }, members: "text" }), { demandPolicy: { enabled: false }, members: "text" });
    assert.deepEqual(bootstrapCapacityGroup({ demandPolicy: { enabled: true }, members: null }), { demandPolicy: { enabled: false }, members: null });
    assert.deepEqual(bootstrapCapacityGroup({ demandPolicy: { enabled: true }, members: [] }), { demandPolicy: { enabled: false }, members: [] });
  });
});

describe("findFreshDemandReport", () => {
  const startedAt = Date.parse("2026-08-10T22:00:00.000Z");
  const reports: ({ pool: string; hasDemand: boolean; receivedAt?: string | null } | null)[] = [
    { pool: "sim-interactive", hasDemand: true, receivedAt: "2026-08-10T21:59:59.999Z" },
    { pool: "sim-interactive", hasDemand: false, receivedAt: "2026-08-10T22:00:01.000Z" },
    null,
    { pool: "sim-batch", hasDemand: true, receivedAt: "2026-08-10T22:00:02.000Z" },
    { pool: "sim-interactive", hasDemand: true, receivedAt: null },
    { pool: "sim-interactive", hasDemand: true },
    { pool: "sim-interactive", hasDemand: true, receivedAt: "2026-08-10T22:00:03.000Z" },
  ];

  test("finds the first report with demand received since the run started", () => {
    assert.equal(findFreshDemandReport(reports, { pool: "sim-interactive", sinceMs: startedAt }), reports[6]);
    assert.equal(findFreshDemandReport(reports, { pool: "sim-batch", sinceMs: startedAt }), reports[3]);
    assert.equal(findFreshDemandReport(reports, { pool: "sim-interactive", sinceMs: 0 }), reports[0]);
  });

  test("stale demand, no demand and a missing receipt time do not count", () => {
    assert.equal(findFreshDemandReport(reports.slice(0, 6), { pool: "sim-interactive", sinceMs: startedAt }), null);
    assert.equal(findFreshDemandReport([], { pool: "sim-interactive", sinceMs: startedAt }), null);
  });

  test("an incomplete question has no answer", () => {
    assert.equal(findFreshDemandReport(reports, { pool: "sim-interactive" }), null);
    assert.equal(findFreshDemandReport(reports, { sinceMs: startedAt }), null);
    assert.equal(findFreshDemandReport(reports, { pool: "sim-interactive", sinceMs: NaN }), null);
    assert.equal(findFreshDemandReport(reports, { pool: "sim-interactive", sinceMs: -Infinity }), null);
    assert.equal(findFreshDemandReport(reports), null);
  });

  test("reads a reply of unknown shape", () => {
    const query = { pool: "p", sinceMs: startedAt };
    const reply: unknown = JSON.parse('{"demand":[5,"text",[],{"pool":"p","hasDemand":"true","receivedAt":"2026-08-10T22:00:03Z"},{"pool":"p","hasDemand":true,"receivedAt":"2026-08-10T22:00:03Z"}]}');
    assert.deepEqual(findFreshDemandReport(dig(reply, "demand"), query), { pool: "p", hasDemand: true, receivedAt: "2026-08-10T22:00:03Z" });
    assert.equal(findFreshDemandReport(null, query), null);
    assert.equal(findFreshDemandReport("text", query), null);
    assert.equal(findFreshDemandReport({ length: 1, 0: reports[6] }, query), null);
    // The receipt time is parsed as a date string, whatever its type.
    assert.deepEqual(findFreshDemandReport([{ pool: "p", hasDemand: true, receivedAt: 2027 }], query), { pool: "p", hasDemand: true, receivedAt: 2027 });
    assert.equal(findFreshDemandReport([{ pool: "p", hasDemand: true, receivedAt: 1786485603000 }], query), null);
  });
});

describe("summarizeBorrowAccounting", () => {
  const workload = { batchStartMs: 25_000, interactiveResumeStartMs: 60_000 };
  const unknown = { completed: null, goodputRps: null };

  test("counts borrow-phase arrivals and borrow-phase completions separately", () => {
    const report = summarizeBorrowAccounting({ classes: { batch: { phaseSamples: [
      { arrivalMs: 24_000, completedAtMs: 25_000 },
      { arrivalMs: 25_000, completedAtMs: 59_999 },
      { arrivalMs: 59_999, completedAtMs: 70_000 },
      { arrivalMs: 30_000, completedAtMs: 60_000 },
      { arrivalMs: 60_000, completedAtMs: 80_000 },
    ] } } }, workload);
    assert.deepEqual(report, {
      fromMs: 25_000,
      toMs: 60_000,
      arrivalCohort: { completed: 3, goodputRps: 0.086 },
      completionWindow: { completed: 2, goodputRps: 0.057 },
      note: "Arrival cohort counts eventual successful completions of borrow-phase arrivals; completion window counts successful completions timestamped inside that phase. Neither counts rejected or censored work as completed. Missing timestamps yield unknown values.",
    });
  });

  test("a summary without samples is unknown, and one with none completed is zero", () => {
    for (const loadgen of [{}, null, undefined, { classes: null }, { classes: { batch: null } }, { classes: { batch: {} } }, { classes: { batch: { phaseSamples: null } } }]) {
      const report = summarizeBorrowAccounting(loadgen, workload);
      assert.deepEqual([report.arrivalCohort, report.completionWindow], [unknown, unknown]);
    }
    const empty = summarizeBorrowAccounting({ classes: { batch: { phaseSamples: [] } } }, workload);
    assert.deepEqual([empty.arrivalCohort, empty.completionWindow], [{ completed: 0, goodputRps: 0 }, { completed: 0, goodputRps: 0 }]);
  });

  test("one missing timestamp makes only that count unknown", () => {
    const report = summarizeBorrowAccounting({ classes: { batch: { phaseSamples: [{ arrivalMs: 30_000, completedAtMs: null }] } } }, workload);
    assert.deepEqual(report.arrivalCohort, { completed: 1, goodputRps: 0.029 });
    assert.deepEqual(report.completionWindow, unknown);
    const noArrival = summarizeBorrowAccounting({ classes: { batch: { phaseSamples: [{ completedAtMs: 45_000 }] } } }, workload);
    assert.deepEqual(noArrival.arrivalCohort, unknown);
    assert.deepEqual(noArrival.completionWindow, { completed: 1, goodputRps: 0.029 });
  });

  test("a phase with no length has a count but no rate", () => {
    const samples = { classes: { batch: { phaseSamples: [{ arrivalMs: 30_000, completedAtMs: 40_000 }] } } };
    for (const phase of [{ batchStartMs: 60_000, interactiveResumeStartMs: 25_000 }, { batchStartMs: 25_000, interactiveResumeStartMs: 25_000 }]) {
      const report = summarizeBorrowAccounting(samples, phase);
      assert.deepEqual([report.arrivalCohort, report.completionWindow], [{ completed: 0, goodputRps: null }, { completed: 0, goodputRps: null }]);
    }
  });
});

describe("correlateReturnEvidence", () => {
  const sample = (atMs: number, waiting: number | null) => ({ atMs, snapshot: { gauges: { waiting, running: 3, kvCacheUsage: 0.9 } } });
  const samples = [sample(60_000, null), sample(61_000, 0), sample(62_000, 2), sample(63_000, 0)];

  test("pairs each anchor with the first sample at or after it", () => {
    const correlation = correlateReturnEvidence(
      samples,
      [{ offsetMs: 62_500, classes: { batch: { inFlight: 2, borrowedConcurrent: 1 } } }],
      { benchmarkMarkedActiveAtMs: 61_500, floorRestoredAtMs: 62_500 },
    );
    assert.deepEqual(correlation, {
      observedDemandReturn: {
        atMs: 61_500,
        engine: { sampledAtMs: 62_000, sampleLagMs: 500, running: 3, waiting: 2, kvCacheUsage: 0.9 },
        admission: { sampledAtMs: 62_500, sampleLagMs: 1_000, batchInFlight: 2, batchBorrowedConcurrent: 1, interactiveProtectedConcurrent: null },
      },
      grantFloorRestored: {
        atMs: 62_500,
        engine: { sampledAtMs: 63_000, sampleLagMs: 500, running: 3, waiting: 0, kvCacheUsage: 0.9 },
        admission: { sampledAtMs: 62_500, sampleLagMs: 0, batchInFlight: 2, batchBorrowedConcurrent: 1, interactiveProtectedConcurrent: null },
      },
      note: "Offsets share the arm sampler origin. Each snapshot is the first sample at or after its anchor; inspect sample lag. Borrowed occupancy is admission-side only. Engine gauges are aggregate and cannot establish batch KV residency, interactive queue time, or physical reclamation. Missing anchors or samples remain unknown.",
    });
  });

  test("sorts the samples it is given and reads gauges that are there", () => {
    const correlation = correlateReturnEvidence(
      [...samples].reverse(),
      [{ offsetMs: 70_000 }, { offsetMs: 61_000, classes: { batch: {}, interactive: { limits: { protectedConcurrent: 4 } } } }],
      { benchmarkMarkedActiveAtMs: 60_500, floorRestoredAtMs: null },
    );
    assert.deepEqual(correlation.observedDemandReturn, {
      atMs: 60_500,
      engine: { sampledAtMs: 61_000, sampleLagMs: 500, running: 3, waiting: 0, kvCacheUsage: 0.9 },
      admission: { sampledAtMs: 61_000, sampleLagMs: 500, batchInFlight: null, batchBorrowedConcurrent: null, interactiveProtectedConcurrent: 4 },
    });
    assert.equal(correlation.grantFloorRestored, null);
  });

  test("a missing anchor or sample stays unknown", () => {
    assert.equal(correlateReturnEvidence(samples, [], {}).observedDemandReturn, null);
    assert.deepEqual(correlateReturnEvidence([], [], { benchmarkMarkedActiveAtMs: 60_000 }).observedDemandReturn, { atMs: 60_000, engine: null, admission: null });
    assert.deepEqual(correlateReturnEvidence(samples, [], { benchmarkMarkedActiveAtMs: 99_000 }).observedDemandReturn, { atMs: 99_000, engine: null, admission: null });
    const nothing = correlateReturnEvidence();
    assert.deepEqual([nothing.observedDemandReturn, nothing.grantFloorRestored], [null, null]);
    assert.deepEqual(correlateReturnEvidence(undefined, undefined, undefined).observedDemandReturn, null);
    assert.equal(correlateReturnEvidence([{ atMs: 61_000, snapshot: null }], [], { floorRestoredAtMs: 60_000 }).grantFloorRestored?.engine?.running, null);
  });
});

describe("normalizeOpenAIApi", () => {
  const refusal = { message: "--openai-api must be one of: responses, chat-completions" };

  test("accepts each endpoint's spellings", () => {
    assert.deepEqual([OPENAI_API_RESPONSES, OPENAI_API_CHAT_COMPLETIONS], ["responses", "chat-completions"]);
    assert.deepEqual(OPENAI_API_VALUES, ["responses", "chat-completions"]);
    assert.ok(Object.isFrozen(OPENAI_API_VALUES));
    for (const value of ["responses", "response", " Responses "]) assert.equal(normalizeOpenAIApi(value), "responses");
    for (const value of ["chat-completions", "chat_completions", "CHAT", "completions"]) assert.equal(normalizeOpenAIApi(value), "chat-completions");
  });

  test("falls back when no value is given, and refuses anything else", () => {
    assert.equal(normalizeOpenAIApi(undefined), "responses");
    assert.equal(normalizeOpenAIApi(null), "responses");
    assert.equal(normalizeOpenAIApi(undefined, "chat"), "chat-completions");
    assert.equal(normalizeOpenAIApi("responses", "chat"), "responses");
    for (const value of ["", "other", 5, {}]) assert.throws(() => normalizeOpenAIApi(value), refusal);
    assert.throws(() => normalizeOpenAIApi(null, "nope"), refusal);
    assert.throws(() => normalizeOpenAIApi(undefined, null), refusal);
  });

  test("names each endpoint's path", () => {
    assert.equal(openAIPath("responses"), "/v1/responses");
    assert.equal(openAIPath("chat"), "/v1/chat/completions");
    assert.equal(openAIPath(undefined), "/v1/responses");
    assert.throws(() => openAIPath("bad"), refusal);
  });
});

describe("buildOpenAIRequestBody", () => {
  const request = { model: "m", prompt: "p", maxOutputTokens: 9 };

  test("a Responses request", () => {
    const body = buildOpenAIRequestBody({ api: "responses", ...request });
    assert.deepEqual(body, { model: "m", input: "p", stream: true, max_output_tokens: 9, reasoning: { effort: "none" } });
    assert.deepEqual(Object.keys(body), ["model", "input", "stream", "max_output_tokens", "reasoning"]);
    assert.equal(buildOpenAIRequestBody({ api: "responses", ...request, stream: false }).stream, false);
  });

  test("a Chat Completions request asks for usage only when it streams", () => {
    const streamed = buildOpenAIRequestBody({ api: "chat", ...request });
    assert.deepEqual(streamed, {
      model: "m", messages: [{ role: "user", content: "p" }], stream: true, stream_options: { include_usage: true },
      max_completion_tokens: 9, reasoning_effort: "none",
    });
    assert.deepEqual(Object.keys(streamed), ["model", "messages", "stream", "stream_options", "max_completion_tokens", "reasoning_effort"]);
    const whole = buildOpenAIRequestBody({ api: "chat", ...request, stream: false });
    assert.deepEqual(whole, { model: "m", messages: [{ role: "user", content: "p" }], stream: false, max_completion_tokens: 9, reasoning_effort: "none" });
    assert.deepEqual(Object.keys(whole), ["model", "messages", "stream", "max_completion_tokens", "reasoning_effort"]);
  });

  test("an unknown endpoint is refused", () => {
    assert.throws(() => buildOpenAIRequestBody({ api: "bad", ...request }), { message: "--openai-api must be one of: responses, chat-completions" });
  });
});

describe("observeOpenAIStreamEvent", () => {
  const nothing = { text: "", usage: null };

  test("a Responses event contributes its text delta or its usage", () => {
    const observe = (event: unknown) => observeOpenAIStreamEvent(event, "responses");
    assert.deepEqual(observe({ type: "response.output_text.delta", delta: "hi" }), { text: "hi", usage: null });
    assert.deepEqual(observe({ type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 20 } } }), { text: "", usage: { input: 10, output: 20 } });
    assert.deepEqual(observe({ usage: { input_tokens: "10", output_tokens: "20" } }), { text: "", usage: { input: 10, output: 20 } });
    assert.deepEqual(observe({ response: "text", usage: { input_tokens: 1, output_tokens: 2 } }), { text: "", usage: { input: 1, output: 2 } });
    assert.deepEqual(observe({ usage: { input_tokens: null, output_tokens: null } }), { text: "", usage: { input: 0, output: 0 } });
  });

  test("a Responses event of any other shape contributes nothing", () => {
    for (const event of [
      null, undefined, "text", 5, [], {}, true,
      { type: "response.output_text.delta", delta: 5 }, { type: "other", delta: "hi" },
      { usage: { input_tokens: 10 } }, { usage: "text" }, { usage: null, response: { usage: null } },
      { response: { usage: 0 }, usage: { input_tokens: 1, output_tokens: 2 } }, { response: { usage: [3, 4] } },
      { choices: [{ delta: { content: "chunk" } }] },
    ]) {
      assert.deepEqual(observeOpenAIStreamEvent(event, "responses"), nothing);
    }
  });

  test("a Chat Completions event contributes its content delta or its usage", () => {
    const observe = (event: unknown) => observeOpenAIStreamEvent(event, "chat-completions");
    assert.deepEqual(observe({ choices: [{ delta: { content: "chunk" } }] }), { text: "chunk", usage: null });
    assert.deepEqual(observe({ choices: { 0: { delta: { content: "keyed" } } } }), { text: "keyed", usage: null });
    assert.deepEqual(observe({ choices: [{ delta: { content: "" } }], usage: { prompt_tokens: 7, completion_tokens: 9 } }), { text: "", usage: { input: 7, output: 9 } });
    assert.deepEqual(observe({ usage: { prompt_tokens: "7", completion_tokens: null } }), { text: "", usage: { input: 7, output: 0 } });
  });

  test("a Chat Completions event of any other shape contributes nothing", () => {
    for (const event of [
      null, undefined, "text", 5, [], {}, true,
      { choices: [{ delta: { content: 5 } }] }, { choices: [] }, { choices: "text" }, { choices: [null] }, { choices: [{ delta: "text" }] },
      { usage: { prompt_tokens: 7 } }, { usage: "text" }, { usage: [1, 2] },
      { type: "response.output_text.delta", delta: "hi" },
    ]) {
      assert.deepEqual(observeOpenAIStreamEvent(event, "chat-completions"), nothing);
    }
  });

  test("an unknown endpoint is refused", () => {
    assert.throws(() => observeOpenAIStreamEvent({}, "bad"), { message: "--openai-api must be one of: responses, chat-completions" });
  });
});
