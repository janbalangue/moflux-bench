import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ladderLines, parseSeeds, seedLine, tenantFairnessSummary } from "../demo/tenant-fairness-run-lib.ts";
import { classGrants, comparisonOf, handoffOf, ladderRowOf, lendingOf, seedRow } from "./tenant-fairness-support.ts";

// Every expected value and line here was recorded from the code as it stood in the JavaScript tenant-fairness script at v0.54.0.

describe("parseSeeds", () => {
  test("reads numbers and ranges separated by commas, in the order given", () => {
    assert.deepEqual(parseSeeds("1-5"), [1, 2, 3, 4, 5]);
    assert.deepEqual(parseSeeds("7"), [7]);
    assert.deepEqual(parseSeeds("3,1,2"), [3, 1, 2]);
    assert.deepEqual(parseSeeds("0"), [0]);
    assert.deepEqual(parseSeeds("2-2"), [2]);
  });

  test("keeps each seed once, and ignores spaces and empty parts", () => {
    assert.deepEqual(parseSeeds("1,1,2-3,3"), [1, 2, 3]);
    assert.deepEqual(parseSeeds(" 4 , 5-6 "), [4, 5, 6]);
    assert.deepEqual(parseSeeds("3,,4"), [3, 4]);
  });

  test("a part is read as JavaScript reads a number, so other notations of an integer pass", () => {
    assert.deepEqual(parseSeeds("1e2"), [100]);
    assert.deepEqual(parseSeeds("0x10"), [16]);
  });

  test("refuses what names no seed, and what is not a non-negative integer it can hold exactly", () => {
    for (const raw of ["", ",", " ", "abc", "1.5", "-1", "1,x", "1-", "1-3-5", "9007199254740993"]) {
      assert.throws(() => parseSeeds(raw), { message: "--seeds must contain non-negative integer seeds or ranges" }, JSON.stringify(raw));
    }
  });

  test("refuses a range that runs backward, by name", () => {
    assert.throws(() => parseSeeds("1,5-2"), { message: "invalid seed range 5-2" });
  });
});

describe("seedLine and ladderLines", () => {
  test("a seed's line gives each arm's premium goodput, the floor, the handoff and the proof", () => {
    assert.equal(seedLine(seedRow(1)),
      "seed 1: premium contended goodput 1.1 / 2.1 / 3.1 / 4.1 rps; adaptive noisy floor lent=true restored=true; class handoff=committed lease avoided=230001ms; proof=pass");
  });

  test("a floor that did not come back, a handoff that was not committed and a failed proof are said in the same places", () => {
    const row = seedRow(7, {
      lending: lendingOf(7, { noisyFloorRestored: false, restoredAtMs: null, restorationLatencyMs: null }),
      handoff: handoffOf(7, { handoffCommitted: false, committedBeforeLeaseExpiry: false, leaseAvoidedMs: null }),
    });
    assert.equal(seedLine(row),
      "seed 7: premium contended goodput 1.7 / 2.7 / 3.7 / 4.7 rps; adaptive noisy floor lent=true restored=false; class handoff=missing lease avoided=n/ams; proof=fail");
  });

  test("the ladder prints one line an arm, in the order the arms ran, with the arm's name padded", () => {
    assert.deepEqual(ladderLines({ unlent: ladderRowOf("unlent", 0), deadline: ladderRowOf("deadline", 14) }), [
      "  ladder unlent   slots=objective tokens=unlent_floor withheld=22000 tokens shed=0 requests (upstream reclamation not-claimed)",
      "  ladder deadline slots=enforced tokens=unlent_floor withheld=22000 tokens shed=14 requests (upstream reclamation not-claimed)",
    ]);
    assert.deepEqual(ladderLines({}), []);
  });
});

describe("tenantFairnessSummary", () => {
  const AT = "2026-12-01T00:00:00.000Z";
  const three = [3, 1, 2].map((seed) => seedRow(seed));

  test("records the runtime, the policy and the seeds in the order they ran, under the keys of schema 4", () => {
    const summary = tenantFairnessSummary(three, classGrants(), AT);
    assert.deepEqual(Object.keys(summary), [
      "schemaVersion", "benchmark", "generatedAt", "runtime", "policy", "seeds", "passed", "acceptance", "premium", "noisy", "classLending", "upstream429s", "results",
    ]);
    assert.deepEqual([summary.schemaVersion, summary.benchmark, summary.generatedAt, summary.seeds, summary.passed], [4, "tenant-fairness", AT, [3, 1, 2], true]);
    assert.deepEqual(summary.runtime, { tyr: "0.36.1", latchflo: "0.21.0", asyncBulkheadLlm: "3.19.1", asyncBulkheadTs: "1.0.1" });
    assert.deepEqual(summary.policy, classGrants());
  });

  test("gives the median over the seeds of each arm's premium and noisy outcome, and totals of what is counted", () => {
    const summary = tenantFairnessSummary(three, classGrants(), AT);
    assert.deepEqual(summary.premium, {
      sharedSuccessRateMedian: 0.52, ceilingsSuccessRateMedian: 0.72, protectedSuccessRateMedian: 0.92, adaptiveSuccessRateMedian: 0.97,
      sharedContendedGoodputRpsMedian: 1.2, ceilingsContendedGoodputRpsMedian: 2.2, protectedContendedGoodputRpsMedian: 3.2, adaptiveContendedGoodputRpsMedian: 4.2,
      protectedVsSharedTtftRatioMedian: 0.5, protectedVsCeilingsTtftRatioMedian: 0.62,
      // Seed 2 has no ratio, so this is the upper of the two that are left.
      adaptiveVsProtectedTtftRatioMedian: 0.83,
      adaptiveVsProtectedGoodputRatioMedian: 1.12, adaptiveVsSharedGoodputRatioMedian: 5,
    });
    assert.deepEqual(summary.noisy, {
      sharedSuccessRateMedian: 0.3, ceilingsSuccessRateMedian: 0.4, protectedSuccessRateMedian: 0.5, adaptiveSuccessRateMedian: 0.6,
      protectedContendedCompletionsMedian: 32, adaptiveContendedCompletionsMedian: 42,
      ceilingsLocalRejectsTotal: 21, protectedLocalRejectsTotal: 36, adaptiveLocalRejectsTotal: 51,
    });
    assert.deepEqual(summary.upstream429s, { sharedTotal: 0, ceilingsTotal: 0, protectedTotal: 0, adaptiveTotal: 0 });
  });

  test("counts the seeds whose floor was lent, asked back and restored, and whose handoff beat the lease", () => {
    const { perSeed, ...counts } = tenantFairnessSummary(three, classGrants(), AT).classLending;
    assert.deepEqual(counts, {
      seedsWithNoisyFloorLent: 3, seedsWithNoisyDemandAfterLending: 3, seedsWithNoisyFloorRestored: 3, seedsWithHardCeilingsPreservedWhileLent: 3,
      restorationLatencyMsMedian: 1200, seedsWithPreExpiryClassHandoff: 3, leaseAvoidedMsMedian: 230_002,
    });
    assert.deepEqual(perSeed, three.map((row) => ({ seed: row.seed, ...row.adaptiveLending, handoff: row.adaptiveHandoff })));
    assert.deepEqual(Object.keys(perSeed[0]).slice(0, 2).concat(Object.keys(perSeed[0]).at(-1) ?? ""), ["seed", "sampleCount", "handoff"]);
  });

  test("keeps every seed's proof as its acceptance, and its row without the proof as its result", () => {
    const summary = tenantFairnessSummary(three, classGrants(), AT);
    assert.deepEqual(summary.acceptance, three.map((row) => ({ seed: row.seed, ...row.proof })));
    assert.deepEqual(Object.keys(summary.acceptance[0]), ["seed", "passed", "checks", "observations"]);
    assert.deepEqual(summary.results, three.map((row) => ({ seed: row.seed, comparison: row.comparison, adaptiveLending: row.adaptiveLending, adaptiveHandoff: row.adaptiveHandoff })));
  });

  test("one failed seed fails the sweep, and a seed without a value is left out of that value's median", () => {
    const failed = seedRow(7, {
      ladder: true,
      comparison: comparisonOf(7, { shared: 3, ceilings: 1, protected: 0, adaptive: 2 }),
      lending: lendingOf(7, { noisyFloorRestored: false, restoredAtMs: null, restorationLatencyMs: null }),
      handoff: handoffOf(7, { handoffCommitted: false, committedBeforeLeaseExpiry: false, leaseAvoidedMs: null }),
    });
    const summary = tenantFairnessSummary([seedRow(4, { ladder: true }), failed], classGrants(), AT);
    assert.equal(summary.passed, false);
    assert.deepEqual(summary.acceptance.map((row) => [row.seed, row.passed]), [[4, true], [7, false]]);
    // With two seeds the median is the upper one.
    assert.deepEqual([summary.premium.sharedSuccessRateMedian, summary.premium.adaptiveContendedGoodputRpsMedian], [0.57, 4.7]);
    const { perSeed, ...counts } = summary.classLending;
    assert.deepEqual(counts, {
      seedsWithNoisyFloorLent: 2, seedsWithNoisyDemandAfterLending: 2, seedsWithNoisyFloorRestored: 1, seedsWithHardCeilingsPreservedWhileLent: 2,
      restorationLatencyMsMedian: 1400, seedsWithPreExpiryClassHandoff: 1, leaseAvoidedMsMedian: 230_004,
    });
    assert.equal(perSeed.length, 2);
    assert.deepEqual(summary.upstream429s, { sharedTotal: 3, ceilingsTotal: 1, protectedTotal: 0, adaptiveTotal: 2 });
  });

  test("a sweep that ran the ladder has its roll-up before the results, and each seed's ladder in its result", () => {
    const rows = [seedRow(4, { ladder: true }), seedRow(7, { ladder: true })];
    const summary = tenantFairnessSummary(rows, classGrants(), AT);
    assert.deepEqual(Object.keys(summary).slice(-3), ["upstream429s", "restorationLadder", "results"]);
    assert.ok("restorationLadder" in summary && summary.restorationLadder);
    assert.deepEqual(Object.keys(summary.restorationLadder.arms), ["deadline", "unlent"]);
    assert.deepEqual(summary.restorationLadder.arms.deadline, {
      seeds: 2, pool: "sim-deadline", admissionSlotEnforceability: "enforced", upstreamEnforceability: "unlent_floor", seedsWithSlotDeadlineObserved: 2,
      seedsWithUnlentTokensObserved: 2, requestsShedTotal: 31, requestsShedMedian: 15.5, tokensWithheldFromBorrowing: 22_000, silentTruncationRateMedian: 1,
      upstreamReclamation: "not-claimed",
    });
    assert.deepEqual([summary.restorationLadder.arms.unlent.requestsShedTotal, summary.restorationLadder.arms.unlent.silentTruncationRateMedian], [0, null]);
    assert.deepEqual(summary.results.map((row) => Object.keys(row)), [
      ["seed", "comparison", "adaptiveLending", "adaptiveHandoff", "restorationLadder"],
      ["seed", "comparison", "adaptiveLending", "adaptiveHandoff", "restorationLadder"],
    ]);
    assert.deepEqual(summary.results[1], { seed: 7, comparison: rows[1].comparison, adaptiveLending: rows[1].adaptiveLending, adaptiveHandoff: rows[1].adaptiveHandoff, restorationLadder: rows[1].restorationLadder });
  });

  test("a ladder on some seeds only is rolled up over those, and the other results carry none", () => {
    const summary = tenantFairnessSummary([seedRow(1), seedRow(2, { ladder: true })], classGrants(), AT);
    assert.ok("restorationLadder" in summary && summary.restorationLadder);
    assert.equal(summary.restorationLadder.arms.deadline.seeds, 1);
    assert.deepEqual(summary.results.map((row) => "restorationLadder" in row), [false, true]);
  });

  test("no rows give a sweep that passed nothing: no medians, zero totals", () => {
    const summary = tenantFairnessSummary([], classGrants(), AT);
    assert.deepEqual([summary.seeds, summary.passed, summary.acceptance, summary.results], [[], true, [], []]);
    assert.deepEqual([...new Set(Object.values(summary.premium))], [null]);
    assert.deepEqual(summary.noisy, {
      sharedSuccessRateMedian: null, ceilingsSuccessRateMedian: null, protectedSuccessRateMedian: null, adaptiveSuccessRateMedian: null,
      protectedContendedCompletionsMedian: null, adaptiveContendedCompletionsMedian: null, ceilingsLocalRejectsTotal: 0, protectedLocalRejectsTotal: 0, adaptiveLocalRejectsTotal: 0,
    });
    assert.deepEqual(summary.classLending, {
      seedsWithNoisyFloorLent: 0, seedsWithNoisyDemandAfterLending: 0, seedsWithNoisyFloorRestored: 0, seedsWithHardCeilingsPreservedWhileLent: 0,
      restorationLatencyMsMedian: null, seedsWithPreExpiryClassHandoff: 0, leaseAvoidedMsMedian: null, perSeed: [],
    });
    assert.equal("restorationLadder" in summary, false);
  });
});
