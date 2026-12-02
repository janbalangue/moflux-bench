#!/usr/bin/env node
/**
 * Budget-capped live OpenAI overload experiment.
 *
 * Compare mode replays one immutable mixed interactive/batch trace through:
 *   1. direct OpenAI (no application admission control),
 *   2. a fail-fast static local concurrency cap, and
 *   3. Tyr protected admission classes with the same physical concurrency cap.
 *
 * Calibration mode defaults to bounded sustained-RPS stages with a separately
 * sampled baseline. Legacy concurrent-burst calibration remains available for
 * backward compatibility. Calibration traffic is intentionally separate from
 * compare mode so it cannot be mistaken for matched-arm evidence.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDemoEnv, TYR_VERSION } from "./env-lib.ts";
import {
  assertSafeOutputFile,
  assertSafeResultsDir,
  assertSafeRunDir,
  latestPointerFile,
  repoRelative,
  runDir as runDirFor,
  runId as newRunId,
} from "./evidence-paths-lib.ts";
import {
  assertDockerAvailable,
  composeCommand,
  ensureRuntimeImage,
  parseEnvFile,
} from "./runtime-image-lib.ts";
import type { RunOptions } from "./runtime-image-lib.ts";
import {
  assertBurstCalibrationOptions,
  burstCalibrationPlan,
  burstCalibrationSummary,
  burstPressureReasons,
  burstStepSender,
  parseCsvIntegers,
} from "./openai-overload-burst-lib.ts";
import type { BurstStep } from "./openai-overload-burst-lib.ts";
import {
  assertSustainedCalibrationOptions,
  assertUsableBaseline,
  calibrationNotStarted,
  judgeSustainedStage,
  pacedStageSender,
  parseCsvPositiveNumbers,
  sustainedCalibrationPlan,
  sustainedCalibrationSummary,
} from "./openai-overload-calibration-lib.ts";
import type { SustainedStep } from "./openai-overload-calibration-lib.ts";
import {
  armLine,
  checkCompareOptions,
  comparePlan,
  compareSummary,
  parseArms,
  runCompareArm,
} from "./openai-overload-compare-lib.ts";
import type { ArmGate, ArmResult, RunResult } from "./openai-overload-compare-lib.ts";
import {
  OPENAI_OVERLOAD_DEFAULT_MAX_USD,
  OPENAI_OVERLOAD_DEFAULT_MODEL,
  OPENAI_OVERLOAD_DEFAULT_RATE_LIMIT_START_HEADROOM_RATIO,
  OPENAI_OVERLOAD_COMPARE_DEFAULTS,
  OPENAI_OVERLOAD_MAX_RUN_CAP_USD,
  OPENAI_OVERLOAD_MODEL_PRICING_USD_PER_MTOK,
  OPENAI_OVERLOAD_SWEEP_NAME,
  renderTyrOverloadConfig,
  summarizeArm,
  summarizeRecords,
} from "./openai-overload-lib.ts";
import { overloadProvider } from "./openai-overload-provider-lib.ts";
import { checkedRateLimitIsolation, rateLimitRecovery } from "./openai-overload-recovery-lib.ts";
import { closeServer, makeIdentityMaterial, startJwksServer, waitForTyr } from "./openai-overload-stack-lib.ts";
import type { RecoveryGate, TokenPricing } from "../types/openai.ts";

const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENV_FILE = process.env.MOFLUX_BENCH_ENV_FILE
  ? path.resolve(process.env.MOFLUX_BENCH_ENV_FILE)
  : path.join(ROOT, "demo", "moflux", ".env");
const COMPOSE_FILE = path.join(ROOT, "demo", "openai", "compose-overload.yaml");
const PROJECT = "moflux-openai-overload";
const RESULTS = process.env.MOFLUX_BENCH_RESULTS_DIR
  ? path.resolve(process.env.MOFLUX_BENCH_RESULTS_DIR)
  : path.join(ROOT, "results");

const args = new Map<string, string>();
for (const arg of process.argv.slice(2)) {
  const match = /^--([^=]+)=(.*)$/.exec(arg);
  if (match) args.set(match[1], match[2]);
  else if (arg.startsWith("--")) args.set(arg.slice(2), "true");
}
const num = (name: string, fallback: number) => (args.has(name) ? Number(args.get(name)) : fallback);
const str = (name: string, fallback: string) => args.get(name) ?? fallback;
const bool = (name: string, fallback: boolean) => (args.has(name) ? args.get(name) === "true" : fallback);
const int = (name: string, fallback: number) => num(name, fallback);

const mode = str("mode", "compare");
if (!new Set(["compare", "calibrate"]).has(mode)) {
  throw new Error("--mode must be compare or calibrate");
}

const model = str("model", process.env.MOFLUX_OPENAI_MODEL ?? OPENAI_OVERLOAD_DEFAULT_MODEL);
const maxUsd = num(
  "max-usd",
  Number(process.env.MOFLUX_OPENAI_OVERLOAD_MAX_USD ?? String(OPENAI_OVERLOAD_DEFAULT_MAX_USD)),
);
const requestTimeoutMs = int("request-timeout-ms", 90_000);
const directUrl = str(
  "direct-url",
  process.env.MOFLUX_OPENAI_DIRECT_URL ?? "https://api.openai.com/v1/chat/completions",
);
const mofluxUrl = str(
  "moflux-url",
  process.env.MOFLUX_OPENAI_OVERLOAD_TYR_URL ?? "http://127.0.0.1:18112/v1/chat/completions",
);
const manageStack = bool("manage-stack", process.env.MOFLUX_OPENAI_MANAGE_STACK !== "false");
const keepStack = bool("keep-stack", false);
const dryRun = bool("dry-run", false);
const runId = str("run-id", newRunId());
const explicitOut = args.has("out") ? path.resolve(str("out", "")) : null;

if (!Number.isFinite(maxUsd) || maxUsd <= 0 || maxUsd > OPENAI_OVERLOAD_MAX_RUN_CAP_USD) {
  throw new Error(
    `--max-usd must be greater than 0 and no more than ${OPENAI_OVERLOAD_MAX_RUN_CAP_USD}`,
  );
}
if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1_000) {
  throw new Error("--request-timeout-ms must be an integer >= 1000");
}

const configuredPricing = OPENAI_OVERLOAD_MODEL_PRICING_USD_PER_MTOK[model];
const customInputPrice = args.has("input-usd-per-mtok")
  ? num("input-usd-per-mtok", NaN)
  : undefined;
const customOutputPrice = args.has("output-usd-per-mtok")
  ? num("output-usd-per-mtok", NaN)
  : undefined;
const givenPricing = configuredPricing ?? (
  isFiniteNumber(customInputPrice) && customInputPrice >= 0 &&
  isFiniteNumber(customOutputPrice) && customOutputPrice >= 0
    ? { input: customInputPrice, output: customOutputPrice }
    : undefined
);
if (!givenPricing) {
  throw new Error(
    `No reviewed pricing is bundled for ${model}. Supply both --input-usd-per-mtok and ` +
      "--output-usd-per-mtok from the current OpenAI model page before running.",
  );
}
const pricing: Readonly<TokenPricing> = givenPricing;

let runOutputDir: string | null = null;
let out = "";
let pointerFile: string | null = null;
try {
  assertSafeResultsDir(RESULTS, ROOT, "OpenAI overload results root");
  if (explicitOut) {
    out = assertSafeOutputFile(explicitOut, ROOT, "OpenAI overload output file");
  } else {
    runOutputDir = assertSafeRunDir(
      runDirFor(RESULTS, OPENAI_OVERLOAD_SWEEP_NAME, runId),
      ROOT,
      "OpenAI overload run directory",
    );
    out = path.join(runOutputDir, "summary.json");
    pointerFile = latestPointerFile(RESULTS, OPENAI_OVERLOAD_SWEEP_NAME);
  }
} catch (error) {
  console.error(`\nRefusing to run: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How much of the provider's rate limits must be back before an arm or a calibration stage starts, and how long to wait for it. */
function rateLimitIsolationOptions() {
  return checkedRateLimitIsolation({
    targetRatio: num(
      "rate-limit-start-headroom-ratio",
      OPENAI_OVERLOAD_DEFAULT_RATE_LIMIT_START_HEADROOM_RATIO,
    ),
    timeoutMs: int("rate-limit-recovery-timeout-ms", 120_000),
    maxProbes: int("rate-limit-recovery-max-probes", 6),
  });
}

function writeSummary(summary: object) {
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  if (pointerFile) {
    mkdirSync(path.dirname(pointerFile), { recursive: true });
    writeFileSync(pointerFile, `${JSON.stringify({ runId, summary: repoRelative(out, ROOT) }, null, 2)}\n`, "utf8");
  }
  console.log(`\nWrote ${repoRelative(out, ROOT)}`);
}

const apiKey = dryRun ? null : process.env.OPENAI_API_KEY;
if (!dryRun && (typeof apiKey !== "string" || apiKey.trim().length === 0)) {
  throw new Error(
    "OPENAI_API_KEY is required for a live run. The key is read only from the caller process environment.",
  );
}

// A dry run sends nothing, so it has no key.
const { providerRequest } = overloadProvider({
  apiKey: apiKey ?? "",
  model,
  pricing,
  requestTimeoutMs,
  project: process.env.OPENAI_PROJECT,
  organization: process.env.OPENAI_ORGANIZATION,
});
const waitForRateLimitRecovery = rateLimitRecovery({ providerRequest, directUrl });
const runPacedCalibrationStage = pacedStageSender({ providerRequest, directUrl });
const runBurstStep = burstStepSender({ providerRequest, directUrl });

/** Prints a mode's plan and refuses one over the cap. True for a dry run, which ends here. */
function spendGuard(title: string, budget: object, worstCaseUsd: number) {
  console.log(`OpenAI overload ${title} spend guard:`);
  console.table([budget]);
  if (worstCaseUsd > maxUsd) {
    throw new Error(
      `Refusing to run: conservative worst-case cost $${worstCaseUsd.toFixed(6)} exceeds --max-usd=$${maxUsd.toFixed(4)}.`,
    );
  }
  if (dryRun) console.log("PASS dry-run: no API request was sent");
  return dryRun;
}

async function runCalibration() {
  const legacyBurstRequested = args.has("calibration-steps") || args.has("calibration-requests-per-worker");
  const strategy = str("calibration-strategy", legacyBurstRequested ? "burst" : "sustained");
  if (!new Set(["sustained", "burst"]).has(strategy)) {
    throw new Error("--calibration-strategy must be sustained or burst");
  }
  if (strategy === "burst") {
    return runBurstCalibration();
  }

  const rpsSteps = parseCsvPositiveNumbers(
    str("calibration-rps-steps", "10,20,30,40"),
    "--calibration-rps-steps",
  );
  const stageMs = int("calibration-stage-ms", 10_000);
  const baselineRequests = int("calibration-baseline-requests", 24);
  const baselineRps = num("calibration-baseline-rps", 4);
  const inputChars = int("calibration-input-chars", 128);
  const maxOutputTokens = int("calibration-max-output-tokens", 8);
  const latencyFactor = num("latency-factor", 2.0);
  const minThroughputRatio = num("calibration-min-throughput-ratio", 0.85);
  const rateLimitHeadroomRatio = num("calibration-rate-limit-headroom-ratio", 0.05);
  const rateLimitHeadroomSamples = int("calibration-rate-limit-headroom-samples", 3);
  const stopOnPressure = bool("stop-on-pressure", true);
  const rateLimitIsolation = rateLimitIsolationOptions();
  const settings = {
    strategy, rpsSteps, stageMs, baselineRequests, baselineRps, latencyFactor, minThroughputRatio,
    rateLimitHeadroomRatio, rateLimitHeadroomSamples, stopOnPressure,
  };

  assertSustainedCalibrationOptions({ ...settings, inputChars, maxOutputTokens });
  const { stagePlans, sampleRequest, worstCaseUsd, budget } = sustainedCalibrationPlan({
    ...settings, inputChars, maxOutputTokens, rateLimitIsolation, model, mode, pricing, maxUsd,
  });
  if (spendGuard("sustained calibration", budget, worstCaseUsd)) return;

  const recoveryGates: RecoveryGate[] = [];
  const baselineStartGate = await waitForRateLimitRecovery({
    label: "calibration-baseline",
    options: rateLimitIsolation,
  });
  recoveryGates.push(baselineStartGate);
  if (!baselineStartGate.passed) {
    writeSummary(calibrationNotStarted({
      generatedAt: new Date().toISOString(), model, budget, settings, rateLimitIsolation, recoveryGates, baselineStartGate,
    }));
    process.exitCode = 1;
    return;
  }

  console.log(`\nEstablishing baseline: ${baselineRequests} requests at ${baselineRps} RPS`);
  const baseline = await runPacedCalibrationStage({
    offeredRps: baselineRps,
    requestCount: baselineRequests,
    sampleRequest,
    stageLabel: "baseline",
  });
  assertUsableBaseline(baseline.summary);

  const stepResults: SustainedStep[] = [];
  let pressureDetected = false;
  let pressureStepRps: number | null = null;
  let invalidCalibration = false;
  const invalidReasons: string[] = [];

  for (const stage of stagePlans) {
    const startGate = await waitForRateLimitRecovery({
      label: `calibration-rps-${stage.offeredRps}`,
      options: rateLimitIsolation,
    });
    recoveryGates.push(startGate);
    if (!startGate.passed) {
      invalidCalibration = true;
      invalidReasons.push(`rate_limit_recovery_failed:${startGate.failureReason}`);
      break;
    }
    const result = await runPacedCalibrationStage({
      offeredRps: stage.offeredRps,
      requestCount: stage.requestCount,
      sampleRequest,
      stageLabel: `rps-${stage.offeredRps}`,
    });
    const { step, line } = judgeSustainedStage({
      stage, startGate, result, baseline: baseline.summary, latencyFactor, minThroughputRatio, rateLimitHeadroomRatio, rateLimitHeadroomSamples,
    });
    stepResults.push(step);
    console.log(line);

    if (step.invalidReasons.length > 0) {
      invalidCalibration = true;
      invalidReasons.push(...step.invalidReasons);
      break;
    }
    if (step.pressureReasons.length > 0) {
      pressureDetected = true;
      pressureStepRps = stage.offeredRps;
      if (stopOnPressure) break;
    }
  }

  writeSummary(sustainedCalibrationSummary({
    generatedAt: new Date().toISOString(), model, budget, settings, rateLimitIsolation, recoveryGates, baselineStartGate, baseline, stepResults,
    pressureDetected, pressureStepRps, invalidCalibration, invalidReasons,
  }));
}

async function runBurstCalibration() {
  const steps = parseCsvIntegers(str("calibration-steps", "1,2,4,8,12,16"), "--calibration-steps");
  const requestsPerWorker = int("calibration-requests-per-worker", 2);
  const inputChars = int("calibration-input-chars", 400);
  const maxOutputTokens = int("calibration-max-output-tokens", 24);
  const latencyFactor = num("latency-factor", 2.0);
  const stopOnPressure = bool("stop-on-pressure", true);
  assertBurstCalibrationOptions({ requestsPerWorker, inputChars, maxOutputTokens, latencyFactor });
  const { sampleRequest, worstCaseUsd, budget } = burstCalibrationPlan({
    steps, requestsPerWorker, inputChars, maxOutputTokens, model, mode, pricing, maxUsd,
  });
  if (spendGuard("legacy burst calibration", budget, worstCaseUsd)) return;

  const stepResults: BurstStep[] = [];
  let baselineP95: number | null = null;
  let pressureDetected = false;
  let pressureStep: number | null = null;
  for (const concurrency of steps) {
    const { records, elapsedMs } = await runBurstStep({ concurrency, requestsPerWorker, sampleRequest });
    const summary = summarizeRecords(records, elapsedMs);
    if (baselineP95 === null && summary.ttftMs.p95 !== null) baselineP95 = summary.ttftMs.p95;
    const reasons = burstPressureReasons({ summary, baselineP95, concurrency, steps, latencyFactor });
    const pressured = reasons.length > 0;
    stepResults.push({ concurrency, elapsedMs: +elapsedMs.toFixed(2), ...summary, pressureReasons: reasons });
    console.log(
      `legacy burst concurrency=${concurrency}: success=${summary.success}/${summary.offered}, ` +
        `provider429=${summary.provider429s}, ttftP95=${summary.ttftMs.p95 ?? "n/a"}ms` +
        (pressured ? ` PRESSURE(${reasons.join(",")})` : ""),
    );
    if (pressured) {
      pressureDetected = true;
      pressureStep = concurrency;
      if (stopOnPressure) break;
    }
  }

  writeSummary(burstCalibrationSummary({
    generatedAt: new Date().toISOString(), model, budget, steps, requestsPerWorker, latencyFactor, stopOnPressure, baselineP95,
    pressureDetected, pressureStep, stepResults,
  }));
}

async function runCompare() {
  const arms = parseArms(str("arms", "direct,static,moflux"));
  const runs = int("runs", 1);
  const seed = int("seed", 1);
  const durationMs = int("duration-ms", OPENAI_OVERLOAD_COMPARE_DEFAULTS.durationMs);
  const interactiveRps = num("interactive-rps", OPENAI_OVERLOAD_COMPARE_DEFAULTS.interactiveRps);
  const batchRps = num("batch-rps", OPENAI_OVERLOAD_COMPARE_DEFAULTS.batchRps);
  const batchStartMs = int("batch-start-ms", OPENAI_OVERLOAD_COMPARE_DEFAULTS.batchStartMs);
  const batchDurationMs = int("batch-duration-ms", OPENAI_OVERLOAD_COMPARE_DEFAULTS.batchDurationMs);
  const jitterFraction = num("jitter-fraction", OPENAI_OVERLOAD_COMPARE_DEFAULTS.jitterFraction);
  const interactiveInputChars = int(
    "interactive-input-chars",
    OPENAI_OVERLOAD_COMPARE_DEFAULTS.interactiveInputChars,
  );
  const batchInputChars = int("batch-input-chars", OPENAI_OVERLOAD_COMPARE_DEFAULTS.batchInputChars);
  const interactiveMaxOutputTokens = int(
    "interactive-max-output-tokens",
    OPENAI_OVERLOAD_COMPARE_DEFAULTS.interactiveMaxOutputTokens,
  );
  const batchMaxOutputTokens = int(
    "batch-max-output-tokens",
    OPENAI_OVERLOAD_COMPARE_DEFAULTS.batchMaxOutputTokens,
  );
  const staticCap = int("static-cap", OPENAI_OVERLOAD_COMPARE_DEFAULTS.maxConcurrent);
  const mofluxMaxConcurrent = int("moflux-max-concurrent", staticCap);
  const interactiveFloor = int("interactive-floor", OPENAI_OVERLOAD_COMPARE_DEFAULTS.interactiveFloor);
  const batchFloor = int("batch-floor", OPENAI_OVERLOAD_COMPARE_DEFAULTS.batchFloor);
  const cooldownMs = int("arm-cooldown-ms", 2_000);
  const jwksPort = int("jwks-port", 18_113);
  const rateLimitIsolation = rateLimitIsolationOptions();
  const workload = {
    durationMs, interactiveRps, batchRps, batchStartMs, batchDurationMs, jitterFraction, interactiveInputChars, batchInputChars,
    interactiveMaxOutputTokens, batchMaxOutputTokens,
  };
  const policy = { staticCap, mofluxMaxConcurrent, interactiveFloor, batchFloor };

  for (const warning of checkCompareOptions({ runs, seed, ...workload, ...policy, cooldownMs, jwksPort })) console.warn(warning);
  const { traces, worstCaseUsd, budget } = comparePlan({ arms, runs, seed, workload, rateLimitIsolation, model, mode, pricing, maxUsd });
  if (spendGuard("compare", budget, worstCaseUsd)) return;

  const identity = arms.includes("moflux") ? makeIdentityMaterial(runId) : null;
  let jwksServer: Server | null = null;
  let tyrConfigPath: string | null = null;
  let env: NodeJS.ProcessEnv = { ...process.env };
  if (arms.includes("moflux") && manageStack) {
    ensureDemoEnv(ENV_FILE, { quiet: true });
    env = { ...parseEnvFile(ENV_FILE), ...process.env };
  }

  const compose = (composeArgs: string[], options: RunOptions = {}) => composeCommand({
    project: PROJECT,
    envFile: ENV_FILE,
    composeFile: COMPOSE_FILE,
    args: composeArgs,
    cwd: ROOT,
    env: {
      ...env,
      ...(tyrConfigPath ? { MOFLUX_OPENAI_TYR_CONFIG: tyrConfigPath } : {}),
    },
    ...options,
  });

  const allRunResults: RunResult[] = [];
  const recoveryGates: ArmGate[] = [];
  let caughtError: Error | undefined;
  try {
    if (identity && manageStack) {
      assertDockerAvailable();
      ensureRuntimeImage({
        root: ROOT,
        image: env.MOFLUX_TYR_IMAGE,
        envKey: "MOFLUX_TYR_SOURCE_DIR",
        sourceDir: env.MOFLUX_TYR_SOURCE_DIR,
        repoName: "tyr-admission-controller",
        version: TYR_VERSION,
        label: "Tyr",
      });
      jwksServer = await startJwksServer(identity.jwks, jwksPort);
      const configDir = runOutputDir ?? path.dirname(out);
      mkdirSync(configDir, { recursive: true });
      tyrConfigPath = path.resolve(configDir, "tyr-overload.yaml");
      writeFileSync(
        tyrConfigPath,
        renderTyrOverloadConfig({
          modelPrefix: model,
          maxConcurrent: mofluxMaxConcurrent,
          interactiveFloor,
          batchFloor,
          maxOutputTokens: Math.max(interactiveMaxOutputTokens, batchMaxOutputTokens),
          jwksPort,
          issuer: identity.issuer,
          audience: identity.audience,
        }),
        "utf8",
      );
      compose(["down", "--volumes", "--remove-orphans"], { allowFailure: true });
      compose(["up", "-d", "--force-recreate", "tyr-openai-overload"], { inherit: true });
      await waitForTyr(mofluxUrl);
    }

    for (let runIndex = 0; runIndex < runs; runIndex += 1) {
      const runNumber = runIndex + 1;
      const { trace, fingerprint } = traces[runIndex];
      const rotation = runIndex % arms.length;
      const order = [...arms.slice(rotation), ...arms.slice(0, rotation)];
      const armResults: Record<string, ArmResult> = {};
      const runResult = { run: runNumber, seed: seed + runIndex, fingerprint, armOrder: order, arms: armResults };
      allRunResults.push(runResult);
      console.log(`\nrun ${runNumber}/${runs} trace=${fingerprint.slice(0, 12)} order=${order.join(" -> ")}`);

      for (let orderIndex = 0; orderIndex < order.length; orderIndex += 1) {
        const arm = order[orderIndex];
        if (orderIndex > 0 && cooldownMs > 0) await sleep(cooldownMs);
        const startGate = await waitForRateLimitRecovery({
          label: `compare-run-${runNumber}-${arm}`,
          options: rateLimitIsolation,
        });
        recoveryGates.push({ run: runNumber, arm, ...startGate });
        if (!startGate.passed) {
          throw new Error(`rate-limit recovery failed before run ${runNumber} ${arm}: ${startGate.failureReason}`);
        }
        const { records, elapsedMs } = await runCompareArm({
          arm, trace, runNumber, staticCap, identityTokens: identity ? identity.tokens : {}, providerRequest, directUrl, mofluxUrl,
        });
        armResults[arm] = {
          fingerprint,
          startHeadroom: startGate.startHeadroom,
          recoveryProbes: startGate.probes,
          recoveryWaitedMs: startGate.waitedMs,
          elapsedMs: +elapsedMs.toFixed(2),
          summary: summarizeArm(records, elapsedMs),
          records,
        };
        console.log(armLine(arm, armResults[arm].summary));
      }
    }
  } catch (error) {
    caughtError = error instanceof Error ? error : new Error(String(error));
  } finally {
    if (arms.includes("moflux") && manageStack && !keepStack) {
      try {
        compose(["down", "--volumes", "--remove-orphans"], { allowFailure: true });
      } catch {
        // Preserve the benchmark result/error below.
      }
    }
    await closeServer(jwksServer);
  }

  const summary = compareSummary({
    generatedAt: new Date().toISOString(), model, tyrVersion: TYR_VERSION, arms, runs, seed, workload, traces, policy, budget, worstCaseUsd, maxUsd,
    rateLimitIsolation, recoveryGates, allRunResults, caughtError,
    generatedTyrConfig: tyrConfigPath ? repoRelative(tyrConfigPath, ROOT) : null,
  });
  writeSummary(summary);
  if (caughtError) throw caughtError;
}

if (mode === "calibrate") await runCalibration();
else await runCompare();
