import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { comparisonRows, reportArm } from "../demo/run-demo-report-lib.ts";
import type { ReportedArm } from "../demo/run-demo-report-lib.ts";

// Every expected line and row here was recorded from the code as it stood in the JavaScript run-demo script at v0.54.0.

type ReportedClass = ReportedArm["classes"]["interactive"];
const cls = (change: Partial<ReportedClass> = {}): ReportedClass => ({
  successRate: 0.975, retryAmplification: 1.25, localReject: 3, upstreamReject: 7, latencyMs: { p99: 1234.5 }, ttftMs: { p99: 256.78 }, ...change,
});
const unfinished = { successRate: 0, latencyMs: { p99: null }, ttftMs: { p99: null } };

/** An arm with every part of its report: both classes, the simulator's counters and a measured admission cost. */
const whole: ReportedArm = {
  classes: { interactive: cls(), batch: cls({ successRate: 0.5, retryAmplification: 2, localReject: 10, upstreamReject: 0, latencyMs: { p99: 45678 } }) },
  simCounters: { peakActive: 30, rejected429: 12, trueOutputTokens: 123456 },
  admissionOverheadMs: 0.4567,
  generatorSaturated: 0,
};
/** An arm that completed nothing, whose simulator was gone before it could be asked, and whose generator fell behind. */
const nothingCompleted: ReportedArm = {
  classes: { interactive: cls(unfinished), batch: cls(unfinished) },
  simCounters: null,
  admissionOverheadMs: 0,
  generatorSaturated: 4,
};
/** Values that sit on a rounding boundary, and counters that are zero rather than missing. */
const boundaries: ReportedArm = {
  classes: { interactive: cls({ successRate: 0.995, latencyMs: { p99: 1950 }, ttftMs: { p99: 5 } }), batch: cls({ successRate: 0.005, latencyMs: { p99: 49 } }) },
  simCounters: { peakActive: 0, rejected429: 0, trueOutputTokens: 0 },
  admissionOverheadMs: 0.004,
  generatorSaturated: 0,
};

/** What the report printed, as written or without its colors. */
function printed(t: TestContext, summary: ReportedArm, envelope: number, { colors = false } = {}): string[] {
  const lines: string[] = [];
  const log = t.mock.method(console, "log", (line: unknown) => { lines.push(colors ? String(line) : String(line).replace(/\u001b\[\d+m/g, "")); });
  try { reportArm(summary, envelope); } finally { log.mock.restore(); }
  return lines;
}

describe("reportArm", () => {
  test("prints both classes, the rejects by where they were paid for, the provider's view and the admission cost", (t) => {
    assert.deepEqual(printed(t, whole, 32), [
      "\n   interactive  success 98%  p99 1.2s  ttft-p99 0.26s  retries 1.25x",
      "   batch        success 50%  p99 45.7s  retries 2x",
      "   rejects      cheap/local 13  expensive/upstream-429 7",
      "   provider     peak in-flight 30/32  429s issued 12  output tokens 123456",
      "   admission    0.46ms per decision",
    ]);
  });

  test("the peak is printed against the envelope it is given", (t) => {
    assert.equal(printed(t, whole, 8)[3], "   provider     peak in-flight 30/8  429s issued 12  output tokens 123456");
  });

  test("an arm that completed nothing prints zero seconds, question marks for a simulator that had gone, and no admission cost", (t) => {
    assert.deepEqual(printed(t, nothingCompleted, 32), [
      "\n   interactive  success 0%  p99 0.0s  ttft-p99 0.00s  retries 1.25x",
      "   batch        success 0%  p99 0.0s  retries 1.25x",
      "   rejects      cheap/local 6  expensive/upstream-429 14",
      "   provider     peak in-flight ?/32  429s issued ?  output tokens ?",
      "   INVALID generator saturated 4x — discard",
    ]);
  });

  test("counters the simulator did not report read as question marks, and zero counters as zero", (t) => {
    assert.equal(printed(t, { ...whole, simCounters: {} }, 32)[3], "   provider     peak in-flight ?/32  429s issued ?  output tokens ?");
    assert.equal(printed(t, boundaries, 32)[3], "   provider     peak in-flight 0/32  429s issued 0  output tokens 0");
  });

  test("rates and times are rounded the way toFixed rounds them", (t) => {
    assert.deepEqual(printed(t, boundaries, 32).slice(0, 2), [
      "\n   interactive  success 100%  p99 1.9s  ttft-p99 0.01s  retries 1.25x",
      "   batch        success 1%  p99 0.0s  retries 1.25x",
    ]);
    assert.equal(printed(t, boundaries, 32)[4], "   admission    0.00ms per decision", "an admission cost above zero is printed however small");
  });

  test("labels are bold, and a saturated generator is flagged in red", (t) => {
    const lines = printed(t, { ...whole, generatorSaturated: 1 }, 32, { colors: true });
    assert.equal(lines[0], "\n   \u001b[1minteractive\u001b[0m  success 98%  p99 1.2s  ttft-p99 0.26s  retries 1.25x");
    assert.equal(lines[4], "   \u001b[1madmission\u001b[0m    0.46ms per decision");
    assert.equal(lines[5], "   \u001b[31m\u001b[1mINVALID\u001b[0m generator saturated 1x — discard");
  });
});

describe("comparisonRows", () => {
  test("one row for each arm that ran, with the same rounding as its report", () => {
    assert.deepEqual(comparisonRows({ baseline: whole, static: nothingCompleted, redisFault: boundaries }, 32), [
      { arm: "Arm 1  no control", "int success": "98%", "int p99 s": "1.2", "int ttft p99 s": "0.26", "batch success": "50%", retries: "1.25x",
        "cheap rejects": 13, "upstream 429": 7, "peak/env": "30/32" },
      { arm: "Arm 2  cap = envelope/N", "int success": "0%", "int p99 s": "0.0", "int ttft p99 s": "0.00", "batch success": "0%", retries: "1.25x",
        "cheap rejects": 6, "upstream 429": 14, "peak/env": "?/32" },
      { arm: "Arm 4  + replica killed", "int success": "100%", "int p99 s": "1.9", "int ttft p99 s": "0.01", "batch success": "1%", retries: "1.25x",
        "cheap rejects": 6, "upstream 429": 14, "peak/env": "0/32" },
    ]);
  });

  test("rows follow the walkthrough's order, whatever order the results were kept in", () => {
    const results = { redisFault: whole, redis: whole, staticFault: whole, static: whole, percapped: whole, baseline: whole };
    assert.deepEqual(comparisonRows(results, 8).map((row) => [row.arm, row["peak/env"]]), [
      ["Arm 1  no control", "30/8"],
      ["Arm 3  cap = envelope (each)", "30/8"],
      ["Arm 2  cap = envelope/N", "30/8"],
      ["Arm 2  + replica killed", "30/8"],
      ["Arm 4  redis coordinated", "30/8"],
      ["Arm 4  + replica killed", "30/8"],
    ]);
  });

  test("a result under a key the walkthrough does not run is left out, and no results make no rows", () => {
    assert.deepEqual(comparisonRows({ moflux: whole, baseline: undefined }, 32), []);
    assert.deepEqual(comparisonRows({}, 32), []);
  });
});
