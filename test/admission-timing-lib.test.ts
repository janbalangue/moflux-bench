import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ADMISSION_TIMING_FRAMING,
  measureAdmissionClockOverhead,
  prometheusSamples,
  summarizeTyrAdmissionTiming,
  tyrTimingExpected,
} from "../demo/admission-timing-lib.ts";
import type { AdmissionOutcomeTiming, AdmissionTimingSeries } from "../demo/admission-timing-lib.ts";

/** One replica's metrics text: the timing histograms and the decision counter for one pool and class. */
function tyrMetrics({ admitted = 0, rejected = 0, admittedSum = 0, rejectedSum = 0, rejectedQueueSum = 0, pool = "sim-interactive", cls = "none" } = {}): string {
  return [
    `tyr_admission_decision_seconds_sum{admission_class="${cls}",outcome="admitted",pool="${pool}"} ${admittedSum}`,
    `tyr_admission_decision_seconds_count{admission_class="${cls}",outcome="admitted",pool="${pool}"} ${admitted}`,
    `tyr_admission_queue_wait_seconds_sum{admission_class="${cls}",outcome="admitted",pool="${pool}"} 0`,
    `tyr_admission_queue_wait_seconds_count{admission_class="${cls}",outcome="admitted",pool="${pool}"} ${admitted}`,
    `tyr_admission_decisions_total{admission_class="${cls}",outcome="admitted",pool="${pool}",priority="high"} ${admitted}`,
    `tyr_admission_decision_seconds_sum{admission_class="${cls}",outcome="rejected",pool="${pool}"} ${rejectedSum}`,
    `tyr_admission_decision_seconds_count{admission_class="${cls}",outcome="rejected",pool="${pool}"} ${rejected}`,
    `tyr_admission_queue_wait_seconds_sum{admission_class="${cls}",outcome="rejected",pool="${pool}"} ${rejectedQueueSum}`,
    `tyr_admission_queue_wait_seconds_count{admission_class="${cls}",outcome="rejected",pool="${pool}"} ${rejected}`,
    `tyr_admission_decisions_total{admission_class="${cls}",outcome="rejected",pool="${pool}",priority="high"} ${rejected}`,
    "",
  ].join("\n");
}

const before = tyrMetrics({ admitted: 1, admittedSum: 0.00001 });
const after = tyrMetrics({ admitted: 4, rejected: 2, admittedSum: 0.00004, rejectedSum: 0.000012 });
const batch = tyrMetrics({ admitted: 10, rejected: 1, admittedSum: 0.0005, rejectedSum: 0.00001, rejectedQueueSum: 0.25, pool: "sim-batch", cls: "batch" });
const zero = tyrMetrics();

/** One series as the summary reports it, from its counts and sums. */
const row = (pool: string, admissionClass: string, decisionCount: number, decisionSecondsSum: number, decisionMsAvg: number | null,
  queueWaitSecondsSum = 0, queueWaitMsAvg: number | null = decisionCount > 0 ? 0 : null): AdmissionTimingSeries => ({
  pool, admissionClass, decisionCount, decisionSecondsSum, decisionMsAvg, queueWaitCount: decisionCount, queueWaitSecondsSum, queueWaitMsAvg });
/** An outcome's totals over its series. */
const outcome = (decisionSecondsSum: number, decisionMsAvg: number | null, queueWaitSecondsSum: number, queueWaitMsAvg: number | null,
  series: AdmissionTimingSeries[]): AdmissionOutcomeTiming => {
  const decisions = series.reduce((sum, entry) => sum + entry.decisionCount, 0);
  return { decisions, decisionSecondsSum, decisionMsAvg, queueWaitCount: decisions, queueWaitSecondsSum, queueWaitMsAvg, series };
};
const measured = (admitted: AdmissionOutcomeTiming, rejected: AdmissionOutcomeTiming) => ({
  status: "measured", source: "tyr-prometheus-histogram-sum-count", framing: ADMISSION_TIMING_FRAMING,
  outcomes: { admitted, rejected }, totalDecisions: admitted.decisions + rejected.decisions,
});
const notInstrumented = {
  status: "not-instrumented", source: "tyr_admission_decision_seconds", framing: ADMISSION_TIMING_FRAMING,
  outcomes: { admitted: null, rejected: null }, totalDecisions: null,
};

describe("tyrTimingExpected", () => {
  test("admission timing arrived in Tyr 0.27.0", () => {
    assert.deepEqual(["0.26.9", "0.27.0", "0.30.0", "1.2.3", " 0.27.1"].map(tyrTimingExpected), [false, true, true, true, true]);
    assert.deepEqual(["0.27", "x", undefined, null, 27].map(tyrTimingExpected), [false, false, false, false, false]);
  });

  test("the framing says what the two numbers are", () => {
    assert.match(ADMISSION_TIMING_FRAMING, /^Redis's atomic Lua reserve round trip is its entire admission-decision cost\. /);
    assert.match(ADMISSION_TIMING_FRAMING, /explicitly excludes queue wait; queue wait is reported separately/);
  });
});

describe("prometheusSamples", () => {
  const text = [
    "# HELP demo_total A counter.", "# TYPE demo_total counter",
    'demo_total{pool="a",outcome="admitted"} 3', 'demo_total{pool="b",outcome="rejected",note="quote \\" slash \\\\ line \\n end"} 4.5',
    "demo_total 7", "demo_total{} 8", 'demo_total{pool="c"}   1e3', 'demo_total{pool="d"} -2.5E-2', 'demo_total{pool="e"} +.5', 'demo_total{pool="f"} 5.',
    'demo_total{pool="g"} NaN', 'demo_total{pool="h"} +Inf', 'demo_total{pool="i"} 1 1700000000000', 'demo_total_other{pool="j"} 9', ' demo_total{pool="k"} 2',
    'demo_total{pool="l", outcome = "x",bad-label="y",_ok1="z"} 6', 'demo.total{pool="m"} 11', "demoXtotal 12", 'demo_total{pool="n"} 1e999', "",
  ].join("\n");
  const parsed = [
    { labels: { pool: "a", outcome: "admitted" }, value: 3 },
    { labels: { pool: "b", outcome: "rejected", note: 'quote " slash \\ line \n end' }, value: 4.5 },
    { labels: {}, value: 7 },
    { labels: {}, value: 8 },
    { labels: { pool: "c" }, value: 1000 },
    { labels: { pool: "d" }, value: -0.025 },
    { labels: { pool: "e" }, value: 0.5 },
    { labels: { pool: "f" }, value: 5 },
    { labels: { pool: "l", label: "y", _ok1: "z" }, value: 6 },
  ];

  test("reads every well-formed sample of the metric, with its labels unescaped", () => {
    assert.deepEqual(prometheusSamples(text, "demo_total"), parsed);
  });

  test("skips comments, other metrics, timestamped lines, indented lines and values that are not finite", () => {
    const pools = prometheusSamples(text, "demo_total").map((sample) => sample.labels.pool);
    for (const skipped of ["g", "h", "i", "j", "k", "n"]) assert.equal(pools.includes(skipped), false, skipped);
    assert.deepEqual(prometheusSamples(text, "demo_total_other"), [{ labels: { pool: "j" }, value: 9 }]);
    assert.deepEqual(prometheusSamples(text, "missing"), []);
  });

  test("takes the metric name literally", () => {
    assert.deepEqual(prometheusSamples(text, "demo.total"), [{ labels: { pool: "m" }, value: 11 }]);
    assert.deepEqual(prometheusSamples("a(b)[c]{x} 1\na(b)[c] 2", "a(b)[c]"), [{ labels: {}, value: 1 }, { labels: {}, value: 2 }]);
  });

  test("reads CRLF text the same way", () => {
    assert.deepEqual(prometheusSamples(text.split("\n").join("\r\n"), "demo_total"), parsed);
  });

  test("text that is missing has no samples, and anything else is read as its string", () => {
    assert.deepEqual(prometheusSamples(undefined, "demo_total"), []);
    assert.deepEqual(prometheusSamples(null, "demo_total"), []);
    assert.deepEqual(prometheusSamples("", "demo_total"), []);
    assert.deepEqual(prometheusSamples(42, "42"), []);
    assert.deepEqual(prometheusSamples({ toString: () => "demo_total 5" }, "demo_total"), [{ labels: {}, value: 5 }]);
  });
});

describe("summarizeTyrAdmissionTiming", () => {
  test("reports what each outcome cost between the two readings", () => {
    assert.deepEqual(summarizeTyrAdmissionTiming({ beforeTexts: [before], afterTexts: [after], tyrVersion: "0.27.0" }), measured(
      outcome(0.00003, 0.01, 0, 0, [row("sim-interactive", "none", 3, 0.00003, 0.01)]),
      outcome(0.000012, 0.006, 0, 0, [row("sim-interactive", "none", 2, 0.000012, 0.006)]),
    ));
  });

  test("sums replicas and lists the series of each outcome by pool and class", () => {
    const extra = tyrMetrics({ admitted: 2, admittedSum: 0.001, pool: "a-pool", cls: "z" });
    assert.deepEqual(summarizeTyrAdmissionTiming({ beforeTexts: [], afterTexts: [batch, after, extra], tyrVersion: "1.0.0" }), measured(
      outcome(0.00154, 0.09625, 0, 0, [row("a-pool", "z", 2, 0.001, 0.5), row("sim-batch", "batch", 10, 0.0005, 0.05), row("sim-interactive", "none", 4, 0.00004, 0.01)]),
      outcome(0.000022, 0.007333, 0.25, 83.333333, [row("a-pool", "z", 0, 0, null), row("sim-batch", "batch", 1, 0.00001, 0.01, 0.25, 250), row("sim-interactive", "none", 2, 0.000012, 0.006)]),
    ));
    assert.deepEqual(summarizeTyrAdmissionTiming({ beforeTexts: [before, before], afterTexts: [after, after], tyrVersion: "0.30.0" }), measured(
      outcome(0.00006, 0.01, 0, 0, [row("sim-interactive", "none", 6, 0.00006, 0.01)]),
      outcome(0.000024, 0.006, 0, 0, [row("sim-interactive", "none", 4, 0.000024, 0.006)]),
    ));
  });

  test("a reading that is missing counts as zero, and so does text that is not text", () => {
    const whole = measured(
      outcome(0.00004, 0.01, 0, 0, [row("sim-interactive", "none", 4, 0.00004, 0.01)]),
      outcome(0.000012, 0.006, 0, 0, [row("sim-interactive", "none", 2, 0.000012, 0.006)]),
    );
    assert.deepEqual(summarizeTyrAdmissionTiming({ afterTexts: [after], tyrVersion: "0.30.0" }), whole);
    assert.deepEqual(summarizeTyrAdmissionTiming({ beforeTexts: null, afterTexts: [after], tyrVersion: "0.30.0" }), whole);
    assert.deepEqual(summarizeTyrAdmissionTiming({ beforeTexts: [undefined, 5, null], afterTexts: [after, undefined, null, 7], tyrVersion: "0.27.0" }), whole);
  });

  test("a series without pool or class labels is filed under none, and other outcomes are left out", () => {
    const unlabeled = [
      'tyr_admission_decision_seconds_sum{outcome="admitted"} 0.002', 'tyr_admission_decision_seconds_count{outcome="admitted"} 2',
      'tyr_admission_queue_wait_seconds_sum{outcome="admitted"} 0.5', 'tyr_admission_queue_wait_seconds_count{outcome="admitted"} 2',
      'tyr_admission_decisions_total{outcome="admitted",priority="low"} 1', 'tyr_admission_decisions_total{outcome="admitted",priority="high"} 1',
      'tyr_admission_decisions_total{outcome="queued"} 9', 'tyr_admission_decision_seconds_count{outcome="queued"} 9', "tyr_admission_decision_seconds_count 4", "",
    ].join("\n");
    assert.deepEqual(summarizeTyrAdmissionTiming({ beforeTexts: [], afterTexts: [unlabeled], tyrVersion: "0.27.0" }), measured(
      outcome(0.002, 1, 0.5, 250, [row("none", "none", 2, 0.002, 1, 0.5, 250)]),
      outcome(0, null, 0, null, []),
    ));
  });

  test("an older Tyr without the histogram is not instrumented", () => {
    assert.deepEqual(summarizeTyrAdmissionTiming({ beforeTexts: [], afterTexts: [""], tyrVersion: "0.26.0" }), notInstrumented);
    assert.deepEqual(summarizeTyrAdmissionTiming({ beforeTexts: null, afterTexts: null, tyrVersion: "0.20.0" }), notInstrumented);
    assert.deepEqual(summarizeTyrAdmissionTiming({ tyrVersion: "0.1.0" }), notInstrumented);
    assert.deepEqual(summarizeTyrAdmissionTiming({}), notInstrumented);
  });

  test("a Tyr that should have the histogram and does not is an error", () => {
    assert.throws(() => summarizeTyrAdmissionTiming({ beforeTexts: [], afterTexts: [""], tyrVersion: "0.27.0" }),
      { message: "Tyr 0.27.0 claims admission timing support but exposed no decision histogram samples" });
    assert.throws(() => summarizeTyrAdmissionTiming({ tyrVersion: "0.27.1" }),
      { message: "Tyr 0.27.1 claims admission timing support but exposed no decision histogram samples" });
  });

  test("the three populations of a series must agree", () => {
    const series = "pool=sim-interactive\u001foutcome=rejected\u001fadmission_class=none";
    const queueShort = after.replace('queue_wait_seconds_count{admission_class="none",outcome="rejected",pool="sim-interactive"} 2',
      'queue_wait_seconds_count{admission_class="none",outcome="rejected",pool="sim-interactive"} 1');
    assert.throws(() => summarizeTyrAdmissionTiming({ beforeTexts: [before], afterTexts: [queueShort], tyrVersion: "0.27.0" }),
      { message: `Tyr admission timing population mismatch for ${series}: decision=2, queue=1, admission=2` });
    const admissionLong = after.replace('decisions_total{admission_class="none",outcome="admitted",pool="sim-interactive",priority="high"} 4',
      'decisions_total{admission_class="none",outcome="admitted",pool="sim-interactive",priority="high"} 5');
    assert.throws(() => summarizeTyrAdmissionTiming({ beforeTexts: [before], afterTexts: [admissionLong], tyrVersion: "0.27.0" }),
      { message: `Tyr admission timing population mismatch for ${series.replace("rejected", "admitted")}: decision=3, queue=3, admission=4` });
  });

  test("a counter that went backwards makes the run incomparable", () => {
    assert.throws(() => summarizeTyrAdmissionTiming({ beforeTexts: [after], afterTexts: [before], tyrVersion: "0.27.0" }), {
      message: "tyr_admission_decision_seconds_sum counter reset for pool=sim-interactive\u001foutcome=admitted\u001fadmission_class=none; run timing is not comparable",
    });
  });

  test("zero decisions is lost instrumentation on a Tyr that reports timing, and a plain zero otherwise", () => {
    assert.throws(() => summarizeTyrAdmissionTiming({ beforeTexts: [zero], afterTexts: [zero], tyrVersion: "0.27.0" }),
      { message: "Tyr 0.27.0 exposed admission timing but recorded zero decisions; this is lost instrumentation, not zero cost" });
    const nothing = measured(
      outcome(0, null, 0, null, [row("sim-interactive", "none", 0, 0, null)]),
      outcome(0, null, 0, null, [row("sim-interactive", "none", 0, 0, null)]),
    );
    assert.deepEqual(summarizeTyrAdmissionTiming({ beforeTexts: [zero], afterTexts: [zero], tyrVersion: "0.26.0" }), nothing);
    assert.deepEqual(summarizeTyrAdmissionTiming({ beforeTexts: [zero], afterTexts: [zero] }), nothing);
  });
});

describe("measureAdmissionClockOverhead", () => {
  test("reports the cost of four clock reads per decision and says it was not subtracted", () => {
    const overhead = measureAdmissionClockOverhead({ iterations: 2000 });
    assert.deepEqual(Object.keys(overhead), ["iterations", "runtimeTaxNsPerDecision", "reportedTimerFloorNs", "source", "subtractedFromDecisionMetric", "sink"]);
    assert.equal(overhead.iterations, 2000);
    assert.equal(overhead.source, "benchmark-host-four-hrtime-read-diagnostic");
    assert.equal(overhead.subtractedFromDecisionMetric, false);
    assert.ok(overhead.reportedTimerFloorNs > 0);
    assert.ok(overhead.runtimeTaxNsPerDecision >= 0);
    assert.ok(Number.isFinite(overhead.sink));
  });

  test("runs a hundred thousand iterations unless told otherwise", () => {
    assert.equal(measureAdmissionClockOverhead().iterations, 100_000);
  });
});
