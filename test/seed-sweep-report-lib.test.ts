import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { buildSweepSummary } from "../demo/seed-sweep-lib.ts";
import { printAggregate } from "../demo/seed-sweep-report-lib.ts";
import type { SweepArmSummary, SweepRecord } from "../types/sweep.ts";
import {
  HEADROOM_28_4, adaptiveArm, adaptiveCapacity, adaptiveLending, armSummary, mofluxRecords, safeHandoff, scenario,
} from "./sweep-support.ts";

// Every expected line and row here was recorded from printAggregate as it stood in the JavaScript seed-sweep script at v0.54.0.

type SweepSummary = ReturnType<typeof buildSweepSummary>;

/**
 * What the printer handed to the console, in order: a heading as its text,
 * without colors or indentation, and a table as its rows.
 */
function printed(t: TestContext, summary: SweepSummary, fault = false): (string | Record<string, unknown>[])[] {
  const calls: (string | Record<string, unknown>[])[] = [];
  const log = t.mock.method(console, "log", (line: unknown) => { calls.push(String(line).replace(/\u001b\[\d+m/g, "").trim()); });
  const table = t.mock.method(console, "table", (rows: Record<string, unknown>[]) => { calls.push(rows); });
  try { printAggregate(summary, { fault }); } finally { log.mock.restore(); table.mock.restore(); }
  return calls;
}

/** An arm whose interactive class says how many of its local rejections the token budget decided. */
const binding = (arm: SweepArmSummary, budgetLimited: number): SweepArmSummary => ({
  ...arm,
  classes: { ...arm.classes, interactive: { ...arm.classes.interactive, bindingConstraint: { budgetLimited, concurrencyLimited: 3 } } },
});

/** Three seeds of a paired sweep with two control arms, a headroom policy, lending and every comparison. */
const compareRecords: SweepRecord[] = [1, 2, 3].map((seed) => ({
  seed,
  baseline: binding(armSummary(seed, { successRate: 0.6 + seed / 100, success: 6, p95: 2000, upstream429s: 10 + seed }), 0),
  moflux: binding(adaptiveArm(seed, {
    capacity: adaptiveCapacity({ headroomLending: HEADROOM_28_4 }),
    lending: adaptiveLending(safeHandoff({ appliedCapacity: { noAppliedOverallocation: true, observedHeadroomTransfer: seed !== 2 } }), { headroomLendingObserved: true }),
  }), seed),
  controlArms: {
    staticCap: binding(armSummary(seed, { successRate: 0.7, p95: 1500 }), 0),
    redis: binding(armSummary(seed, { successRate: 0.75, p95: 1400 }), seed === 1 ? 4 : 0),
  },
  comparison: { metrics: {
    interactiveSuccessPercentagePointChange: 20 + seed, interactiveGoodputChangePercent: 25, interactiveP95LatencyChangePercent: -40,
    interactiveTailInflationChangePercent: -35.5, upstream429Baseline: 10 + seed, upstream429Moflux: 0,
  } },
  armComparisons: { mofluxVersus: {
    staticCap: { interactiveSuccessPercentagePointChange: 5, interactiveGoodputChangePercent: 4, interactiveP95LatencyChangePercent: -10, interactiveTtftP95ChangePercent: -3, batchSuccessPercentagePointChange: -2 },
    redis: { interactiveSuccessPercentagePointChange: -1.5, interactiveGoodputChangePercent: seed, interactiveP95LatencyChangePercent: 2.25, interactiveTtftP95ChangePercent: 0, batchSuccessPercentagePointChange: 1 },
  } },
  scenario: scenario(seed),
  arms: {},
}));
const compare = () => buildSweepSummary({ mode: "compare", fault: false, seeds: [1, 2, 3], records: compareRecords });

const armRow = (arm: string, success: string, p95: string, upstream429: string, batch = "50.0% [50.0%–50.0%]", goodput = "0.80 r/s [0.80 r/s–0.80 r/s]") => ({
  arm, "int success": success, "int goodput": goodput, "int p95": p95, "TTFT p95": "0.20s [0.20s–0.20s]", "upstream 429": upstream429, "batch success": batch,
});

/** The lending table of the fixtures: every seed lent, restored and proved its successor grant. */
const lendingRow = (seeds: number, headroom: [number, number]) => ({
  "occupancy proof": `${seeds}/${seeds} seeds`,
  "controller proof": `${seeds}/${seeds} seeds`,
  "headroom controller": `${headroom[0]}/${seeds} seeds`,
  "headroom data plane": `${headroom[1]}/${seeds} seeds`,
  "exact successor proof": `${seeds}/${seeds} seeds`,
  "floor restored": `${seeds}/${seeds} seeds`,
  "controller restored": `${seeds}/${seeds} seeds`,
  "Tyr restored": `${seeds}/${seeds} seeds`,
  "duplicate drain ACKs": "n/a",
  "borrowed slots": "4 [4–4]",
  "restore duration": "500ms [500ms–500ms]",
  "batch admission lower": "50ms [50ms–50ms]",
  "batch admission upper": "150ms [150ms–150ms]",
  "batch response headers": "750ms [750ms–750ms]",
  "batch completion gap": "n/a",
  "demand → drain": "100ms [100ms–100ms]",
  "drain → ack": "150ms [150ms–150ms]",
  "ack → commit": "200ms [200ms–200ms]",
  "commit → admission upper": "150ms [150ms–150ms]",
  "demand → admission upper": "600ms [600ms–600ms]",
  "commit → response headers": "250ms [250ms–250ms]",
  "old-lease lead (+ before)": "-200ms [-200ms–-200ms]",
  "successor safety remaining": "59300ms [59300ms–59300ms]",
});

/** The adaptive gate's table when every count is `passed` of `seeds`, apart from the ones named. */
const adaptiveRow = (seeds: number, overrides: Record<string, string> = {}) => ({
  "policy exact": "yes",
  "passed seeds": `${seeds}/${seeds}`,
  "zero upstream 429": `${seeds}/${seeds}`,
  "interactive ≥90%": `${seeds}/${seeds}`,
  "batch ≥ floor": `${seeds}/${seeds}`,
  "occupancy proof": `${seeds}/${seeds}`,
  "controller proof": `${seeds}/${seeds}`,
  "floor restored": `${seeds}/${seeds}`,
  "controller restored": `${seeds}/${seeds}`,
  "Tyr restored": `${seeds}/${seeds}`,
  "handoff": `${seeds}/${seeds}`,
  "committed": `${seeds}/${seeds}`,
  "safe order": `${seeds}/${seeds}`,
  "exact provenance": `${seeds}/${seeds}`,
  "exact successor proof": `${seeds}/${seeds}`,
  "admission after commit": `${seeds}/${seeds}`,
  "admission inconclusive": `0/${seeds}`,
  "admission violations": `0/${seeds}`,
  "no double allocation": `${seeds}/${seeds}`,
  "within safety deadline": `${seeds}/${seeds}`,
  "before old lease expiry": `0/${seeds}`,
  "batch served": `${seeds}/${seeds}`,
  ...overrides,
});

const tokenRow = { reserved: "1000 [1000–1000]", refunded: "200 [200–200]", "gross recovery": "20.0% [20.0%–20.0%]", "net recovery": "n/a" };

describe("printAggregate", () => {
  test("a paired sweep prints its arms, then every comparison, proof and accounting its summary carries", (t) => {
    assert.deepEqual(printed(t, compare()), [
      "── AGGREGATE: median [min–max] across 3 seeds",
      [
        armRow("No control", "62.0% [61.0%–63.0%]", "2.00s [2.00s–2.00s]", "12 [11–13]", undefined, "0.60 r/s [0.60 r/s–0.60 r/s]"),
        armRow("Static cap (arm 2)", "70.0% [70.0%–70.0%]", "1.50s [1.50s–1.50s]", "0 [0–0]"),
        armRow("Redis coord (arm 4)", "75.0% [75.0%–75.0%]", "1.40s [1.40s–1.40s]", "0 [0–0]"),
        armRow("MoFlux", "95.0% [95.0%–95.0%]", "1.20s [1.20s–1.20s]", "0 [0–0]", "12.0% [12.0%–12.0%]"),
      ],
      "Did the token budget decide any admission?",
      [
        { arm: "No control", "budget-limited rejects": 0, "seeds exercised": "0/3", "token-aware": "NO" },
        { arm: "Static cap (arm 2)", "budget-limited rejects": 0, "seeds exercised": "0/3", "token-aware": "NO" },
        { arm: "Redis coord (arm 4)", "budget-limited rejects": 4, "seeds exercised": "1/3", "token-aware": "yes" },
        { arm: "MoFlux", "budget-limited rejects": 6, "seeds exercised": "3/3", "token-aware": "yes" },
      ],
      "No control, Static cap (arm 2) never had an admission refused by the token budget. Nothing in their comparison is attributable to token-aware admission.",
      "MoFlux versus each alternative — paired per seed, then medianed",
      [
        { versus: "Static cap (arm 2)", "int success": "+5.0 pp [+5.0 pp–+5.0 pp]", "int goodput": "+4.0% [+4.0%–+4.0%]", "int p95": "-10.0% [-10.0%–-10.0%]", "TTFT p95": "-3.0% [-3.0%–-3.0%]", "batch success": "-2.0 pp [-2.0 pp–-2.0 pp]" },
        { versus: "Redis coord (arm 4)", "int success": "-1.5 pp [-1.5 pp–-1.5 pp]", "int goodput": "+2.0% [+1.0%–+3.0%]", "int p95": "+2.3% [+2.3%–+2.3%]", "TTFT p95": "+0.0% [+0.0%–+0.0%]", "batch success": "+1.0 pp [+1.0 pp–+1.0 pp]" },
      ],
      "Paired MoFlux change versus its same-seed baseline",
      [{ "success Δ": "+22.0 pp [+21.0 pp–+23.0 pp]", "goodput Δ": "+25.0% [+25.0%–+25.0%]", "p95 Δ": "-40.0% [-40.0%–-40.0%]", "tail-ratio Δ": "-35.5% [-35.5%–-35.5%]", "baseline 429": "12 [11–13]", "MoFlux 429": "0 [0–0]" }],
      "Token reservation reconciliation",
      [tokenRow],
      "Adaptive 28/4 acceptance gate — adaptive-headroom-28-4",
      [adaptiveRow(3)],
      "Active-demand headroom policy",
      [{
        lender: "sim-interactive", "min concurrency headroom": 4, "min token headroom": 4000, "sustain window": "3000ms", "max concurrency lend": 2,
        "max token lend": 10000, "controller exercised": "3/3 seeds", "data-plane exercised": "2/3 seeds", "joint proof": "2/3 seeds",
      }],
      "Demand-aware lending proof",
      [lendingRow(3, [3, 2])],
    ]);
  });

  test("headings are bold, the first one green on a line of its own, and each is indented under it", (t) => {
    const lines: string[] = [];
    const log = t.mock.method(console, "log", (line: unknown) => { lines.push(String(line)); });
    const table = t.mock.method(console, "table", () => {});
    try { printAggregate(compare(), { fault: false }); } finally { log.mock.restore(); table.mock.restore(); }
    assert.equal(lines[0], "\n\u001b[32m\u001b[1m── AGGREGATE: median [min–max] across 3 seeds\u001b[0m");
    assert.equal(lines[1], "\u001b[1m   Did the token budget decide any admission?\u001b[0m");
    assert.match(lines[2], /^\u001b\[33m {3}No control, Static cap \(arm 2\) never had .* token-aware admission\.\u001b\[0m$/);
  });

  test("a baseline-only sweep prints one arm and nothing else, and says seed in the singular", (t) => {
    const summary = buildSweepSummary({ mode: "baseline", fault: false, seeds: [4], records: [{ seed: 4, baseline: armSummary(4), scenario: scenario(4) }] });
    assert.deepEqual(printed(t, summary), [
      "── AGGREGATE: median [min–max] across 1 seed",
      [armRow("No control", "80.0% [80.0%–80.0%]", "1.20s [1.20s–1.20s]", "0 [0–0]")],
    ]);
  });

  test("a sweep run with a replica fault says so in the MoFlux arm's title", (t) => {
    const rows = printed(t, compare(), true)[1];
    assert.ok(Array.isArray(rows));
    assert.deepEqual(rows.map((row) => row.arm), ["No control", "Static cap (arm 2)", "Redis coord (arm 4)", "MoFlux + fault"]);
  });

  test("a failed adaptive proof is printed with the seeds that failed it and why", (t) => {
    const records = mofluxRecords([1, 2], (seed) => adaptiveArm(seed, { batchSuccess: seed === 1 ? 4 : 1, interactive429s: seed === 2 ? 3 : 0 }));
    assert.deepEqual(printed(t, buildSweepSummary({ mode: "moflux", fault: false, seeds: [1, 2], records })), [
      "── AGGREGATE: median [min–max] across 2 seeds",
      [armRow("MoFlux", "95.0% [95.0%–95.0%]", "1.20s [1.20s–1.20s]", "2 [0–3]", "12.0% [12.0%–12.0%]")],
      "Token reservation reconciliation",
      [tokenRow],
      "Adaptive 28/4 acceptance gate — adaptive-28-4",
      [adaptiveRow(2, { "passed seeds": "1/2", "zero upstream 429": "1/2", "batch ≥ floor": "1/2" })],
      "Adaptive proof failed: seed 2: 3 upstream 429s, batch completions 1 < protected floor 4",
      "Demand-aware lending proof",
      [lendingRow(2, [0, 0])],
    ]);
  });

  test("where idle occupancy is not required, its count is marked as a diagnostic", (t) => {
    const summary = buildSweepSummary({ mode: "moflux", fault: false, seeds: [1], adaptiveProofContext: "headroom-compare", records: mofluxRecords([1]) });
    const calls = printed(t, summary);
    assert.equal(calls[4], "Adaptive 28/4 acceptance gate — adaptive-28-4");
    assert.deepEqual(calls[5], [adaptiveRow(1, { "occupancy proof": "1/1 (diagnostic)" })]);
  });

  test("an arm the printer has no title for is printed under its key", (t) => {
    const records: SweepRecord[] = [{ seed: 1, baseline: binding(armSummary(1), 0), controlArms: { custom: binding(armSummary(1), 2) }, scenario: scenario(1), arms: {} }];
    const calls = printed(t, buildSweepSummary({ mode: "compare", fault: false, seeds: [1], records }));
    assert.ok(Array.isArray(calls[1]) && Array.isArray(calls[3]));
    assert.deepEqual(calls[1].map((row) => row.arm), ["No control", "custom"]);
    assert.deepEqual(calls[3].map((row) => row.arm), ["No control", "custom"]);
    assert.equal(calls[4], "No control never had an admission refused by the token budget. Nothing in their comparison is attributable to token-aware admission.");
  });

  test("a part the summary does not have is left out, and a metric it does not have reads n/a", (t) => {
    const summary = compare();
    const bare: SweepSummary = {
      ...summary,
      controlArms: [],
      tokenAwareness: {},
      adaptiveProof: null,
      headroomPolicy: null,
      aggregate: { ...summary.aggregate, arms: { baseline: null, moflux: { interactiveSuccessRate: null } }, mofluxVersus: {}, paired: null, tokenAccounting: null, lending: null },
    };
    assert.deepEqual(printed(t, bare), [
      "── AGGREGATE: median [min–max] across 3 seeds",
      [{ arm: "MoFlux", "int success": "n/a", "int goodput": "n/a", "int p95": "n/a", "TTFT p95": "n/a", "upstream 429": "n/a", "batch success": "n/a" }],
    ]);
  });

  test("a headroom policy without its configuration prints the counts and an unknown lender", (t) => {
    const summary = compare();
    assert.ok(summary.headroomPolicy);
    const calls = printed(t, { ...summary, headroomPolicy: { ...summary.headroomPolicy, lenderPool: null, config: null } });
    const at = calls.indexOf("Active-demand headroom policy");
    assert.deepEqual(calls[at + 1], [{
      lender: "unknown", "min concurrency headroom": undefined, "min token headroom": undefined, "sustain window": "undefinedms", "max concurrency lend": undefined,
      "max token lend": undefined, "controller exercised": "3/3 seeds", "data-plane exercised": "2/3 seeds", "joint proof": "2/3 seeds",
    }]);
  });
});
