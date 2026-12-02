#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildTrace } from "../load/trace-lib.ts";
import {
  ASYNC_BULKHEAD_LLM_VERSION,
  ASYNC_BULKHEAD_TS_VERSION,
  LATCHFLO_VERSION,
  TYR_VERSION,
  ensureDemoEnv,
} from "./env-lib.ts";
import {
  assertHostPortFree,
  launchNode,
  sleep,
  stopHostChildren,
  terminateHostChild,
  waitForChildOutput,
} from "./host-process-lib.ts";
import { startIdentityFixture } from "./identity-fixture-lib.ts";
import type { IdentityFixture } from "./identity-fixture-lib.ts";
import { assertProviderIdentity, tenantFleet } from "./tenant-fairness-fleet-lib.ts";
import {
  compareTenantFairness,
  TENANT_FAIRNESS_POLICY,
  tenantFairnessProof,
} from "./tenant-fairness-lib.ts";
import { tenantObservation } from "./tenant-fairness-observation-lib.ts";
import type { LadderRow } from "./tenant-fairness-observation-lib.ts";
import { parseEnv, tenantPrerequisites } from "./tenant-fairness-prerequisites-lib.ts";
import { ladderLines, parseSeeds, seedLine, tenantFairnessSummary } from "./tenant-fairness-run-lib.ts";
import type { ClassGrantsPolicy, TenantSeedRow } from "./tenant-fairness-run-lib.ts";
import type { LoadSummary } from "../types/summary.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE_COMPOSE = path.join(ROOT, "demo", "compose.yaml");
const CLASSES_COMPOSE = path.join(ROOT, "demo", "classes", "compose.yaml");
const ENV_FILE = process.env.MOFLUX_BENCH_ENV_FILE
  ? path.resolve(process.env.MOFLUX_BENCH_ENV_FILE)
  : path.join(ROOT, "demo", "moflux", ".env");
const IDENTITY_RUNTIME = path.join(ROOT, "demo", "classes", "runtime");
const RESULTS_ROOT = process.env.MOFLUX_BENCH_RESULTS_DIR
  ? path.resolve(process.env.MOFLUX_BENCH_RESULTS_DIR)
  : path.join(ROOT, "results", "runs", "tenant-fairness");
const TYR_PORTS = [8101, 8102, 8103, 8104];
const TYR_SERVICES = ["tyr-r1", "tyr-r2", "tyr-r3", "tyr-r4"];
const PROVIDER_PORT = 9000;
const LATCHFLO_URL = "http://127.0.0.1:18080";
const ENROLLMENT_TTL_MS = 3000;
const STEADY_TTL_MS = TENANT_FAIRNESS_POLICY.adaptive.grantTtlMs;

const args = new Map<string, string>();
for (const arg of process.argv.slice(2)) {
  const match = /^--([^=]+)=(.*)$/.exec(arg);
  if (match) args.set(match[1], match[2]);
  else if (arg.startsWith("--")) args.set(arg.slice(2), "true");
}
const str = (name: string, fallback: string) => args.get(name) ?? fallback;
const num = (name: string, fallback: number) => args.has(name) ? Number(args.get(name)) : fallback;
const flag = (name: string) => args.get(name) === "true";

const OPT = Object.freeze({
  seeds: parseSeeds(str("seeds", "1-5")),
  durationMs: num("duration-ms", 30000),
  pauseMs: num("pause-ms", 0),
  requireProof: flag("require-proof"),
  doctor: flag("doctor"),
  keepStack: flag("keep-stack"),
  /**
   * Adds the two restoration-enforceability arms introduced with Latchflo
   * 0.15.0 and Tyr 0.30.0.
   *
   * Off by default so the published four-arm comparison keeps running exactly
   * the arms it has always run. The ladder is additive: it replays the same
   * trace through `sim-unlent` (an allocation-enforced token slice) and
   * `sim-deadline` (that plus Tyr's bounded borrowed-slot deadline), so the
   * mechanism is the only variable against `sim-adaptive`.
   */
  restorationLadder: flag("restoration-ladder"),
});
if (!Number.isSafeInteger(OPT.durationMs) || OPT.durationMs < 15000) {
  throw new Error("--duration-ms must be an integer of at least 15000");
}

const WORKLOAD_BASE = Object.freeze({
  durationMs: OPT.durationMs,
  interactiveRps: 6,
  interactiveInputChars: 1200,
  interactiveMaxTokens: 400,
  batchStartMs: 5000,
  batchDurationMs: OPT.durationMs - 5000,
  batchRps: 5,
  batchInputChars: 15000,
  batchMaxTokens: 4000,
  maxAttempts: 3,
  backoffBaseMs: 250,
  sizeDistribution: "uniform",
  interactiveSizeSigma: 0.75,
  batchSizeSigma: 0,
  inFlightCeiling: 3000,
  windowMs: OPT.durationMs,
});

const { command, validatePrerequisites } = tenantPrerequisites({ root: ROOT, envFile: ENV_FILE });

function composeArgs(...rest: string[]) {
  return [
    "compose", "--env-file", ENV_FILE,
    "-f", BASE_COMPOSE, "-f", CLASSES_COMPOSE,
    ...rest,
  ];
}
function compose(...rest: string[]) { return command("docker", composeArgs(...rest)); }

async function runLoadgen({ seed, model, arm, traceFile, outFile, tokens }: {
  seed: number;
  /** The model name, which routes the request to the arm's pool. */
  model: string;
  arm: string;
  traceFile: string;
  outFile: string;
  /** The identity fixture's tokens. The premium tenant sends the interactive class, the noisy tenant the batch class. */
  tokens: Readonly<Record<string, string>>;
}) {
  rmSync(outFile, { force: true });
  const targets = TYR_PORTS.map((port) => `http://127.0.0.1:${port}`);
  const child = launchNode("loadgen", "load/loadgen.ts", [
    `--targets=${targets.join(",")}`,
    `--interactive-targets=${targets.join(",")}`,
    `--batch-targets=${targets.join(",")}`,
    `--interactive-model=${model}`,
    `--batch-model=${model}`,
    `--interactive-identity-token=${tokens.premium}`,
    `--batch-identity-token=${tokens.noisy}`,
    `--arm-label=${arm}`,
    "--provider-api=anthropic",
    `--duration-ms=${WORKLOAD_BASE.durationMs}`,
    `--seed=${seed}`,
    `--interactive-rps=${WORKLOAD_BASE.interactiveRps}`,
    `--interactive-input-chars=${WORKLOAD_BASE.interactiveInputChars}`,
    `--interactive-max-tokens=${WORKLOAD_BASE.interactiveMaxTokens}`,
    `--batch-start-ms=${WORKLOAD_BASE.batchStartMs}`,
    `--batch-duration-ms=${WORKLOAD_BASE.batchDurationMs}`,
    `--batch-rps=${WORKLOAD_BASE.batchRps}`,
    `--batch-input-chars=${WORKLOAD_BASE.batchInputChars}`,
    `--batch-max-tokens=${WORKLOAD_BASE.batchMaxTokens}`,
    `--max-attempts=${WORKLOAD_BASE.maxAttempts}`,
    `--backoff-base-ms=${WORKLOAD_BASE.backoffBaseMs}`,
    `--size-distribution=${WORKLOAD_BASE.sizeDistribution}`,
    `--interactive-size-sigma=${WORKLOAD_BASE.interactiveSizeSigma}`,
    `--batch-size-sigma=${WORKLOAD_BASE.batchSizeSigma}`,
    `--in-flight-ceiling=${WORKLOAD_BASE.inFlightCeiling}`,
    `--window-ms=${WORKLOAD_BASE.windowMs}`,
    `--trace-file=${traceFile}`,
    "--metrics-port=0",
    `--out=${outFile}`,
  ]);
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  if (exit.code !== 0) {
    throw new Error(`load generator failed for ${arm} (${exit.signal ?? `exit ${exit.code}`})`);
  }
  if (!existsSync(outFile)) throw new Error(`load generator did not write ${outFile}`);
  const loaded: LoadSummary = JSON.parse(readFileSync(outFile, "utf8"));
  const summary = Object.assign(loaded, {
    tenantWorkloads: { interactive: "premium", batch: "noisy" },
    runtime: {
      tyr: TYR_VERSION,
      latchflo: LATCHFLO_VERSION,
      asyncBulkheadLlm: ASYNC_BULKHEAD_LLM_VERSION,
      asyncBulkheadTs: ASYNC_BULKHEAD_TS_VERSION,
    },
  });
  writeFileSync(outFile, JSON.stringify(summary, null, 2));
  return summary;
}

let identity: IdentityFixture | null = null;
let stackStarted = false;
try {
  ensureDemoEnv(ENV_FILE, { quiet: true });
  const env = parseEnv(ENV_FILE);
  validatePrerequisites(env);
  await assertHostPortFree(PROVIDER_PORT, { label: "provider simulator" });
  await assertHostPortFree(9010, { label: "identity fixture" });
  const fixture = await startIdentityFixture(IDENTITY_RUNTIME);
  identity = fixture;
  if (OPT.doctor) {
    console.log(`PASS  tenant-fairness prerequisites (Tyr ${TYR_VERSION}, Latchflo ${LATCHFLO_VERSION})`);
    process.exitCode = 0;
  } else {
    const adminToken = env.LATCHFLO_ADMIN_TOKEN;
    const runId = new Date().toISOString().replaceAll(":", "").replaceAll(".", "");
    const outputDir = path.join(RESULTS_ROOT, runId);
    mkdirSync(outputDir, { recursive: true });
    const rows: TenantSeedRow[] = [];
    let classGrants: ClassGrantsPolicy | null = null;
    const { readTyrStats, bootstrapTenantStack } = tenantFleet({
      latchfloUrl: LATCHFLO_URL,
      tyrPorts: TYR_PORTS,
      tyrServices: TYR_SERVICES,
      operatorToken: () => fixture.tokens.operator,
      compose,
      enrollmentTtlMs: ENROLLMENT_TTL_MS,
      steadyTtlMs: STEADY_TTL_MS,
    });
    const {
      waitForAdaptiveNoisyFloorLent, observeAdaptiveLending, waitForAdaptiveNoisyFloorRestored,
      collectAdaptiveClassHandoff, collectRestorationLadder,
    } = tenantObservation({ latchfloUrl: LATCHFLO_URL, readTyrStats, durationMs: WORKLOAD_BASE.durationMs });

    for (const seed of OPT.seeds) {
      stackStarted = true;
      const fleet = await bootstrapTenantStack(adminToken);
      if (classGrants === null) {
        classGrants = fleet.aggregate;
      } else if (JSON.stringify(fleet.aggregate) !== JSON.stringify(classGrants)) {
        throw new Error(`tenant-fairness policy drifted across seed reset ${seed}`);
      }
      const workload = { ...WORKLOAD_BASE, seed };
      const trace = buildTrace(workload);
      const traceFile = path.join(outputDir, `trace-seed-${seed}.json`);
      writeFileSync(traceFile, JSON.stringify(trace, null, 2));
      const provider = launchNode("provider", "sim/provider-sim.ts", [
        `--port=${PROVIDER_PORT}`,
        "--envelope=32", "--queue=8", "--sigma=0.25", "--kappa=0", "--r1=400",
        "--input-char-ratio=3.6", "--input-jitter=0.04", `--seed=${seed}`,
      ]);
      const providerReady = await waitForChildOutput(provider, `provider-sim :${PROVIDER_PORT}`, {
        timeoutMs: 15000, label: "provider simulator",
      });
      // The banner proves a socket bound, not that this address reaches this
      // process. See demo/present.mjs for the failure that motivated it.
      await assertProviderIdentity(providerReady.line, PROVIDER_PORT);
      const shared = await runLoadgen({
        seed,
        model: "sim-model-shared",
        arm: "moflux-pool-only",
        traceFile,
        outFile: path.join(outputDir, `shared-seed-${seed}.json`),
        tokens: fixture.tokens,
      });
      await sleep(1000);
      const ceilings = await runLoadgen({
        seed,
        model: "sim-model-ceilings",
        arm: "moflux-class-ceilings",
        traceFile,
        outFile: path.join(outputDir, `ceilings-seed-${seed}.json`),
        tokens: fixture.tokens,
      });
      await sleep(1000);
      const protectedArm = await runLoadgen({
        seed,
        model: "sim-model-protected",
        arm: "moflux-protected-class-floors",
        traceFile,
        outFile: path.join(outputDir, `protected-seed-${seed}.json`),
        tokens: fixture.tokens,
      });
      await sleep(1000);
      const adaptivePrecondition = await waitForAdaptiveNoisyFloorLent(adminToken);
      writeFileSync(
        path.join(outputDir, `adaptive-precondition-seed-${seed}.json`),
        JSON.stringify(adaptivePrecondition, null, 2),
      );
      const adaptiveStartedAt = Date.now();
      const [adaptiveArm, sampledAdaptiveObservation] = await Promise.all([
        runLoadgen({
          seed,
          model: "sim-model-adaptive",
          arm: "moflux-adaptive-class-floors",
          traceFile,
          outFile: path.join(outputDir, `adaptive-seed-${seed}.json`),
          tokens: fixture.tokens,
        }),
        observeAdaptiveLending(adminToken, adaptiveStartedAt, adaptivePrecondition),
      ]);
      const adaptiveObservation = await waitForAdaptiveNoisyFloorRestored(
        adminToken,
        adaptiveStartedAt,
        sampledAdaptiveObservation,
      );
      writeFileSync(
        path.join(outputDir, `adaptive-lending-seed-${seed}.json`),
        JSON.stringify(adaptiveObservation, null, 2),
      );
      // Collected before the ladder runs, and deliberately so. Latchflo serves
      // `/v1/events` newest-first with a hard cap of 1000, so this evidence has
      // a limited shelf life: the adaptive arm's `admission_class.handoff_*`
      // events are dropped once enough newer events accumulate. Running the two
      // ladder arms first — roughly ninety seconds of load, against a fleet
      // whose event rate is now higher because two more pools have lending
      // enabled — pushed those events out of the window and silently emptied
      // the handoff proof. The ladder must not sit between the adaptive arm and
      // this read.
      const adaptiveHandoffEvidence = await collectAdaptiveClassHandoff(adminToken, adaptiveStartedAt);
      writeFileSync(
        path.join(outputDir, `adaptive-handoff-seed-${seed}.json`),
        JSON.stringify(adaptiveHandoffEvidence, null, 2),
      );
      // The restoration ladder replays the same trace through the two arms
      // whose only difference from `sim-adaptive` is which release mechanism
      // guards the protected floor.
      let ladder: Record<string, LadderRow> | null = null;
      if (OPT.restorationLadder) {
        const arms: Record<string, LoadSummary> = {};
        for (const [key, model, arm] of [
          ["unlent", "sim-model-unlent", "moflux-unlent-token-floor"],
          ["deadline", "sim-model-deadline", "moflux-unlent-plus-slot-deadline"],
        ]) {
          await sleep(1000);
          arms[key] = await runLoadgen({
            seed,
            model,
            arm,
            traceFile,
            outFile: path.join(outputDir, `${key}-seed-${seed}.json`),
            tokens: fixture.tokens,
          });
        }
        ladder = await collectRestorationLadder(adminToken, arms);
        writeFileSync(
          path.join(outputDir, `restoration-ladder-seed-${seed}.json`),
          JSON.stringify(ladder, null, 2),
        );
      }
      await terminateHostChild(provider);
      const comparison = compareTenantFairness(shared, ceilings, protectedArm, adaptiveArm);
      const adaptiveLending = adaptiveObservation.summary;
      const adaptiveHandoff = adaptiveHandoffEvidence.summary;
      const proof = tenantFairnessProof(comparison, adaptiveLending, adaptiveHandoff);
      const row: TenantSeedRow = {
        seed, comparison, adaptiveLending, adaptiveHandoff, proof,
        ...(ladder === null ? {} : { restorationLadder: ladder }),
      };
      rows.push(row);
      writeFileSync(path.join(outputDir, `comparison-seed-${seed}.json`), JSON.stringify(row, null, 2));
      console.log(seedLine(row));
      if (ladder !== null) {
        for (const line of ladderLines(ladder)) console.log(line);
      }
      if (OPT.requireProof && !proof.passed) {
        throw new Error(`tenant-fairness proof failed for seed ${seed}: ${JSON.stringify(proof.checks)}`);
      }
      if (OPT.pauseMs > 0) await sleep(OPT.pauseMs);
    }

    if (classGrants === null) throw new Error("tenant-fairness produced no seed policy");
    const summary = tenantFairnessSummary(rows, classGrants, new Date().toISOString());
    writeFileSync(path.join(outputDir, "summary.json"), JSON.stringify(summary, null, 2));
    const scenarioId = createHash("sha256")
      .update(JSON.stringify({ workload: WORKLOAD_BASE, policy: classGrants, seeds: OPT.seeds }))
      .digest("hex").slice(0, 12);
    writeFileSync(path.join(outputDir, "summary.json"), JSON.stringify(Object.assign(summary, { scenarioId }), null, 2));
    console.log(`wrote ${path.relative(ROOT, path.join(outputDir, "summary.json"))}`);
    if (OPT.requireProof && !summary.passed) process.exitCode = 1;
  }
} finally {
  await stopHostChildren();
  if (identity) await identity.close().catch(() => {});
  if (stackStarted && !OPT.keepStack) {
    command("docker", composeArgs("down", "--volumes", "--remove-orphans"), { allowFailure: true, quiet: true });
  }
  if (!OPT.keepStack) rmSync(IDENTITY_RUNTIME, { recursive: true, force: true });
}
