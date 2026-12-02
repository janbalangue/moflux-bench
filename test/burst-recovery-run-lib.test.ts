import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { burstPairPlan } from "../demo/burst-recovery-lib.ts";
import { readBurstRun, readBurstTrial } from "../demo/burst-recovery-run-lib.ts";
import { burstFixture, failedGates } from "./burst-support.ts";
import type { BurstFixture } from "./burst-support.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temp = mkdtempSync(path.join(tmpdir(), "moflux-burst-run-"));
after(() => rmSync(temp, { recursive: true, force: true }));

/** A new run directory holding `plan.json`. */
function newRun(name: string, manifest: unknown): string {
  const run = path.join(temp, name);
  mkdirSync(run);
  writeFileSync(path.join(run, "plan.json"), JSON.stringify(manifest));
  return run;
}

/** Writes one trial's files the way `demo/vllm-contention.mjs` leaves them. */
function saveTrial(run: string, trial: BurstFixture, summary: object = {}): string {
  const directory = path.join(run, "trials", `${trial.variant}-seed-${trial.seed}`);
  mkdirSync(directory, { recursive: true });
  const save = (name: string, value: unknown) => writeFileSync(path.join(directory, name), JSON.stringify(value));
  save("summary.json", { experiment: { protocol: trial.protocol, variant: trial.variant, seeds: [trial.seed] },
    runtime: { generatedAt: "2026-10-08T03:01:04.020Z", model: "pinned", vllm: "0.29.0" }, results: [{ arms: { moflux: trial.armSummary } }], ...summary });
  save(`moflux-seed-${trial.seed}.json`, trial.loadgen);
  save(`trace-seed-${trial.seed}.json`, trial.trace);
  save(`moflux-telemetry-seed-${trial.seed}.json`, { managed: trial.managed });
  if (trial.preflight) save(`burst-preflight-seed-${trial.seed}.json`, trial.preflight);
  writeFileSync(path.join(directory, "backend-events-1-moflux.jsonl"), trial.backendEvents.map((event) => JSON.stringify(event)).join("\n"));
  return directory;
}

const pilot = newRun("pilot", { protocol: "burst-recovery-v4", pilot: true, plan: burstPairPlan([3]) });
const shortTrial = saveTrial(pilot, burstFixture("short", 3));
saveTrial(pilot, burstFixture("long", 3));

describe("readBurstTrial", () => {
  test("analyzes a trial from the files in its directory", () => {
    const trial = readBurstTrial(shortTrial, 3, "short");
    assert.deepEqual(Object.keys(trial), ["seed", "variant", "runtime", "analysis"]);
    assert.deepEqual([trial.seed, trial.variant, trial.analysis?.valid, trial.analysis?.protocol], [3, "short", true, "burst-recovery-v4"]);
    assert.ok(trial.analysis?.valid);
    // The MoFlux arm's own pool and port are used, whatever the samples were recorded under.
    assert.deepEqual([trial.analysis.provenance.pool, trial.analysis.provenance.replicas[0].port, trial.analysis.returnCohort.offered,
      trial.analysis.remainingLifetimeMedianMs], ["vllm-moflux", 18126, 91, 6_000]);
  });

  test("keeps the pinned runtime without the time the summary was written", () => {
    assert.deepEqual(readBurstTrial(shortTrial, 3, "short").runtime, { model: "pinned", vllm: "0.29.0" });
  });

  test("refuses a directory that holds another trial", () => {
    const mismatch = { message: "trial protocol/variant/seed mismatch" };
    assert.throws(() => readBurstTrial(shortTrial, 4, "short"), mismatch);
    assert.throws(() => readBurstTrial(shortTrial, 3, "long"), mismatch);
    assert.throws(() => readBurstTrial(shortTrial, 3, "short", "burst-recovery-v3"), mismatch);
  });

  test("carries the reason a trial stopped", () => {
    const run = newRun("stopped-late", { protocol: "burst-recovery-v4", pilot: true, plan: burstPairPlan([3]) });
    const directory = saveTrial(run, burstFixture("short", 3), { error: "run interrupted by SIGINT" });
    const trial = readBurstTrial(directory, 3, "short");
    assert.deepEqual([Object.keys(trial), trial.error, trial.analysis?.valid], [["seed", "variant", "runtime", "analysis", "error"], "run interrupted by SIGINT", true]);
  });

  test("needs exactly one scheduler event file for the MoFlux arm", () => {
    const run = newRun("events", { protocol: "burst-recovery-v1", pilot: true, plan: burstPairPlan([3]) });
    const directory = saveTrial(run, burstFixture("short", 3, "burst-recovery-v1"));
    // The priority arm's log is not the MoFlux arm's.
    writeFileSync(path.join(directory, "backend-events-1-vllm-priority.jsonl"), "");
    assert.equal(readBurstTrial(directory, 3, "short", "burst-recovery-v1").analysis?.valid, true);
    writeFileSync(path.join(directory, "backend-events-2-moflux.jsonl"), "");
    assert.throws(() => readBurstTrial(directory, 3, "short", "burst-recovery-v1"), { message: "expected exactly one scheduler event file" });
    rmSync(path.join(directory, "backend-events-1-moflux.jsonl"));
    rmSync(path.join(directory, "backend-events-2-moflux.jsonl"));
    assert.throws(() => readBurstTrial(directory, 3, "short", "burst-recovery-v1"), { message: "expected exactly one scheduler event file" });
  });

  test("a trial without a preflight file is analyzed without one", () => {
    const run = newRun("no-preflight", { protocol: "burst-recovery-v4", pilot: true, plan: burstPairPlan([3]) });
    const { preflight, ...trial } = burstFixture("short", 3);
    assert.ok(preflight);
    assert.deepEqual(failedGates(readBurstTrial(saveTrial(run, trial), 3, "short").analysis ?? { gates: [] }), ["preflightReady"]);
  });
});

describe("readBurstRun", () => {
  test("reads every planned trial and summarizes the pairs", () => {
    const before = Date.now();
    const run = readBurstRun(pilot);
    assert.deepEqual(Object.keys(run), ["schemaVersion", "benchmark", "generatedAt", "question", "experiment", "protocol", "pilot", "pairs", "manipulation",
      "proof", "passed", "pairedMedians", "evidenceLimits", "runs", "results"]);
    assert.deepEqual([run.schemaVersion, run.benchmark, run.protocol, run.pilot, run.passed], [1, "vllm-metal-burst-recovery", "burst-recovery-v4", true, false]);
    assert.ok(Date.parse(run.generatedAt) >= before && Date.parse(run.generatedAt) <= Date.now());
    assert.equal(run.question, "Does current MoFlux stop new borrowing on protected return, and how does remaining borrower work affect recovery?");
    assert.deepEqual(run.experiment, { protocol: "burst-recovery-v4", plan: [{ seed: 3, order: ["short", "long"] }], pilot: true,
      policy: "unlent-concurrency-1", manipulatedField: "batch-setup-[2-3].maxTokens: short=64,long=192; batch-setup-1=64" });
    assert.deepEqual(run.manipulation, { passed: true, requiredRemainingLifetimeDeltaMs: 5_000, remainingLifetimeDeltaMedianMs: 10_000 });
    assert.deepEqual(run.proof, { passed: false, status: "pilot", plannedPairs: 1, matchedPairs: 1, allPairsMatched: true, runtimeStable: true });
    assert.deepEqual(run.evidenceLimits, ["Exploratory paired workloads, no competitor or new policy.",
      "Observed transition brackets are not exact controller/application times.",
      "Admission recovery does not establish physical engine capacity reclamation."]);
    assert.deepEqual(run.results.map((trial) => [trial.seed, trial.variant, trial.analysis?.valid, trial.runtime]),
      [[3, "short", true, { model: "pinned", vllm: "0.29.0" }], [3, "long", true, { model: "pinned", vllm: "0.29.0" }]]);
    assert.equal(run.pairs[0].short, run.results[0]);
  });

  test("names each trial's summary by its path from the repository", () => {
    assert.deepEqual(readBurstRun(pilot).runs, ["short", "long"].map((variant) => ({ seed: 3, variant,
      arms: { moflux: path.relative(ROOT, path.join(pilot, "trials", `${variant}-seed-3`, "summary.json")).split(path.sep).join("/") } })));
  });

  test("a trial whose files are missing stands in as unreadable, with the reason", () => {
    const run = readBurstRun(newRun("unstarted", { protocol: "burst-recovery-v4", pilot: false, plan: burstPairPlan([1, 2]) }));
    assert.deepEqual(run.results.map((trial) => [trial.seed, trial.variant]), [[1, "short"], [1, "long"], [2, "long"], [2, "short"]]);
    for (const trial of run.results) {
      assert.match(String(trial.error), /^ENOENT: no such file or directory, open '.*summary\.json'$/u);
      assert.deepEqual(trial.analysis, { valid: false, gates: [{ name: "rawTrialReadable", passed: false, observed: trial.error }] });
      assert.equal("runtime" in trial, false);
    }
    assert.deepEqual([run.passed, run.proof], [false, { passed: false, status: "inconclusive", plannedPairs: 2, matchedPairs: 0, allPairsMatched: false, runtimeStable: false }]);
  });

  test("a trial stopped before it wrote telemetry reports why it stopped", () => {
    const directory = newRun("stopped-early", { protocol: "burst-recovery-v4", pilot: true, plan: burstPairPlan([3]) });
    mkdirSync(path.join(directory, "trials", "short-seed-3"), { recursive: true });
    writeFileSync(path.join(directory, "trials", "short-seed-3", "summary.json"), JSON.stringify({
      experiment: { protocol: "burst-recovery-v4", variant: "short", seeds: [3] }, runtime: {}, error: "burst host preflight did not become ready" }));
    const [stopped, unstarted] = readBurstRun(directory).results;
    assert.equal(stopped.error, "burst host preflight did not become ready");
    assert.match(String(stopped.analysis?.gates[0].observed), /^ENOENT: no such file or directory, open '.*moflux-telemetry-seed-3\.json'$/u);
    assert.match(String(unstarted.error), /^ENOENT/u);
  });

  test("an earlier protocol's run is analyzed with that protocol's trace and gates", () => {
    const directory = newRun("historical", { protocol: "burst-recovery-v1", pilot: true, plan: burstPairPlan([3]) });
    for (const variant of ["short", "long"]) saveTrial(directory, burstFixture(variant, 3, "burst-recovery-v1"));
    const run = readBurstRun(directory);
    assert.deepEqual([run.protocol, run.proof.status, run.manipulation.passed], ["burst-recovery-v1", "pilot", true]);
    for (const trial of run.results) {
      assert.deepEqual([trial.analysis?.valid, trial.analysis?.protocol, trial.analysis?.gates.length], [true, "burst-recovery-v1", 17]);
    }
  });

  test("refuses a manifest that is not a burst-recovery plan", () => {
    const plan = burstPairPlan([1, 2]);
    const manifests: unknown[] = [
      { protocol: "burst-recovery-v5", pilot: true, plan },
      { protocol: "burst-recovery-v4", pilot: true },
      { protocol: "burst-recovery-v4", pilot: true, plan: [] },
      { protocol: "burst-recovery-v4", pilot: "yes", plan },
      { protocol: "burst-recovery-v4", pilot: true, plan: [plan[0], plan[0]] },
      { protocol: "burst-recovery-v4", pilot: true, plan: [{ seed: -1, order: ["short", "long"] }] },
      { protocol: "burst-recovery-v4", pilot: true, plan: [{ seed: 1.5, order: ["short", "long"] }] },
      { protocol: "burst-recovery-v4", pilot: true, plan: [{ seed: 1 }] },
      { protocol: "burst-recovery-v4", pilot: true, plan: [{ seed: 1, order: ["short"] }] },
      { protocol: "burst-recovery-v4", pilot: true, plan: [{ seed: 1, order: ["short", "short"] }] },
    ];
    manifests.forEach((manifest, index) => {
      assert.throws(() => readBurstRun(newRun(`manifest-${index}`, manifest)), { message: "invalid burst recovery run manifest" }, JSON.stringify(manifest));
    });
    assert.throws(() => readBurstRun(path.join(temp, "no-such-run")), { code: "ENOENT" });
  });
});
