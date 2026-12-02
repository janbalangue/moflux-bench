#!/usr/bin/env node
/**
 * Local inference contention benchmark: workload isolation on a self-hosted
 * server that both workload classes have to share.
 *
 * This is not `demo/local-inference.ts` with more requests. That benchmark
 * measures compatibility against an unsaturated server and its latency deltas
 * are explicitly not quotable. This one deliberately offers more work than the
 * machine can decode and asks whether admission control keeps interactive
 * traffic served while batch traffic still gets to use capacity nobody else
 * wants.
 *
 * Three arms replay one immutable trace:
 *
 *   direct   straight to Ollama. Its own FIFO queue is the only control.
 *   static   fixed per-class protected floors. Rigid, and priced accordingly:
 *            batch cannot touch an interactive slot even while it sits empty.
 *   moflux   identical floors, but Latchflo may lend an idle one and must
 *            restore it when its owner comes back.
 *
 * Safety, unchanged from 0.32.0 and for the same reason: there is no spend
 * guard because a self-hosted server has no price, so there is a locality guard
 * instead, it covers every arm's endpoint, and no flag turns it off.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { buildTrace } from "../load/trace-lib.ts";
import { DEFAULT_LOCAL_MODEL, LATCHFLO_VERSION, OLLAMA_VERSION, TYR_VERSION, ensureDemoEnv } from "./env-lib.ts";
import {
  assertSafeResultsDir,
  assertSafeRunDir,
  latestPointerFile,
  repoRelative,
  runDir as runDirFor,
  runId as newRunId,
} from "./evidence-paths-lib.ts";
import { assertHostPortFree, childOutputTail, launchNode, sleep, stopHostChildren, waitFor } from "./host-process-lib.ts";
import { startIdentityFixture } from "./identity-fixture-lib.ts";
import type { IdentityFixture } from "./identity-fixture-lib.ts";
import { contentionControlPlane } from "./local-contention-control-lib.ts";
import { capacityInvariantViolations } from "./local-contention-invariants-lib.ts";
import { summarizeClassHandoffSafety, summarizeLendingEpisodes } from "./local-contention-lending-lib.ts";
import {
  CONTENTION_ARMS,
  CONTENTION_ARM_IDS,
  CONTENTION_ENDPOINT,
  CONTENTION_IDENTITY_PORT,
  CONTENTION_LATCHFLO_PORT,
  CONTENTION_OLLAMA_PORT,
  CONTENTION_POLICY,
  CONTENTION_PROFILE,
  LOCAL_CONTENTION_PROFILE,
  CONTENTION_WORKLOAD,
  LOCAL_CONTENTION_SWEEP_NAME,
  PUBLICATION_SEED_COUNT,
  WARMUP_REQUESTS_PER_CLASS,
  armOrderIsCounterbalanced,
  armOrderPlan,
  contentionArm,
} from "./local-contention-lib.ts";
import type { ContentionArm } from "./local-contention-lib.ts";
import { localContentionSeedProof } from "./local-contention-proof-lib.ts";
import {
  armLine,
  armResult,
  loadgenArguments,
  managedArmEvidence,
  parseArms,
  parseSeeds,
  seedLine,
} from "./local-contention-run-lib.ts";
import { contentionSampling } from "./local-contention-sampling-lib.ts";
import { contentionSummary, summaryTable } from "./local-contention-summary-lib.ts";
import type { ArmEvidence, SeedRow } from "./local-contention-summary-lib.ts";
import { compareLocalContention } from "./local-contention-sweep-proof-lib.ts";
import { contentionWarmup } from "./local-contention-warmup-lib.ts";
import type { WarmupDiagnostic } from "./local-contention-warmup-lib.ts";
import { assertLocalUpstream } from "./local-inference-lib.ts";
import { assertDockerAvailable, composeCommand, parseEnvFile } from "./runtime-image-lib.ts";
import type { RunOptions } from "./runtime-image-lib.ts";
import type { LoadSummary } from "../types/summary.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENV_FILE = process.env.MOFLUX_BENCH_ENV_FILE
  ? path.resolve(process.env.MOFLUX_BENCH_ENV_FILE)
  : path.join(ROOT, "demo", "moflux", ".env");
const COMPOSE_FILE = path.join(ROOT, "demo", "ollama", "compose-contention.yaml");
const IDENTITY_RUNTIME = path.join(ROOT, "demo", "ollama", "runtime");
const PROJECT = "moflux-local-contention";
const RESULTS = process.env.MOFLUX_BENCH_RESULTS_DIR
  ? path.resolve(process.env.MOFLUX_BENCH_RESULTS_DIR)
  : path.join(ROOT, "results");
const LATCHFLO = `http://127.0.0.1:${CONTENTION_LATCHFLO_PORT}`;
const MANAGED_ARMS = CONTENTION_ARMS.filter((arm) => arm.managed);
/** Matches the external volume named in demo/ollama/compose-contention.yaml. */
const OLLAMA_MODELS_VOLUME = "moflux-bench-ollama-models";

// ── arguments ────────────────────────────────────────────────────────

const args = new Map<string, string>();
for (const arg of process.argv.slice(2)) {
  const match = /^--([^=]+)=(.*)$/.exec(arg);
  if (match) args.set(match[1], match[2]);
  else if (arg.startsWith("--")) args.set(arg.slice(2), "true");
}
const str = (name: string, fallback: string) => args.get(name) ?? fallback;
const num = (name: string, fallback: number) => (args.has(name) ? Number(args.get(name)) : fallback);
const flag = (name: string) => args.get(name) === "true";

/** The run's options, or an explanation of the one that is wrong and the end of the process. */
function readOptions() {
  try {
    return Object.freeze({
      seeds: parseSeeds(str("seeds", `1-${PUBLICATION_SEED_COUNT}`)),
      arms: parseArms(str("arms", CONTENTION_ARM_IDS.join(","))),
      model: str("model", process.env.MOFLUX_LOCAL_MODEL ?? DEFAULT_LOCAL_MODEL),
      durationMs: num("duration-ms", CONTENTION_WORKLOAD.durationMs),
      warmupRequestsPerClass: num("warmup-requests-per-class", WARMUP_REQUESTS_PER_CLASS),
      pauseMs: num("pause-ms", 2_000),
      requireProof: flag("require-proof"),
      keepStack: flag("keep-stack"),
      dryRun: flag("dry-run"),
      doctor: flag("doctor"),
      pullModel: args.has("pull") ? args.get("pull") === "true" : true,
      pullTimeoutMs: num("pull-timeout-ms", 1_800_000),
      runId: str("run-id", newRunId()),
      out: args.has("out") ? path.resolve(str("out", "")) : null,
    });
  } catch (error) {
    console.error(`\n${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
const OPT = readOptions();

if (!Number.isSafeInteger(OPT.durationMs) || OPT.durationMs < 30_000) {
  console.error("\n--duration-ms must be an integer of at least 30000; the workload has five phases");
  process.exit(1);
}
if (
  !Number.isSafeInteger(OPT.warmupRequestsPerClass) ||
  OPT.warmupRequestsPerClass < 1 ||
  OPT.warmupRequestsPerClass > 50
) {
  console.error("\n--warmup-requests-per-class must be an integer from 1 to 50");
  process.exit(1);
}

/**
 * Every endpoint this run may send a byte to, resolved before anything else.
 *
 * The guard is on the address rather than the amount because a self-hosted
 * server has no bill to cap, and it covers every arm rather than a designated
 * "upstream" one: an arm list is data, and a benchmark that checked only the
 * arms it expected would be trivially bypassed by naming another.
 */
const ARM_URLS = Object.fromEntries(
  CONTENTION_ARMS.map((arm): [string, string] => [arm.id, `http://127.0.0.1:${arm.port}${CONTENTION_ENDPOINT}`]),
);
const OLLAMA_URL = `http://127.0.0.1:${CONTENTION_OLLAMA_PORT}${CONTENTION_ENDPOINT}`;
const OLLAMA_READY_URL = `http://127.0.0.1:${CONTENTION_OLLAMA_PORT}/api/tags`;

let runOutputDir = "";
let pointerFile: string | null = null;
let summaryFile = "";
try {
  for (const [id, url] of Object.entries(ARM_URLS)) {
    assertLocalUpstream(url, `--arms ${id} endpoint`);
  }
  assertLocalUpstream(OLLAMA_URL, "ollama upstream");
  assertLocalUpstream(LATCHFLO, "control plane");

  assertSafeResultsDir(RESULTS, ROOT, "local contention results root");
  if (OPT.out) {
    runOutputDir = assertSafeRunDir(OPT.out, ROOT, "local contention run directory");
  } else {
    runOutputDir = assertSafeRunDir(
      runDirFor(RESULTS, LOCAL_CONTENTION_SWEEP_NAME, OPT.runId),
      ROOT,
      "local contention run directory",
    );
    pointerFile = latestPointerFile(RESULTS, LOCAL_CONTENTION_SWEEP_NAME);
  }
  summaryFile = path.join(runOutputDir, "summary.json");
} catch (error) {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

/** Process-relative origin for the `elapsedBenchmarkMs` field in diagnostics. */
const BENCHMARK_STARTED_AT = performance.now();

const WORKLOAD = Object.freeze({ ...CONTENTION_WORKLOAD, durationMs: OPT.durationMs });
const ORDER_PLAN = armOrderPlan(OPT.seeds, OPT.arms);

const plan = {
  benchmark: LOCAL_CONTENTION_SWEEP_NAME,
  profile: LOCAL_CONTENTION_PROFILE,
  interactiveUnlentConcurrent: CONTENTION_PROFILE.interactiveUnlentConcurrent,
  implementation: CONTENTION_PROFILE.implementation,
  batchMaxConcurrent: CONTENTION_PROFILE.batchMaxConcurrent,
  model: OPT.model,
  arms: OPT.arms.join(","),
  seeds: OPT.seeds.join(","),
  durationMs: WORKLOAD.durationMs,
  warmupPerClassPerArm: OPT.warmupRequestsPerClass,
  counterbalanced: armOrderIsCounterbalanced(ORDER_PLAN, OPT.arms),
  publicationSeedCount: OPT.seeds.length >= PUBLICATION_SEED_COUNT,
  meteredProviderReachable: false,
  costUsd: 0,
};

console.log("Local contention benchmark plan (no metered provider is reachable):");
console.table([plan]);
console.table(ORDER_PLAN.map(({ seed, order }) => ({ seed, order: order.join(" -> ") })));

if (OPT.dryRun) {
  console.log("PASS dry-run: no inference request was sent");
  process.exit(0);
}

// ── stack plumbing ───────────────────────────────────────────────────

// Populated only for a real benchmark run. `--dry-run` and `--doctor` must
// leave the working tree untouched; in particular they must not create the
// gitignored demo/moflux/.env that verify:publication intentionally rejects.
let env: NodeJS.ProcessEnv = { ...process.env };
let ADMIN_TOKEN: string | null = process.env.LATCHFLO_ADMIN_TOKEN ?? null;

function compose(composeArgs: readonly string[], options: RunOptions = {}) {
  return composeCommand({
    project: PROJECT,
    envFile: ENV_FILE,
    composeFile: COMPOSE_FILE,
    args: composeArgs,
    cwd: path.dirname(COMPOSE_FILE),
    env,
    ...options,
  });
}

/**
 * A censored direct-arm tail may still be executing inside Ollama after the
 * client streams are aborted. Recreate only Ollama before another arm is
 * measured so those grandfathered requests cannot contaminate the next arm.
 * The named model volume survives; the next arm's excluded warm-up absorbs the
 * cold runtime/model load.
 */
async function resetOllamaAfterCensoredDrain({ seed, arm, loadgenSummary }: {
  seed: number;
  arm: Readonly<ContentionArm>;
  loadgenSummary: LoadSummary;
}) {
  const censored = Number(loadgenSummary?.drain?.censoredTotal ?? 0);
  if (arm.managed || loadgenSummary?.drain?.outcome !== "censored" || censored <= 0) {
    return false;
  }
  console.warn(
    `seed ${seed} arm ${arm.id}: ${censored} request(s) censored at hard drain cap; ` +
      "recreating Ollama before the next arm",
  );
  compose(["up", "-d", "--force-recreate", "--wait", "ollama"], { inherit: true });
  await waitFor(OLLAMA_READY_URL, {
    timeoutMs: 60_000,
    label: "Ollama readiness after censored direct drain",
  });
  return true;
}

/**
 * Every warm-up attempt that did not succeed, across the whole sweep.
 *
 * Carried into the summary whether or not the run went on to finish, because a
 * sweep that recovered from an authentication failure and one that never had
 * one are different runs and the evidence has to say which this was.
 */
const warmupDiagnostics: WarmupDiagnostic[] = [];

// ── one measured arm ─────────────────────────────────────────────────

function runLoadgen({ seed, arm, traceFile, outFile, identity }: {
  seed: number;
  arm: Readonly<ContentionArm>;
  traceFile: string;
  outFile: string;
  /** The identity fixture, which the arguments read each class's token from. */
  identity: IdentityFixture;
}) {
  rmSync(outFile, { force: true });
  const diagnosticsFile = outFile.replace(/\.json$/u, ".loadgen.log");
  rmSync(diagnosticsFile, { force: true });
  const target = `http://127.0.0.1:${arm.port}`;
  const child = launchNode(
    "loadgen",
    "load/loadgen.ts",
    loadgenArguments({ seed, arm, target, traceFile, outFile, model: OPT.model, workload: WORKLOAD, identity }),
    { logFile: diagnosticsFile },
  );
  return new Promise<LoadSummary>((resolve, reject) => {
    child.once("close", (code, signal) => {
      if (code !== 0) {
        const persisted = repoRelative(diagnosticsFile, ROOT);
        const logError = child.outputLogError ? `; diagnostic log error: ${child.outputLogError}` : "";
        reject(
          new Error(
            `load generator failed for ${arm.id} (${signal ?? `exit ${code}`})` +
              `${childOutputTail(child)}; full output: ${persisted}${logError}`,
          ),
        );
        return;
      }
      if (!existsSync(outFile)) {
        reject(new Error(`load generator did not write ${outFile}`));
        return;
      }
      resolve(JSON.parse(readFileSync(outFile, "utf8")));
    });
  });
}

// ── run ──────────────────────────────────────────────────────────────

let identity: IdentityFixture | null = null;
let stackStarted = false;
let caughtError: Error | undefined;
const rows: SeedRow[] = [];

try {
  assertDockerAvailable();
  spawnSync("openssl", ["version"], { encoding: "utf8" });

  await assertHostPortFree(CONTENTION_IDENTITY_PORT, { label: "identity fixture" });
  // The fixture re-mints on access rather than handing out one token for the
  // life of the process. A five-seed sweep takes over an hour and 0.33.2's did
  // not finish because of exactly that: see identity-fixture-lib.ts.
  const fixture = await startIdentityFixture(IDENTITY_RUNTIME, { port: CONTENTION_IDENTITY_PORT });
  identity = fixture;

  if (OPT.doctor) {
    console.log(
      `PASS  local contention prerequisites (Tyr ${TYR_VERSION}, Latchflo ${LATCHFLO_VERSION}, ` +
        `Ollama ${OLLAMA_VERSION}, model ${OPT.model})`,
    );
  } else {
    ensureDemoEnv(ENV_FILE, { quiet: true });
    env = { ...parseEnvFile(ENV_FILE), ...process.env };
    ADMIN_TOKEN = env.LATCHFLO_ADMIN_TOKEN ?? null;
    if (!env.MOFLUX_TYR_IMAGE) throw new Error("MOFLUX_TYR_IMAGE is not configured");
    if (!env.MOFLUX_LATCHFLO_IMAGE) throw new Error("MOFLUX_LATCHFLO_IMAGE is not configured");
    if (!env.MOFLUX_OLLAMA_IMAGE) throw new Error("MOFLUX_OLLAMA_IMAGE is not configured");
    if (!ADMIN_TOKEN) throw new Error("LATCHFLO_ADMIN_TOKEN is not configured");

    const control = contentionControlPlane({
      latchfloUrl: LATCHFLO, ollamaUrl: OLLAMA_URL, adminToken: ADMIN_TOKEN, operatorToken: () => fixture.tokens.operator,
      managedArms: MANAGED_ARMS, model: OPT.model, pullTimeoutMs: OPT.pullTimeoutMs,
    });
    const { jsonRequest, ensureModelPulled, configurePools, waitForAgents, collectControlPlaneEvidence } = control;
    const { sampleArm, startSampler, waitForUsableGrant, waitForInteractiveFloor } = contentionSampling(control);
    const { warmupArm } = contentionWarmup({
      identity: fixture, armUrls: ARM_URLS, model: OPT.model, workload: WORKLOAD,
      warmupRequestsPerClass: OPT.warmupRequestsPerClass, benchmarkStartedAt: BENCHMARK_STARTED_AT,
      waitForUsableGrant, diagnostics: warmupDiagnostics,
    });

    mkdirSync(runOutputDir, { recursive: true });

    stackStarted = true;
    // The weights volume is declared external precisely so the teardown below
    // can take `--volumes` — a clean control plane every run, with no grant,
    // agent token, or pool row inherited — without collecting half a gigabyte
    // of weights along with it. Creating it here is idempotent.
    spawnSync("docker", ["volume", "create", OLLAMA_MODELS_VOLUME], { encoding: "utf8" });
    compose(["down", "--volumes", "--remove-orphans"], { allowFailure: true });
    compose(["up", "-d", "--force-recreate", "--wait", "ollama", "latchflo"], { inherit: true });
    await waitFor(`${LATCHFLO}/readyz`, { timeoutMs: 60_000, label: "Latchflo readiness" });
    if (OPT.pullModel) await ensureModelPulled();

    // Enrollment uses a short TTL so a stale grant from a previous run expires
    // rather than being inherited, then the steady TTL is applied once the
    // agents are known to be present.
    await configurePools(CONTENTION_POLICY.lending.enrollmentTtlMs, { allowCreate: true });
    compose(["up", "-d", "--force-recreate", ...MANAGED_ARMS.map((arm) => `tyr-${arm.id}`)], {
      inherit: true,
    });
    for (const arm of MANAGED_ARMS) {
      await waitFor(`http://127.0.0.1:${arm.port}/healthz`, {
        timeoutMs: 60_000,
        label: `Tyr ${arm.id} health`,
      });
    }
    await waitForAgents();
    await configurePools(CONTENTION_POLICY.lending.grantTtlMs, { allowCreate: false });
    for (const arm of MANAGED_ARMS) {
      await jsonRequest(`${LATCHFLO}/v1/pools/${arm.pool}/rebalance`, {
        method: "POST",
        allowed: [200, 202],
      });
    }
    for (const arm of MANAGED_ARMS) {
      await waitFor(`http://127.0.0.1:${arm.port}/readyz`, {
        timeoutMs: 60_000,
        label: `Tyr ${arm.id} readiness`,
      });
      await waitForUsableGrant(arm);
    }
    console.log(`stack ready: ${OPT.arms.join(", ")}`);

    for (const [index, seed] of OPT.seeds.entries()) {
      const order = ORDER_PLAN[index].order;
      const trace = buildTrace({ ...WORKLOAD, seed });
      const traceFile = path.join(runOutputDir, `trace-seed-${seed}.json`);
      writeFileSync(traceFile, `${JSON.stringify(trace, null, 2)}\n`);

      const arms: SeedRow["arms"] = {};
      const evidence: Record<string, ArmEvidence> = {};
      for (const armId of order) {
        const arm = contentionArm(armId);
        console.log(`\nseed ${seed} arm ${armId}: warm-up (${OPT.warmupRequestsPerClass}/class)`);
        const warmup = await warmupArm(arm, seed);
        // Measurement starts from the nominal interactive floor. This prevents
        // warm-up ordering from becoming a hidden fourth arm variable.
        const startingGrant = arm.managed ? await waitForInteractiveFloor(arm) : null;

        const startedAt = Date.now();
        // Establish Tyr admission-provenance sequence/counter baselines before
        // the measured child can emit its first request.
        const initialSample = arm.managed ? await sampleArm(arm, startedAt) : null;
        const sampler = arm.managed ? startSampler(arm, startedAt, initialSample) : null;
        console.log(`seed ${seed} arm ${armId}: measured run`);
        const loadgenSummary = await runLoadgen({
          seed,
          arm,
          traceFile,
          outFile: path.join(runOutputDir, `${armId}-seed-${seed}.json`),
          identity: fixture,
        });
        const runtimeResetAfterCensoredDrain = await resetOllamaAfterCensoredDrain({
          seed,
          arm,
          loadgenSummary,
        });
        // Sampling continues past the offered-load window: a floor lent late in
        // the run may only come back during the drain, and stopping at the last
        // arrival would record that as a floor that never returned.
        if (arm.managed) await sleep(CONTENTION_POLICY.lending.postRunObserveMs);
        const sampled = sampler === null ? { samples: [], provenanceSamples: [], errors: [] } : await sampler.stop();

        arms[armId] = armResult({
          arm, loadgenSummary, trace, startingGrant, warmup, runtimeResetAfterCensoredDrain, sampled,
          warmupRequestsPerClass: OPT.warmupRequestsPerClass,
        });

        if (arm.managed) {
          const { armEvidence, capacity } = await managedArmEvidence({
            arm, sampled, startedAt, trace, loadgenSummary, workload: WORKLOAD, collectControlPlaneEvidence,
          });
          evidence[armId] = armEvidence;
          writeFileSync(
            path.join(runOutputDir, `${armId}-capacity-seed-${seed}.json`),
            `${JSON.stringify({ seed, arm: armId, ...capacity }, null, 2)}\n`,
          );
        }

        console.log(armLine(seed, armId, arms[armId].classes));
        if (OPT.pauseMs > 0) await sleep(OPT.pauseMs);
      }

      const comparison = compareLocalContention(arms);
      const mofluxEvidence = evidence.moflux ?? {
        invariants: capacityInvariantViolations([]),
        lending: summarizeLendingEpisodes([]),
        handoff: summarizeClassHandoffSafety([], "local-moflux"),
      };
      const proof = localContentionSeedProof({
        comparison,
        arms,
        lending: mofluxEvidence.lending,
        invariants: mofluxEvidence.invariants,
        handoff: mofluxEvidence.handoff,
        unlentGauges: mofluxEvidence.unlentGauges ?? null,
        warmupRequestsPerClass: OPT.warmupRequestsPerClass,
      });
      const row = { seed, order, comparison, arms, evidence, proof };
      rows.push(row);
      writeFileSync(
        path.join(runOutputDir, `comparison-seed-${seed}.json`),
        `${JSON.stringify(row, null, 2)}\n`,
      );
      console.log(seedLine({ seed, comparison, lending: mofluxEvidence.lending, proof }));
      if (!proof.passed) {
        for (const failure of proof.failed) {
          console.warn(`  gate ${failure.gate}: observed ${JSON.stringify(failure.observed)} vs ${JSON.stringify(failure.threshold)} — ${failure.reason}`);
        }
      }
    }
  }
} catch (error) {
  caughtError = error instanceof Error ? error : new Error(String(error));
  console.error(`\n${caughtError.message}`);
} finally {
  await stopHostChildren();
  if (identity) await identity.close().catch(() => {});
  if (stackStarted && !OPT.keepStack) {
    compose(["down", "--volumes", "--remove-orphans"], { allowFailure: true });
  }
  if (!OPT.keepStack) rmSync(IDENTITY_RUNTIME, { recursive: true, force: true });
}

if (OPT.doctor) {
  process.exitCode = caughtError ? 1 : 0;
} else {
  const packageJson: { version?: unknown } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const { proof, armAggregate, summary } = contentionSummary({
    rows, seeds: OPT.seeds, arms: OPT.arms, model: OPT.model, warmupRequestsPerClass: OPT.warmupRequestsPerClass,
    workload: WORKLOAD, orderPlan: ORDER_PLAN, armUrls: ARM_URLS, warmupDiagnostics, identity, caughtError,
    generatedAt: new Date().toISOString(), mofluxBenchVersion: packageJson.version, nodeVersion: process.version,
  });

  mkdirSync(path.dirname(summaryFile), { recursive: true });
  writeFileSync(summaryFile, `${JSON.stringify(summary, null, 2)}\n`);

  if (pointerFile) {
    mkdirSync(path.dirname(pointerFile), { recursive: true });
    writeFileSync(
      pointerFile,
      `${JSON.stringify(
        {
          sweep: LOCAL_CONTENTION_SWEEP_NAME,
          runId: OPT.runId,
          generatedAt: summary.generatedAt,
          run: repoRelative(runOutputDir, ROOT),
          summary: repoRelative(summaryFile, ROOT),
        },
        null,
        2,
      )}\n`,
    );
  }

  console.log(`\nLocal contention summary: ${repoRelative(summaryFile, ROOT)}`);
  console.table(summaryTable(OPT.arms, armAggregate));

  if (caughtError) {
    process.exitCode = 1;
  } else if (!proof.passed) {
    console.error("\nlocalContentionProof FAILED:");
    for (const failure of proof.failed) {
      console.error(
        `- ${failure.gate}: observed ${JSON.stringify(failure.observed)}, ` +
          `threshold ${JSON.stringify(failure.threshold)} — ${failure.reason}`,
      );
    }
    if (OPT.requireProof) process.exitCode = 1;
  } else {
    console.log(
      `PASS localContentionProof over ${OPT.seeds.length} seeds against ${OPT.model}; ` +
        "no metered provider was reachable",
    );
    console.log(
      `Promote deliberately with: npm run evidence:publish -- --as=${LOCAL_CONTENTION_SWEEP_NAME}`,
    );
  }
}
