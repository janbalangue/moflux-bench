import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildTrace,
  hasInteractiveResume,
  interactiveWindows,
  isRequestTrace,
  sizeBounds,
  sizeDistribution,
  traceHash,
  traceShapeProblem,
  traceVersion,
  traceWorkload,
  validateTrace,
} from "../load/trace-lib.ts";
import type { RequestTrace, TraceConfig, TraceEntry } from "../types/trace.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The uniform configuration is the one load/verify-trace-sizes pins. Every
// expected value below was recorded from the JavaScript generator at v0.54.0,
// before it was converted, so a change to any random stream fails a test here.
const BASE: TraceConfig = {
  durationMs: 45000, seed: 3, interactiveRps: 6, interactiveInputChars: 1200,
  interactiveMaxTokens: 400, batchStartMs: 15750, batchDurationMs: 22500, batchRps: 3,
  batchInputChars: 24000, batchMaxTokens: 3000, maxAttempts: 4, backoffBaseMs: 250,
};
const HET: TraceConfig = {
  ...BASE, sizeDistribution: "lognormal", interactiveSizeSigma: 0.75, batchSizeSigma: 0,
};
const PHASED: TraceConfig = {
  ...BASE, interactiveStartMs: 0, interactiveDurationMs: 12000,
  interactiveResumeStartMs: 30000, interactiveResumeDurationMs: 9000, interactiveResumeRps: 4,
};
const PHASED_HET: TraceConfig = {
  ...PHASED, sizeDistribution: "lognormal", interactiveSizeSigma: 0.5, batchSizeSigma: 0.25,
};

const FIRST_INTERACTIVE: TraceEntry = {
  id: "interactive-1",
  class: "interactive",
  arrivalMs: 33.397,
  retryJitter: [1.231152458814904, 0.5711466362699866, 1.37670560576953, 1.0605377932079136],
  targetSlots: [2458622177, 750306808, 2622305698, 430778633],
  providerSeeds: [828470766, 237600244, 782751002, 2054819698],
};
const FIRST_BATCH: TraceEntry = {
  id: "batch-1",
  class: "batch",
  arrivalMs: 15805.52,
  retryJitter: [1.1642437581904233, 1.459891652688384, 1.3842366463504732, 1.1876341793686152],
  targetSlots: [4124415053, 2713544017, 1271358162, 2911077253],
  providerSeeds: [1749546841, 757427489, 1185235774, 449630780],
};
const FIRST_RESUME: TraceEntry = {
  id: "interactive-resume-1",
  class: "interactive",
  arrivalMs: 30524.269,
  retryJitter: [0.9914438894484192, 0.7016620123758912, 1.4042781630996615, 1.2635947670787573],
  targetSlots: [617096719, 304406116, 4090524948, 3498661432],
  providerSeeds: [417076135, 1992061522, 1189693550, 982797758],
};

/** The entry without its per-request sizes. */
function unsized(entry: TraceEntry): TraceEntry {
  return {
    id: entry.id,
    class: entry.class,
    arrivalMs: entry.arrivalMs,
    retryJitter: entry.retryJitter,
    targetSlots: entry.targetSlots,
    providerSeeds: entry.providerSeeds,
  };
}

/**
 * A copy of the trace with one entry changed and no hash, so that validation
 * reaches the per-entry checks instead of stopping at the hash.
 */
function withEntry(trace: RequestTrace, index: number, patch: Record<string, unknown>): unknown {
  return {
    ...trace,
    hash: undefined,
    entries: trace.entries.map((entry, at) => (at === index ? { ...entry, ...patch } : entry)),
  };
}

function publishedTraceFiles(): string[] {
  const results = path.join(ROOT, "results");
  return readdirSync(results, { recursive: true, encoding: "utf8" })
    // results/runs/ is ignored local output, not published evidence.
    .filter((file) => /(^|[\\/])trace-seed-\d+\.json$/.test(file) && !/^runs[\\/]/.test(file))
    .sort()
    .map((file) => path.join(results, file));
}

function readPublishedTrace(file: string): RequestTrace {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isRequestTrace(parsed)) {
    throw new Error(`${path.relative(ROOT, file)}: ${traceShapeProblem(parsed)}`);
  }
  return parsed;
}

describe("buildTrace", () => {
  test("reproduces the recorded hash and counts for every trace version", () => {
    const recorded: [TraceConfig, number, string, RequestTrace["planned"]][] = [
      [BASE, 1, "14745a767634923c7d42d626df4d541b98ff66372c5d84ebe1f33b33ebe9c02b",
        { interactive: 300, batch: 59, total: 359 }],
      [HET, 2, "67219f04b275f7cc416cc7a93080f12ba64dafa8073ab5d04d399eebb10b5640",
        { interactive: 300, batch: 59, total: 359 }],
      [PHASED, 3, "37c5f2bd09b9895a756b002de5a41d26e864ec5a6cfa01a4e32cb231fc3cd46d",
        { interactive: 119, batch: 59, total: 178 }],
      [PHASED_HET, 3, "716e94b090f9b7cb4931959bb811fae009adc231ce1a9dfe3019eeffb9f37874",
        { interactive: 119, batch: 59, total: 178 }],
    ];
    for (const [config, version, hash, planned] of recorded) {
      const trace = buildTrace(config);
      assert.equal(trace.version, version);
      assert.equal(trace.hash, hash);
      assert.deepEqual(trace.planned, planned);
    }
  });

  test("draws the recorded first request of each class", () => {
    const trace = buildTrace(BASE);
    assert.deepEqual(trace.entries[0], FIRST_INTERACTIVE);
    assert.deepEqual(trace.entries.find((entry) => entry.class === "batch"), FIRST_BATCH);
  });

  test("writes its fields in the order the hash covers them", () => {
    assert.deepEqual(Object.keys(buildTrace(BASE)), ["version", "workload", "planned", "entries", "hash"]);
    assert.deepEqual(Object.keys(buildTrace(HET).entries[0]), [
      "id", "class", "arrivalMs", "retryJitter", "targetSlots", "providerSeeds", "inputChars", "maxTokens",
    ]);
  });

  test("is deterministic for a seed and differs between seeds", () => {
    assert.deepEqual(buildTrace(BASE), buildTrace({ ...BASE }));
    assert.notEqual(buildTrace(BASE).hash, buildTrace({ ...BASE, seed: 4 }).hash);
  });

  test("sorts entries by arrival and counts them per class", () => {
    const trace = buildTrace(PHASED_HET);
    for (let index = 1; index < trace.entries.length; index += 1) {
      assert.ok(trace.entries[index - 1].arrivalMs <= trace.entries[index].arrivalMs);
    }
    assert.equal(trace.planned.interactive, trace.entries.filter((e) => e.class === "interactive").length);
    assert.equal(trace.planned.batch, trace.entries.filter((e) => e.class === "batch").length);
    assert.equal(trace.planned.total, trace.entries.length);
  });

  test("gives every request one draw of each kind per attempt", () => {
    const trace = buildTrace({ ...BASE, maxAttempts: 2 });
    for (const entry of trace.entries) {
      assert.equal(entry.retryJitter.length, 2);
      assert.equal(entry.targetSlots.length, 2);
      assert.equal(entry.providerSeeds.length, 2);
      assert.ok(entry.retryJitter.every((jitter) => jitter >= 0.5 && jitter < 1.5));
    }
  });

  test("keeps batch arrivals inside the batch window", () => {
    const batch = buildTrace(BASE).entries.filter((entry) => entry.class === "batch");
    assert.ok(batch.every((entry) => entry.arrivalMs >= 15750 && entry.arrivalMs < 15750 + 22500));
  });

  test("a class with no rate or an empty window contributes nothing", () => {
    assert.equal(buildTrace({ ...BASE, batchRps: 0 }).planned.batch, 0);
    assert.equal(buildTrace({ ...BASE, batchDurationMs: 0 }).planned.batch, 0);
    assert.equal(buildTrace({ ...BASE, batchStartMs: 45000 }).planned.batch, 0);
    assert.equal(buildTrace({ ...BASE, interactiveRps: 0 }).planned.interactive, 0);
  });

  test("draws sizes from their own stream, so no existing draw moves", () => {
    const uniform = buildTrace(BASE);
    const sized = buildTrace(HET);
    assert.deepEqual(sized.entries[0], { ...FIRST_INTERACTIVE, inputChars: 1237, maxTokens: 334 });
    assert.deepEqual(sized.entries.map(unsized), uniform.entries);
    assert.ok(uniform.entries.every((entry) => entry.inputChars === undefined && entry.maxTokens === undefined));
  });

  test("keeps every drawn size inside its class bounds", () => {
    const trace = buildTrace(PHASED_HET);
    for (const entry of trace.entries) {
      const bounds = sizeBounds(PHASED_HET, entry.class);
      const { inputChars, maxTokens } = entry;
      assert.ok(inputChars !== undefined && Number.isInteger(inputChars));
      assert.ok(inputChars >= bounds.inputChars.min && inputChars <= bounds.inputChars.max);
      assert.ok(maxTokens !== undefined && Number.isInteger(maxTokens));
      assert.ok(maxTokens >= bounds.maxTokens.min && maxTokens <= bounds.maxTokens.max);
    }
    assert.deepEqual(trace.entries.at(-1), {
      id: "interactive-resume-35",
      class: "interactive",
      arrivalMs: 38911.361,
      retryJitter: [1.2298207900021225, 1.2473977303598076, 0.5288155269809067, 0.6293357275426388],
      targetSlots: [1265122389, 2389086653, 3840079821, 68359210],
      providerSeeds: [1883670536, 237733422, 1078602864, 672552730],
      inputChars: 654,
      maxTokens: 196,
    });
  });

  test("a sigma of zero gives every request its class median", () => {
    const batch = buildTrace(HET).entries.filter((entry) => entry.class === "batch");
    assert.equal(batch.length, 59);
    assert.ok(batch.every((entry) => entry.inputChars === 24000 && entry.maxTokens === 3000));
  });

  test("a lognormal configuration without a sigma still draws sizes that validation rejects", () => {
    const config: TraceConfig = { ...BASE, sizeDistribution: "lognormal" };
    const trace = buildTrace(config);
    assert.ok(Number.isNaN(trace.entries[0].inputChars));
    assert.throws(() => validateTrace(trace, config), /has inputChars NaN, outside the admittable range/);
  });

  test("the resume window draws from its own stream and leaves a quiet interval", () => {
    const phased = buildTrace(PHASED);
    const interactive = phased.entries.filter((entry) => entry.class === "interactive");
    const resumed = interactive.filter((entry) => entry.id.startsWith("interactive-resume-"));
    assert.deepEqual(resumed[0], FIRST_RESUME);
    assert.equal(resumed.length, 35);
    assert.ok(resumed.every((entry) => entry.arrivalMs >= 30000 && entry.arrivalMs < 39000));
    assert.ok(interactive.every((entry) => entry.arrivalMs < 12000 || entry.arrivalMs >= 30000));
    // The first window is the head of the single-window stream, draw for draw.
    assert.deepEqual(
      interactive.filter((entry) => !entry.id.startsWith("interactive-resume-")),
      buildTrace(BASE).entries.filter((entry) => entry.class === "interactive" && entry.arrivalMs < 12000),
    );
    // Batch traffic is untouched by the interactive schedule.
    assert.deepEqual(
      phased.entries.filter((entry) => entry.class === "batch"),
      buildTrace(BASE).entries.filter((entry) => entry.class === "batch"),
    );
  });
});

describe("published traces", () => {
  const files = publishedTraceFiles();

  test("results/ holds published traces of every version", () => {
    const versions = new Set(files.map((file) => readPublishedTrace(file).version));
    assert.deepEqual([...versions].sort(), [1, 2, 3]);
  });

  test("the generator rebuilds a published trace byte for byte", () => {
    const published = readPublishedTrace(path.join(ROOT, "results/tenant-fairness/trace-seed-1.json"));
    assert.equal(published.hash, "10c471b22d16a400a54e6e6847551894dcb7d93a06ecc7ccbc1e475ab195d08b");
    assert.equal(JSON.stringify(buildTrace(published.workload)), JSON.stringify(published));
  });

  test("every published trace has the declared shape and its recorded hash", () => {
    for (const file of files) {
      const trace = readPublishedTrace(file);
      assert.equal(traceHash(trace), trace.hash, path.relative(ROOT, file));
    }
  });
});

describe("traceHash", () => {
  const trace = buildTrace(BASE);

  test("covers version, workload, planned and entries, and nothing else", () => {
    assert.equal(traceHash(trace), trace.hash);
    const relabeled: RequestTrace = { ...trace, hash: "stale", availabilityProtocol: "fixed-burst-v3" };
    assert.equal(traceHash(relabeled), trace.hash);
    assert.notEqual(traceHash({ ...trace, version: 2 }), trace.hash);
    assert.notEqual(traceHash({ ...trace, workload: { ...trace.workload, seed: 4 } }), trace.hash);
    assert.notEqual(traceHash({ ...trace, planned: { ...trace.planned, total: 0 } }), trace.hash);
    assert.notEqual(traceHash({ ...trace, entries: trace.entries.slice(1) }), trace.hash);
  });
});

describe("validateTrace", () => {
  const uniform = buildTrace(BASE);
  const sized = buildTrace(HET);
  const phased = buildTrace(PHASED);

  test("accepts a trace built from the same configuration", () => {
    assert.deepEqual(validateTrace(uniform, BASE), uniform);
    assert.deepEqual(validateTrace(sized, HET), sized);
    assert.deepEqual(validateTrace(phased, PHASED), phased);
    const phasedSized = buildTrace(PHASED_HET);
    assert.deepEqual(validateTrace(phasedSized, PHASED_HET), phasedSized);
  });

  test("accepts a trace that has been through JSON, as --trace-file supplies it", () => {
    const parsed: unknown = JSON.parse(JSON.stringify(sized));
    assert.deepEqual(validateTrace(parsed, HET), sized);
  });

  test("computes the hash of a trace that carries none", () => {
    assert.equal(validateTrace({ ...uniform, hash: undefined }, BASE).hash, uniform.hash);
  });

  test("keeps fields the hash does not cover", () => {
    const validated = validateTrace({ ...uniform, availabilityProtocol: "fixed-burst-v3" }, BASE);
    assert.equal(validated.availabilityProtocol, "fixed-burst-v3");
    assert.equal(validated.hash, uniform.hash);
  });

  test("rejects anything that is not a trace with entries", () => {
    for (const value of [null, undefined, 5, "trace", [], {}, { entries: "none" }]) {
      assert.throws(() => validateTrace(value, BASE), /^Error: trace must be a benchmark trace with entries$/);
    }
  });

  test("rejects a trace of another version", () => {
    assert.throws(
      () => validateTrace(uniform, HET),
      /trace is version 1 but this configuration expects version 2; a uniform run cannot replay/,
    );
    assert.throws(() => validateTrace(sized, BASE), /trace is version 2 but this configuration expects version 1/);
    assert.throws(
      () => validateTrace(phased, { ...PHASED, interactiveResumeRps: 0 }),
      /trace is version 3 but this configuration expects version 1/,
    );
  });

  test("rejects a workload that differs from the configuration", () => {
    assert.throws(
      () => validateTrace(uniform, { ...BASE, batchRps: 4 }),
      /trace workload does not match the load-generator configuration/,
    );
  });

  test("rejects a trace that does not match its own hash", () => {
    const stale = "0".repeat(64);
    assert.throws(
      () => validateTrace({ ...uniform, hash: stale }, BASE),
      new RegExp(`trace hash mismatch: expected ${stale}, computed ${uniform.hash}`),
    );
    // An edited trace that kept its old hash.
    assert.throws(
      () => validateTrace({ ...uniform, entries: uniform.entries.slice(1) }, BASE),
      /trace hash mismatch/,
    );
  });

  test("rejects an entry with an unknown class", () => {
    assert.throws(() => validateTrace(withEntry(uniform, 0, { class: "bulk" }), BASE), /invalid request class/);
    const withNull = { ...uniform, hash: undefined, entries: [null, ...uniform.entries] };
    assert.throws(() => validateTrace(withNull, BASE), /invalid request class/);
  });

  test("rejects an arrival outside the run", () => {
    for (const arrivalMs of [-1, 45000, Number.NaN, "12"]) {
      assert.throws(
        () => validateTrace(withEntry(uniform, 0, { arrivalMs }), BASE),
        /trace entry interactive-1 has an invalid arrival time/,
      );
    }
    assert.throws(
      () => validateTrace(withEntry(uniform, 0, { id: undefined, arrivalMs: -1 }), BASE),
      /trace entry unknown has an invalid arrival time/,
    );
  });

  test("rejects an entry with too few per-attempt draws", () => {
    assert.throws(
      () => validateTrace(withEntry(uniform, 0, { retryJitter: [1, 1, 1] }), BASE),
      /trace entry interactive-1 is missing retryJitter/,
    );
    assert.throws(
      () => validateTrace(withEntry(uniform, 0, { targetSlots: undefined }), BASE),
      /trace entry interactive-1 is missing targetSlots/,
    );
    assert.throws(
      () => validateTrace(withEntry(uniform, 0, { providerSeeds: "1,2,3,4" }), BASE),
      /trace entry interactive-1 is missing providerSeeds/,
    );
  });

  test("rejects an interactive arrival smuggled into the quiet interval", () => {
    assert.throws(
      () => validateTrace(withEntry(phased, 0, { arrivalMs: 20000 }), PHASED),
      /trace entry interactive-1 arrives at 20000ms, outside every configured interactive window/,
    );
    // A batch arrival at the same time is ordinary.
    const batchAt = phased.entries.findIndex((entry) => entry.class === "batch");
    assert.doesNotThrow(() => validateTrace(withEntry(phased, batchAt, { arrivalMs: 20000 }), PHASED));
  });

  test("rejects a size outside the admittable range", () => {
    assert.throws(
      () => validateTrace(withEntry(sized, 0, { inputChars: 999999 }), HET),
      /trace entry interactive-1 has inputChars 999999, outside the admittable range \[150, 4800\]/,
    );
    assert.throws(
      () => validateTrace(withEntry(sized, 0, { maxTokens: 12.5 }), HET),
      /trace entry interactive-1 has maxTokens 12.5, outside the admittable range \[50, 1600\]/,
    );
    assert.throws(
      () => validateTrace(withEntry(sized, 0, { inputChars: undefined }), HET),
      /has inputChars undefined, outside the admittable range/,
    );
    const phasedSized = buildTrace(PHASED_HET);
    assert.throws(
      () => validateTrace(withEntry(phasedSized, 0, { maxTokens: 49 }), PHASED_HET),
      /has maxTokens 49, outside the admittable range \[50, 1600\]/,
    );
  });

  test("does not range-check sizes on a uniform trace", () => {
    assert.doesNotThrow(() => validateTrace(withEntry(uniform, 0, { inputChars: 999999 }), BASE));
    assert.doesNotThrow(() => validateTrace(withEntry(phased, 0, { maxTokens: 1 }), PHASED));
  });

  test("rejects a trace that passes the historical checks but is not a RequestTrace", () => {
    assert.throws(
      () => validateTrace({ ...uniform, hash: undefined, planned: undefined }, BASE),
      /^Error: trace is malformed: planned is not an object$/,
    );
    assert.throws(
      () => validateTrace(withEntry(uniform, 0, { id: 1 }), BASE),
      /trace is malformed: entries\[0\] has no string id/,
    );
    assert.throws(
      () => validateTrace(withEntry(uniform, 2, { retryJitter: [1, "1", 1, 1] }), BASE),
      /trace is malformed: entries\[2\] has a retryJitter that is not an array of numbers/,
    );
    assert.throws(
      () => validateTrace(withEntry(uniform, 0, { inputChars: "large" }), BASE),
      /trace is malformed: entries\[0\] has a non-numeric inputChars/,
    );
    assert.throws(
      () => validateTrace({ ...uniform, availabilityProtocol: 3 }, BASE),
      /trace is malformed: availabilityProtocol is not a string/,
    );
  });
});

describe("traceShapeProblem", () => {
  const trace = buildTrace(PHASED_HET);

  test("finds nothing wrong with a built trace of any version", () => {
    for (const config of [BASE, HET, PHASED, PHASED_HET]) {
      assert.equal(traceShapeProblem(buildTrace(config)), null);
      assert.equal(isRequestTrace(buildTrace(config)), true);
    }
  });

  test("names the first field that has the wrong shape", () => {
    const entry = trace.entries[0];
    const broken: [unknown, string][] = [
      [null, "the trace is not an object"],
      ["trace", "the trace is not an object"],
      [{ ...trace, version: 4 }, "version is not 1, 2 or 3"],
      [{ ...trace, workload: null }, "workload is not an object"],
      [{ ...trace, workload: { ...trace.workload, seed: undefined } }, "workload.seed is missing"],
      [{ ...trace, workload: { ...trace.workload, seed: "3" } }, "workload.seed is not a number"],
      [{ ...trace, workload: { ...trace.workload, sizeDistribution: "uniform" } },
        'workload.sizeDistribution is not "lognormal"'],
      [{ ...trace, workload: { ...trace.workload, batchSizeSigma: "0" } },
        "workload.batchSizeSigma is not a number"],
      [{ ...trace, planned: [] }, "planned.interactive is not a number"],
      [{ ...trace, planned: { ...trace.planned, total: "178" } }, "planned.total is not a number"],
      [{ ...trace, entries: {} }, "entries is not an array"],
      [{ ...trace, entries: [7] }, "entries[0] is not an object"],
      [{ ...trace, entries: [entry, { ...entry, id: undefined }] }, "entries[1] has no string id"],
      [{ ...trace, entries: [{ ...entry, class: "bulk" }] },
        "entries[0] has a class that is not interactive or batch"],
      [{ ...trace, entries: [{ ...entry, arrivalMs: "soon" }] },
        "entries[0] has an arrivalMs that is not a number"],
      [{ ...trace, entries: [{ ...entry, providerSeeds: null }] },
        "entries[0] has a providerSeeds that is not an array of numbers"],
      [{ ...trace, entries: [{ ...entry, maxTokens: null }] }, "entries[0] has a non-numeric maxTokens"],
      [{ ...trace, hash: undefined }, "hash is not a string"],
      [{ ...trace, availabilityProtocol: 3 }, "availabilityProtocol is not a string"],
    ];
    for (const [value, problem] of broken) {
      assert.equal(traceShapeProblem(value), problem);
      assert.equal(isRequestTrace(value), false);
    }
  });

  test("accepts the optional fields a published trace may carry", () => {
    assert.equal(traceShapeProblem({ ...trace, availabilityProtocol: "fixed-burst-v3" }), null);
    const sizedOnce = { ...buildTrace(PHASED), entries: [{ ...trace.entries[0], maxTokens: undefined }] };
    assert.equal(traceShapeProblem(sizedOnce), null);
  });
});

describe("configuration helpers", () => {
  test("sizeDistribution is lognormal only for that exact value", () => {
    assert.equal(sizeDistribution({ sizeDistribution: "lognormal" }), "lognormal");
    assert.equal(sizeDistribution({ sizeDistribution: "uniform" }), "uniform");
    assert.equal(sizeDistribution({ sizeDistribution: "LOGNORMAL" }), "uniform");
    assert.equal(sizeDistribution({}), "uniform");
  });

  test("hasInteractiveResume needs a positive resume rate", () => {
    assert.equal(hasInteractiveResume(PHASED), true);
    assert.equal(hasInteractiveResume(BASE), false);
    assert.equal(hasInteractiveResume({ interactiveResumeRps: 0 }), false);
    assert.equal(hasInteractiveResume(null), false);
    assert.equal(hasInteractiveResume(undefined), false);
  });

  test("traceVersion puts the resume window above lognormal sizes", () => {
    assert.equal(traceVersion(BASE), 1);
    assert.equal(traceVersion(HET), 2);
    assert.equal(traceVersion(PHASED), 3);
    assert.equal(traceVersion(PHASED_HET), 3);
  });

  test("interactiveWindows returns one window unless a resume rate is set", () => {
    assert.deepEqual(interactiveWindows(BASE), [
      { label: "interactive", startMs: 0, durationMs: 45000, rps: 6 },
    ]);
    assert.deepEqual(interactiveWindows({ ...BASE, interactiveStartMs: 5000 }), [
      { label: "interactive", startMs: 5000, durationMs: 40000, rps: 6 },
    ]);
    assert.deepEqual(interactiveWindows(PHASED), [
      { label: "interactive", startMs: 0, durationMs: 12000, rps: 6 },
      { label: "interactive-resume", startMs: 30000, durationMs: 9000, rps: 4 },
    ]);
    assert.deepEqual(interactiveWindows({ ...BASE, interactiveResumeRps: 2 })[1], {
      label: "interactive-resume", startMs: 0, durationMs: 0, rps: 2,
    });
  });

  test("sizeBounds spans an eighth to four times the class median", () => {
    assert.deepEqual(sizeBounds(HET, "interactive"), {
      sigma: 0.75,
      inputChars: { median: 1200, min: 150, max: 4800 },
      maxTokens: { median: 400, min: 50, max: 1600 },
    });
    assert.deepEqual(sizeBounds(HET, "batch"), {
      sigma: 0,
      inputChars: { median: 24000, min: 3000, max: 96000 },
      maxTokens: { median: 3000, min: 375, max: 12000 },
    });
    assert.equal(sizeBounds(BASE, "interactive").sigma, undefined);
  });

  test("traceWorkload records only what the configuration uses, in a fixed order", () => {
    const base = '{"durationMs":45000,"seed":3,"interactiveRps":6,"interactiveInputChars":1200,' +
      '"interactiveMaxTokens":400,"batchStartMs":15750,"batchDurationMs":22500,"batchRps":3,' +
      '"batchInputChars":24000,"batchMaxTokens":3000,"maxAttempts":4,"backoffBaseMs":250';
    const sizes = ',"sizeDistribution":"lognormal","interactiveSizeSigma":0.5,"batchSizeSigma":0.25';
    const windows = ',"interactiveStartMs":0,"interactiveDurationMs":12000,' +
      '"interactiveResumeStartMs":30000,"interactiveResumeDurationMs":9000,"interactiveResumeRps":4';
    assert.equal(JSON.stringify(traceWorkload(BASE)), `${base}}`);
    assert.equal(JSON.stringify(traceWorkload(PHASED)), `${base}${windows}}`);
    assert.equal(JSON.stringify(traceWorkload(PHASED_HET)), `${base}${sizes}${windows}}`);
    // Fields outside the trace never reach the recorded workload.
    const wider = { ...BASE, inFlightCeiling: 3000, windowMs: 30000 };
    assert.equal(JSON.stringify(traceWorkload(wider)), `${base}}`);
  });

  test("traceWorkload fills in the first window of a resume schedule", () => {
    const workload = traceWorkload({ ...BASE, interactiveStartMs: 5000, interactiveResumeRps: 2 });
    assert.equal(workload.interactiveStartMs, 5000);
    assert.equal(workload.interactiveDurationMs, 40000);
    assert.equal(workload.interactiveResumeStartMs, 0);
    assert.equal(workload.interactiveResumeDurationMs, 0);
    assert.equal(workload.interactiveResumeRps, 2);
  });
});
