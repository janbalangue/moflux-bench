#!/usr/bin/env node
/**
 * Verifies the local contention harness without Docker, Ollama, or weights.
 *
 * Everything that decides what the benchmark measures — the trace, the arm
 * partitions, the invariant arithmetic, the acceptance gates, and the shape of
 * the published evidence — is pure, and is checked here against fixtures. The
 * one thing a fixture cannot check is whether the real control plane lends a
 * real floor, which is why the runner collects that from three independent
 * sources rather than asserting it.
 *
 * The gate tests deliberately include the failing direction. A proof that only
 * has passing fixtures is a proof nobody has watched fail.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildTrace, traceVersion, validateTrace } from "../load/trace-lib.ts";
import {
  CONTENTION_ARMS,
  CONTENTION_ARM_IDS,
  CONTENTION_ENDPOINT,
  CONTENTION_OLLAMA_PORT,
  CONTENTION_POLICY,
  CONTENTION_WORKLOAD,
  EVIDENCE_LIMITS,
  armOrderForSeedIndex,
  armOrderIsCounterbalanced,
  armOrderPlan,
  contentionArm,
} from "./local-contention-lib.ts";
import {
  contentionPoolDefinition,
  contentionRestorationClaim,
} from "./local-contention-policy-lib.ts";
import { assertLocalUpstream, isLocalHostname } from "./local-inference-lib.ts";
import { checkCapacityInvariants } from "./verify-local-contention-capacity.ts";
import { checkLendingAndRestoration } from "./verify-local-contention-lending.ts";
import { checkHandoffSafety } from "./verify-local-contention-handoff.ts";
import { checkMetricSummaries } from "./verify-local-contention-metrics.ts";
import { checkSeedAndSweepProofs } from "./verify-local-contention-proof.ts";
import { checkCredentialsPublicationAndCli } from "./verify-local-contention-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Locality: every endpoint this benchmark can address, and nothing else
// ---------------------------------------------------------------------------

for (const arm of CONTENTION_ARMS) {
  const url = `http://127.0.0.1:${arm.port}${CONTENTION_ENDPOINT}`;
  assert.equal(isLocalHostname(new URL(url).hostname), true, `${arm.id} must be local`);
  assert.doesNotThrow(() => assertLocalUpstream(url, `arm ${arm.id}`));
}
assert.doesNotThrow(() =>
  assertLocalUpstream(`http://127.0.0.1:${CONTENTION_OLLAMA_PORT}${CONTENTION_ENDPOINT}`, "ollama"),
);

// The same guard the compatibility benchmark relies on, exercised through the
// hosts a contention run could plausibly be misdirected at.
for (const hosted of [
  "https://api.openai.com/v1/chat/completions",
  "http://api.anthropic.com/v1/chat/completions",
  "https://generativelanguage.googleapis.com/v1/chat/completions",
  "http://8.8.8.8:11436/v1/chat/completions",
]) {
  assert.throws(
    () => assertLocalUpstream(hosted, "arm endpoint"),
    /not a local address/,
    `${hosted} must be refused`,
  );
}

// The arms are addressed by fixed loopback ports derived from constants, so
// unlike the compatibility benchmark there is no endpoint flag at all. Nothing
// in the runner may reintroduce one. Its code is split into libraries, so its
// text is theirs too, the script's first.
const RUNNER_SOURCES = [
  "demo/local-contention.ts",
  "demo/local-contention-control-lib.ts",
  "demo/local-contention-sampling-lib.ts",
  "demo/local-contention-warmup-lib.ts",
  "demo/local-contention-run-lib.ts",
  "demo/local-contention-summary-lib.ts",
];
const runnerSource = RUNNER_SOURCES.map((file) => readFileSync(path.join(ROOT, file), "utf8")).join("\n");
for (const forbidden of [
  "direct-url",
  "moflux-url",
  "ollama-url",
  "allow-remote",
  "allow-nonlocal",
  "skip-locality",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
]) {
  assert.ok(
    !runnerSource.includes(forbidden),
    `demo/local-contention.ts and its libraries must not accept or read ${forbidden}`,
  );
}
assert.ok(runnerSource.includes("assertLocalUpstream"), "the locality guard must be applied");
assert.ok(
  runnerSource.includes(".loadgen.log") &&
    runnerSource.includes("childOutputTail(child)") &&
    runnerSource.includes("full output:"),
  "a failed local-contention loadgen must retain both an inline output tail and a persisted per-arm log",
);
assert.ok(
  runnerSource.includes("repoRelative(diagnosticsFile, ROOT)"),
  "failed-loadgen diagnostics must render their persisted path relative to the repository root",
);
const doctorBranch = runnerSource.indexOf("if (OPT.doctor)");
const doctorElse = runnerSource.indexOf("  } else {", doctorBranch);
const envCreation = runnerSource.indexOf("ensureDemoEnv(ENV_FILE");
assert.ok(
  doctorBranch >= 0 && doctorElse > doctorBranch && envCreation > doctorElse,
  "--doctor must not create or migrate demo/moflux/.env",
);

// ---------------------------------------------------------------------------
// Arm configuration
// ---------------------------------------------------------------------------

assert.deepEqual(CONTENTION_ARM_IDS, ["direct", "static", "moflux"]);
assert.throws(() => contentionArm("gpu-preempt"), /unknown local-contention arm/);
assert.equal(contentionArm("direct").managed, false);
assert.equal(contentionArm("static").lending, false);
assert.equal(contentionArm("moflux").lending, true);
// Every managed arm needs its own pool and its own port, or two arms would be
// measuring one partition.
const pools = CONTENTION_ARMS.filter((arm) => arm.managed).map((arm) => arm.pool);
assert.equal(new Set(pools).size, pools.length);
assert.equal(new Set(CONTENTION_ARMS.map((arm) => arm.port)).size, CONTENTION_ARMS.length);

const staticPool = contentionPoolDefinition("local-static", 60_000, { lending: false });
const mofluxPool = contentionPoolDefinition("local-moflux", 60_000, { lending: true });

// The single-variable claim: the two arms partition identical capacity and
// differ only in whether the control plane may lend an idle floor.
assert.equal(staticPool.globalMaxConcurrent, mofluxPool.globalMaxConcurrent);
assert.equal(staticPool.globalTokenBudget, mofluxPool.globalTokenBudget);
for (const admissionClass of ["interactive", "batch"]) {
  for (const field of [
    "globalProtectedConcurrent",
    "globalMaxConcurrent",
    "globalProtectedInFlightTokens",
    "globalMaxInFlightTokens",
  ] as const) {
    assert.equal(
      staticPool.admissionClassLimits[admissionClass][field],
      mofluxPool.admissionClassLimits[admissionClass][field],
      `${admissionClass}.${field} must match across arms`,
    );
  }
}
assert.equal(staticPool.admissionClassDemandPolicy, undefined, "the static arm must not lend");
assert.equal(mofluxPool.admissionClassDemandPolicy.enabled, true);
assert.equal(
  mofluxPool.admissionClassDemandPolicy.restoration?.upstreamCapacity?.releaseMechanism,
  "unlent_floor",
);
assert.equal(
  mofluxPool.admissionClassDemandPolicy.restoration?.admissionSlots.releaseMechanism,
  "lease_safe_handoff",
);
for (const admissionClass of ["interactive", "batch"]) {
  const unlent = mofluxPool.admissionClassLimits[admissionClass]
    .globalUnlentProtectedInFlightTokens;
  assert.ok(unlent !== undefined && unlent > 0, `${admissionClass} must carry a positive unlent slice`);
  assert.ok(
    unlent <= mofluxPool.admissionClassLimits[admissionClass].globalProtectedInFlightTokens,
    "an unlent slice cannot exceed the floor it is carved from",
  );
  assert.equal(
    staticPool.admissionClassLimits[admissionClass].globalUnlentProtectedInFlightTokens,
    undefined,
    "a non-lending policy must not declare an unlent slice",
  );
}
assert.throws(() => contentionPoolDefinition("x", 60_000, {}), /explicit lending flag/);
assert.throws(() => contentionPoolDefinition("x", 0, { lending: false }), /positive integer/);

// Protected floors must partition the physical ceiling exactly, which is what
// makes the static arm rigid rather than merely capped.
const floors = Object.values(CONTENTION_POLICY.classes);
assert.equal(
  floors.reduce((sum, limits) => sum + limits.globalProtectedConcurrent, 0),
  CONTENTION_POLICY.physical.maxConcurrent,
);
assert.ok(
  floors.reduce((sum, limits) => sum + limits.globalProtectedInFlightTokens, 0) <=
    CONTENTION_POLICY.physical.tokenBudget,
);

// Restoration claims must never out-rank what the configuration bought.
const mofluxClaim = contentionRestorationClaim("moflux");
assert.ok(mofluxClaim);
assert.equal(mofluxClaim.enforceability.upstreamCapacity, "unlent_floor");
assert.equal(mofluxClaim.enforceability.admissionSlots, "objective");
assert.equal(mofluxClaim.upstreamReclamation, "not-claimed");
assert.equal(contentionRestorationClaim("static")?.contract, null);
assert.equal(contentionRestorationClaim("static")?.enforceability.upstreamCapacity, "never-lent");
assert.equal(contentionRestorationClaim("direct"), null);

// The published limits must keep saying what this benchmark cannot claim.
for (const key of [
  "gpuPreemption",
  "gpuUtilization",
  "kvCacheReclamation",
  "ollamaSchedulerPreemption",
  "upstreamReclamation",
  "decodeDeterminism",
  "generalization",
  "productionScale",
] as const) {
  assert.ok(typeof EVIDENCE_LIMITS[key] === "string" && EVIDENCE_LIMITS[key].length > 0, key);
}

// ---------------------------------------------------------------------------
// Workload trace determinism
// ---------------------------------------------------------------------------

assert.equal(traceVersion(CONTENTION_WORKLOAD), 3, "the phased workload is a version-3 trace");
const traceA = buildTrace({ ...CONTENTION_WORKLOAD, seed: 7 });
const traceB = buildTrace({ ...CONTENTION_WORKLOAD, seed: 7 });
assert.equal(traceA.hash, traceB.hash, "one seed must produce one trace");
assert.notEqual(
  buildTrace({ ...CONTENTION_WORKLOAD, seed: 8 }).hash,
  traceA.hash,
  "different seeds must produce different traces",
);
assert.doesNotThrow(() => validateTrace(traceA, { ...CONTENTION_WORKLOAD, seed: 7 }));

// The five phases have to exist in the arrivals, not just in the prose.
const interactiveArrivals = traceA.entries
  .filter((entry) => entry.class === "interactive")
  .map((entry) => entry.arrivalMs);
const batchArrivals = traceA.entries
  .filter((entry) => entry.class === "batch")
  .map((entry) => entry.arrivalMs);
assert.ok(interactiveArrivals.length > 0 && batchArrivals.length > 0);
assert.ok(
  Math.min(...batchArrivals) >= CONTENTION_WORKLOAD.batchStartMs,
  "no batch arrival may precede the batch window",
);
assert.ok(
  interactiveArrivals.some((at) => at < CONTENTION_WORKLOAD.batchStartMs),
  "phase 2 must offer interactive work before batch starts",
);
// The quiet interval is the whole point: without it no floor is ever observed
// idle, and lending cannot be exercised at all.
const quiet = interactiveArrivals.filter(
  (at) =>
    at >= CONTENTION_WORKLOAD.interactiveStartMs + CONTENTION_WORKLOAD.interactiveDurationMs &&
    at < CONTENTION_WORKLOAD.interactiveResumeStartMs,
);
assert.equal(quiet.length, 0, "the interactive class must be genuinely quiet before it resumes");
assert.ok(
  interactiveArrivals.some((at) => at >= CONTENTION_WORKLOAD.interactiveResumeStartMs),
  "phase 4 must offer interactive work again while batch is still running",
);
assert.ok(
  batchArrivals.some((at) => at >= CONTENTION_WORKLOAD.interactiveResumeStartMs),
  "batch must still be arriving when interactive returns, or there is no overlap",
);

// A version-3 trace must not be replayable by a configuration that does not
// declare the resume window, and the reverse.
assert.throws(
  () => validateTrace(traceA, { ...CONTENTION_WORKLOAD, seed: 7, interactiveResumeRps: 0 }),
  /version/,
);
// An arrival smuggled into the quiet window must be refused rather than
// replayed as an ordinary contended run.
const tampered = {
  ...traceA,
  entries: [
    ...traceA.entries,
    {
      ...traceA.entries.find((entry) => entry.class === "interactive"),
      id: "interactive-smuggled",
      arrivalMs:
        (CONTENTION_WORKLOAD.interactiveStartMs + CONTENTION_WORKLOAD.interactiveDurationMs +
          CONTENTION_WORKLOAD.interactiveResumeStartMs) / 2,
    },
  ],
  hash: undefined,
};
assert.throws(
  () => validateTrace(tampered, { ...CONTENTION_WORKLOAD, seed: 7 }),
  /outside every configured interactive window/,
);

// Adding the resume window must not have moved a single draw in the historical
// shapes. Reviewed evidence depends on those hashes reproducing exactly.
const legacy = {
  durationMs: 30_000,
  seed: 3,
  interactiveRps: 6,
  interactiveInputChars: 1200,
  interactiveMaxTokens: 400,
  batchStartMs: 5_000,
  batchDurationMs: 25_000,
  batchRps: 5,
  batchInputChars: 15_000,
  batchMaxTokens: 4_000,
  maxAttempts: 3,
  backoffBaseMs: 250,
  sizeDistribution: "uniform",
  interactiveSizeSigma: 0.75,
  batchSizeSigma: 0,
};
assert.equal(traceVersion(legacy), 1);
assert.equal(buildTrace(legacy).version, 1);
assert.equal(
  buildTrace(legacy).entries.filter((entry) => entry.class === "interactive")[0].id,
  "interactive-1",
  "single-window interactive ids must keep their historical form",
);
assert.equal(traceVersion({ ...legacy, sizeDistribution: "lognormal" }), 2);

// ---------------------------------------------------------------------------
// Counterbalanced arm order
// ---------------------------------------------------------------------------

assert.deepEqual(armOrderForSeedIndex(0), ["direct", "static", "moflux"]);
assert.deepEqual(armOrderForSeedIndex(1), ["static", "moflux", "direct"]);
assert.deepEqual(armOrderForSeedIndex(2), ["moflux", "direct", "static"]);
assert.deepEqual(armOrderForSeedIndex(3), ["moflux", "static", "direct"]);
assert.throws(() => armOrderForSeedIndex(-1), /non-negative/);
const plan = armOrderPlan([1, 2, 3, 4, 5]);
assert.equal(plan.length, 5);
assert.equal(armOrderIsCounterbalanced(plan), true, "five seeds must cover every position");
assert.equal(
  armOrderIsCounterbalanced(armOrderPlan([1])),
  false,
  "one seed cannot be counterbalanced and must not claim to be",
);

// The capacity arithmetic and the borrowing rule, then lending and restoration, the handoff log and the
// metric summaries; the proofs are built from all four. Last, what the runner does around a sweep.
const capacity = checkCapacityInvariants();
const lending = checkLendingAndRestoration(capacity);
const handoffs = checkHandoffSafety();
const metrics = checkMetricSummaries();
const { passingProof } = checkSeedAndSweepProofs({ ...capacity, ...lending, ...handoffs, ...metrics });
await checkCredentialsPublicationAndCli({ ROOT, runnerSource, traceA, passingProof });

console.log(
  "PASS local contention harness: locality guard with no endpoint flag, single-variable arm " +
    "configuration, phased deterministic trace with historical hashes preserved, capacity " +
    "invariants, demand-state transitions, encroachment-based post-demand borrowing checks " +
    "including the 29.896s seed-4 boundary, restoration-required episode semantics with " +
    "grant-side and occupancy-side latency, null-not-zero empty distributions, H4a/H4b " +
    "separation, credential lifetime across a sweep, handoff safety, metric aggregation, " +
    "honest proof failure, publication registration, and CLI validation",
);
