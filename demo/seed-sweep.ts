#!/usr/bin/env node
/**
 * seed-sweep.ts — canonical licensed MoFlux demo.
 *
 * Runs the existing, end-to-end-verified presenter once per seed. Every seed
 * produces a fresh no-control/MoFlux pair with the same configured workload
 * and provider seed. Raw evidence is copied into a dedicated directory before
 * the next seed starts, then the paired observations are summarized as medians
 * with min/max spread.
 *
 * Output goes to `results/runs/<sweep-name>/<run-id>/` and nowhere else. That
 * directory is generated, git-ignored and safe to delete. Reviewed evidence in
 * `results/` is never touched by a run; promoting a run to reviewed evidence is
 * a separate, explicit step:
 *
 *   node demo/publish-evidence.ts --as=video-seed-sweep
 *
 * Usage:
 *   npm run demo                         # automatic seeds 1-5 comparison
 *   npm run demo:auto                    # seeds 1-5, timed transitions
 *   node demo/seed-sweep.ts --seeds=3,7,11 --step
 *   node demo/seed-sweep.ts --seed=7    # backward-compatible single seed
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { adaptiveProofFailureMessage } from "./adaptive-proof-lib.ts";
import {
  buildSweepSummary,
  parseSeedSpec,
  sweepRuntime,
} from "./seed-sweep-lib.ts";
import {
  assertSafeResultsDir,
  assertSafeRunDir,
  latestPointerFile,
  repoRelative,
  runDir as runDirFor,
  runId as newRunId,
} from "./evidence-paths-lib.ts";
import { publishRun } from "./publish-evidence-lib.ts";
import { resolveControlArmNames } from "./control-arm-lib.ts";
import { printAggregate } from "./seed-sweep-report-lib.ts";
import type { SweepArmSummary, SweepRecord } from "../types/sweep.ts";

/** An arm's summary as the presenter wrote it: what a sweep reads of it, and what this script checks before it keeps the file. */
type PresentedArm = SweepArmSummary & {
  generatorSaturated?: unknown;
  /** The trace the load generator replayed. */
  trace?: { hash?: unknown } | null;
  scenario?: { provider?: { seed?: unknown } | null; trace?: { planned?: Record<string, unknown> | null } | null } | null;
  classes: Record<"interactive" | "batch", { logical?: unknown }>;
};

/** One seed's record while this script fills it in. */
type SeedRecord = Omit<SweepRecord, "baseline" | "moflux" | "controlArms" | "comparison" | "arms"> & {
  baseline: PresentedArm | null;
  moflux: PresentedArm | null;
  controlArms: Record<string, PresentedArm>;
  comparison: (NonNullable<SweepRecord["comparison"]> & { scenario?: { id?: unknown } | null }) | null;
  /** Where each arm's evidence file is, relative to the repository. */
  arms: Record<string, string>;
};

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RESULTS = process.env.MOFLUX_BENCH_RESULTS_DIR
  ? path.resolve(process.env.MOFLUX_BENCH_RESULTS_DIR)
  : path.join(ROOT, "results");
const PRESENTER = process.env.MOFLUX_BENCH_PRESENTER
  ? path.resolve(process.env.MOFLUX_BENCH_PRESENTER)
  : path.join(ROOT, "demo", "present.mjs");
/** Configuration errors are the user's problem to fix, not a stack trace to read. */
function refuse(error: unknown): never {
  console.error(`\nRefusing to run: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

try {
  assertSafeResultsDir(RESULTS, ROOT, "sweep results root");
} catch (error) {
  refuse(error);
}
mkdirSync(RESULTS, { recursive: true });

const rawArgs = new Map<string, string>();
const originalArgs = process.argv.slice(2);
for (const arg of originalArgs) {
  const match = /^--([^=]+)=(.*)$/.exec(arg);
  if (match) rawArgs.set(match[1], match[2]);
  else if (arg.startsWith("--")) rawArgs.set(arg.slice(2), "true");
}
const flag = (name: string) => rawArgs.get(name) === "true";
const num = (name: string, fallback: number) => (rawArgs.has(name) ? Number(rawArgs.get(name)) : fallback);
const str = (name: string, fallback: string) => rawArgs.get(name) ?? fallback;

if (rawArgs.has("seed") && rawArgs.has("seeds")) {
  throw new Error("use either --seed or --seeds, not both");
}

const mode = str("mode", "compare");
/**
 * Mirrors present.mjs. Declared here too so the wrapper knows which extra
 * result files to preserve and aggregate per seed.
 */
const CONTROL_ARM_FILES: Readonly<Record<string, string>> = {
  staticCap: "static-cap.json",
  staticPartition: "static-partition.json",
  redis: "redis-coordinated.json",
};
const CONTROL_ARM_NAMES: Readonly<Record<string, string>> = { "static-cap": "staticCap", "static-partition": "staticPartition", redis: "redis" };
// Resolved through the same helper the presenter uses, so "all" cannot mean one
// set of arms to the presenter and another to this wrapper.
const CONTROL_ARM_KEYS = resolveControlArmNames(
  str("control-arms", ""),
  Object.keys(CONTROL_ARM_NAMES),
).map((name) => CONTROL_ARM_NAMES[name]);
if (!new Set(["compare", "baseline", "moflux"]).has(mode)) {
  throw new Error(`unsupported --mode=${mode}; expected compare, baseline, or moflux`);
}
const seedSpec = rawArgs.has("seed") ? rawArgs.get("seed") : str("seeds", "1-5");
const seeds = parseSeedSpec(seedSpec);
const fault = flag("fault");
const step = flag("step");
const pauseMs = num("pause-ms", 2500);
const keepStack = !flag("cleanup");
const openGrafana = !flag("no-open");
const requireAdaptiveProof = flag("require-adaptive-proof");
const adaptiveProofContext = str("adaptive-proof-context", "default");
if (!new Set(["default", "headroom-compare"]).has(adaptiveProofContext)) {
  throw new Error(
    `unsupported --adaptive-proof-context=${adaptiveProofContext}; expected default or headroom-compare`,
  );
}

if (!Number.isFinite(pauseMs) || pauseMs < 0) throw new Error("--pause-ms must be non-negative");
if (fault && mode === "baseline") throw new Error("--fault is not meaningful with --mode=baseline");

const BOLD = "\u001b[1m";
const DIM = "\u001b[2m";
const CYAN = "\u001b[36m";
const YELLOW = "\u001b[33m";
const GREEN = "\u001b[32m";
const RED = "\u001b[31m";
const OFF = "\u001b[0m";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const rl = createInterface({ input: process.stdin, output: process.stdout });

function say(...lines: string[]) {
  for (const line of lines) console.log(`${DIM}   ${line}${OFF}`);
}

async function cue(text: string) {
  if (step) {
    await new Promise((resolve) => rl.question(`\n${YELLOW}   [enter] ${text}${OFF}`, resolve));
  } else if (pauseMs > 0) {
    await sleep(pauseMs);
  }
}

function scratchPaths(): Record<string, string> {
  return {
    baseline: path.join(SCRATCH, "baseline.json"),
    moflux: path.join(SCRATCH, fault ? "moflux-enforce-fault.json" : "moflux-enforce.json"),
    armComparisons: path.join(SCRATCH, "arm-comparisons.json"),
    ...Object.fromEntries(
      CONTROL_ARM_KEYS.map((key) => [key, path.join(SCRATCH, CONTROL_ARM_FILES[key])]),
    ),
    comparison: path.join(SCRATCH, fault ? "video-comparison-fault.json" : "video-comparison.json"),
    trace: path.join(SCRATCH, "scenario-trace.json"),
  };
}

function outputNames(seed: number): Record<string, string> {
  return {
    baseline: `baseline-seed-${seed}.json`,
    moflux: `${fault ? "moflux-enforce-fault" : "moflux-enforce"}-seed-${seed}.json`,
    armComparisons: `arm-comparisons-seed-${seed}.json`,
    ...Object.fromEntries(
      CONTROL_ARM_KEYS.map((key) => [
        key,
        `${CONTROL_ARM_FILES[key].replace(/\.json$/, "")}-seed-${seed}.json`,
      ]),
    ),
    comparison: `${fault ? "comparison-fault" : "comparison"}-seed-${seed}.json`,
    trace: `trace-seed-${seed}.json`,
  };
}

function sweepName() {
  if (mode === "baseline") return "baseline-seed-sweep";
  if (mode === "moflux") return fault ? "moflux-fault-seed-sweep" : "moflux-seed-sweep";
  return fault ? "video-seed-sweep-fault" : "video-seed-sweep";
}

/**
 * Every artifact of this run lives under one generated directory.
 *
 * Nothing here is ever `results/<sweep-name>.json` or `results/<sweep-name>/`.
 * Those hold reviewed evidence and are written only by publish-evidence.ts.
 */
const RUN_ID = str("run-id", newRunId());
const SWEEP_NAME = sweepName();
let sweepDir: string;
try {
  sweepDir = assertSafeRunDir(runDirFor(RESULTS, SWEEP_NAME, RUN_ID), ROOT, "sweep run directory");
} catch (error) {
  refuse(error);
}
const summaryFile = path.join(sweepDir, "summary.json");
const SCRATCH = path.join(sweepDir, "scratch");
const pointerFile = latestPointerFile(RESULTS, SWEEP_NAME);
const publishAs = str("publish-as", "").trim();
const relativePath = (file: string) => repoRelative(file, ROOT);

function childArgs(seed: number, index: number) {
  const wrapperOnly = new Set([
    "seed",
    "seeds",
    "step",
    "pause-ms",
    "mode",
    "cleanup",
    "no-open",
    "run-id",
    "publish-as",
    "force-publish",
    "require-adaptive-proof",
    "adaptive-proof-context",
  ]);
  const forwarded = originalArgs.filter((arg) => {
    const match = /^--([^=]+)(?:=.*)?$/.exec(arg);
    return !match || !wrapperOnly.has(match[1]);
  });

  forwarded.push(`--mode=${mode}`, `--seed=${seed}`, "--pause-ms=0");
  if (!openGrafana || index > 0) forwarded.push("--no-open");
  if (!keepStack && index === seeds.length - 1) forwarded.push("--cleanup");
  return forwarded;
}

let activePresenter: ChildProcess | null = null;

async function runPresenter(seed: number, index: number) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [PRESENTER, ...childArgs(seed, index)], {
      cwd: ROOT,
      // The presenter writes its scratch files into whatever results directory
      // it is given. Handing it this run's scratch directory is what keeps
      // per-seed output out of `results/` entirely.
      env: { ...process.env, MOFLUX_BENCH_RESULTS_DIR: SCRATCH },
      stdio: "inherit",
    });
    activePresenter = child;
    child.once("error", (error) => {
      activePresenter = null;
      reject(error);
    });
    child.once("exit", (code, signal) => {
      activePresenter = null;
      if (code === 0) resolve();
      else reject(new Error(`seed ${seed} presenter failed (${signal ? `signal ${signal}` : `exit code ${code}`})`));
    });
  });
}

function readRequired<Shape>(file: string, label: string): Shape {
  if (!existsSync(file)) throw new Error(`${label} did not write ${path.relative(ROOT, file)}`);
  return JSON.parse(readFileSync(file, "utf8"));
}

function validateSeed(summary: PresentedArm | null | undefined, seed: number, label: string) {
  const workloadSeed = Number(summary?.scenario?.workload?.seed);
  const providerSeed = Number(summary?.scenario?.provider?.seed);
  if (workloadSeed !== seed || providerSeed !== seed) {
    throw new Error(
      `${label} seed mismatch: expected ${seed}, got workload=${workloadSeed}, provider=${providerSeed}`,
    );
  }
  if (Number(summary?.generatorSaturated ?? 0) !== 0) {
    throw new Error(`${label} seed ${seed} saturated the load generator`);
  }
  const trace = summary?.scenario?.trace;
  if (!trace?.hash || summary?.trace?.hash !== trace.hash) {
    throw new Error(`${label} seed ${seed} did not replay its recorded trace`);
  }
  for (const cls of ["interactive", "batch"] as const) {
    const classSummary = summary?.classes?.[cls];
    if (Number(classSummary?.logical) !== Number(trace?.planned?.[cls])) {
      throw new Error(`${label} seed ${seed} ${cls} request count differs from its trace`);
    }
    const snapshots = classSummary?.localRejectSnapshots;
    if (!Array.isArray(snapshots)) {
      throw new Error(`${label} seed ${seed} ${cls} omitted local rejection snapshots`);
    }
    if (snapshots.length !== Number(classSummary?.localReject ?? 0)) {
      throw new Error(
        `${label} seed ${seed} ${cls} preserved ${snapshots.length} rejection snapshots for ` +
        `${classSummary?.localReject ?? 0} local rejects`,
      );
    }
  }
}

function preserveSeed(seed: number) {
  const scratch = scratchPaths();
  const names = outputNames(seed);
  const record: SeedRecord = {
    seed,
    baseline: null,
    moflux: null,
    comparison: null,
    scenario: null,
    arms: {},
    controlArms: {},
    armComparisons: null,
  };

  if (mode === "compare" || mode === "baseline") {
    record.baseline = readRequired<PresentedArm>(scratch.baseline, "baseline");
    validateSeed(record.baseline, seed, "baseline");
    const target = path.join(sweepDir, names.baseline);
    copyFileSync(scratch.baseline, target);
    record.arms.baseline = relativePath(target);
    record.scenario = record.baseline.scenario;
  }

  if (mode === "compare" || mode === "moflux") {
    record.moflux = readRequired<PresentedArm>(scratch.moflux, "MoFlux");
    validateSeed(record.moflux, seed, "MoFlux");
    const target = path.join(sweepDir, names.moflux);
    copyFileSync(scratch.moflux, target);
    record.arms.moflux = relativePath(target);
    record.scenario ??= record.moflux.scenario;
  }

  for (const key of CONTROL_ARM_KEYS) {
    const summary = readRequired<PresentedArm>(scratch[key], key);
    validateSeed(summary, seed, key);
    if (summary.scenario?.id !== record.scenario?.id) {
      throw new Error(`seed ${seed} ${key} scenario fingerprint differs from the baseline`);
    }
    const target = path.join(sweepDir, names[key]);
    copyFileSync(scratch[key], target);
    record.arms[key] = relativePath(target);
    record.controlArms[key] = summary;
  }

  if (CONTROL_ARM_KEYS.length > 0) {
    const target = path.join(sweepDir, names.armComparisons);
    copyFileSync(scratch.armComparisons, target);
    record.arms.armComparisons = relativePath(target);
    record.armComparisons = readRequired<SeedRecord["armComparisons"]>(target, "arm comparisons");
  }

  const trace = readRequired<{ hash?: unknown }>(scratch.trace, "request trace");
  if (trace.hash !== record.scenario?.trace?.hash) {
    throw new Error(`seed ${seed} trace evidence does not match the arm scenario`);
  }
  const traceTarget = path.join(sweepDir, names.trace);
  copyFileSync(scratch.trace, traceTarget);
  record.arms.trace = relativePath(traceTarget);

  if (mode === "compare") {
    record.comparison = readRequired<NonNullable<SeedRecord["comparison"]>>(scratch.comparison, "comparison");
    // A paired sweep read both arms above.
    if (record.baseline?.scenario?.id !== record.moflux?.scenario?.id) {
      throw new Error(`seed ${seed} is invalid: baseline and MoFlux scenario fingerprints differ`);
    }
    if (record.comparison.scenario?.id !== record.baseline?.scenario?.id) {
      throw new Error(`seed ${seed} comparison scenario fingerprint differs from its arm results`);
    }
    const target = path.join(sweepDir, names.comparison);
    copyFileSync(scratch.comparison, target);
    record.arms.comparison = relativePath(target);
  }

  return record;
}

/**
 * Opt-in promotion. Absent `--publish-as`, a sweep leaves reviewed evidence
 * exactly as it found it — which is the whole point of the run directory.
 */
async function promote(name: string) {
  const report = publishRun({
    root: ROOT,
    resultsRoot: RESULTS,
    runDir: sweepDir,
    name,
    force: flag("force-publish"),
  });
  console.log(
    `\n${GREEN}${BOLD}   ${report.replaced ? "Replaced" : "Published"} evidence "${report.name}"${OFF}`,
  );
  console.log(`   summary:  ${report.summary}`);
  console.log(`   per-seed: ${report.directory}/ (${report.files} files)`);
  if (report.replaced) {
    console.log(
      `${YELLOW}   Previous evidence was overwritten. Review before committing:${OFF}`,
    );
    console.log(`${YELLOW}   git diff --stat -- ${report.summary} ${report.directory}${OFF}`);
  }
}

let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    interrupted = true;
    try {
      activePresenter?.kill("SIGTERM");
    } catch {
      // already stopped
    }
    console.error(`\n${RED}Seed sweep interrupted. Existing per-seed evidence was left in place.${OFF}`);
    process.exit(1);
  });
}

try {
  // A fresh run identifier means this directory should not exist. If it does,
  // an explicit --run-id was reused; clearing it is safe because
  // assertSafeRunDir has already proved it holds no reviewed evidence.
  rmSync(sweepDir, { recursive: true, force: true });
  mkdirSync(sweepDir, { recursive: true });
  mkdirSync(SCRATCH, { recursive: true });

  console.log(`${BOLD}MoFlux licensed demo — ${mode === "compare" ? "paired " : ""}seed sweep${OFF}`);
  say(
    `run: ${relativePath(sweepDir)}/`,
    `seeds: ${seeds.join(", ")}`,
    `mode: ${mode}${fault ? " with replica fault" : ""}`,
    mode === "compare"
      ? "Each seed generates one immutable request trace and replays that exact logical arrival schedule through both arms."
      : "Each seed is a fresh configured scenario; raw evidence is preserved before the next run.",
    "The final claim uses medians with min/max spread, while every raw run remains inspectable.",
  );

  const records: SeedRecord[] = [];
  for (let index = 0; index < seeds.length; index += 1) {
    const seed = seeds[index];
    await cue(`run seed ${seed} (${index + 1}/${seeds.length})`);
    console.log(`\n${CYAN}${BOLD}════════ SEED ${seed} (${index + 1}/${seeds.length}) ════════${OFF}`);

    for (const file of Object.values(scratchPaths())) rmSync(file, { force: true });
    await runPresenter(seed, index);
    const record = preserveSeed(seed);
    records.push(record);
    // Fail at the seed that changed runtime, not after the remaining seeds.
    sweepRuntime(records);
    console.log(`${GREEN}   ✓ preserved seed ${seed} evidence in ${relativePath(sweepDir)}${OFF}`);
  }

  const summary = buildSweepSummary({
    mode,
    fault,
    seeds,
    records,
    adaptiveProofContext,
  });
  writeFileSync(summaryFile, JSON.stringify(summary, null, 2));
  if (requireAdaptiveProof) {
    const failure = adaptiveProofFailureMessage(summary.adaptiveProof);
    if (failure) {
      throw new Error(
        `adaptive 28/4 acceptance gate failed: ${failure}. ` +
          `The complete evidence remains at ${relativePath(summaryFile)}`,
      );
    }
  }

  // A stable path to the newest run, so tooling never has to guess a run id
  // and never has to fall back to reading reviewed evidence.
  writeFileSync(
    pointerFile,
    `${JSON.stringify(
      {
        sweep: SWEEP_NAME,
        runId: RUN_ID,
        generatedAt: summary.generatedAt,
        seeds: summary.seeds,
        run: relativePath(sweepDir),
        summary: relativePath(summaryFile),
      },
      null,
      2,
    )}\n`,
  );
  printAggregate(summary, { fault });

  console.log(`\n${GREEN}${BOLD}   Seed sweep complete.${OFF}`);
  console.log(`   summary: ${relativePath(summaryFile)}`);
  console.log(`   raw runs: ${relativePath(sweepDir)}/`);
  console.log(`   latest:  ${relativePath(pointerFile)}`);

  // The single-pair presenter uses these names as scratch space. Remove them so
  // the last seed cannot be mistaken for the sweep result.
  for (const file of Object.values(scratchPaths())) rmSync(file, { force: true });
  rmSync(SCRATCH, { recursive: true, force: true });

  if (publishAs) {
    await promote(publishAs);
  } else {
    say(
      "This run did not modify any reviewed evidence.",
      `Promote it deliberately with: node demo/publish-evidence.ts --as=${SWEEP_NAME}`,
    );
  }
  say(
    "Report the aggregate, not the last seed's scratch files.",
    keepStack ? "Stop the demo later with: npm run demo:down" : "The demo stack was stopped after the final seed.",
  );
} catch (error) {
  if (!interrupted) {
    console.error(`\n${RED}${BOLD}Seed sweep failed:${OFF} ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exitCode = 1;
} finally {
  rl.close();
}
