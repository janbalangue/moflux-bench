#!/usr/bin/env node
/** Regenerate reporting without rewriting input evidence or running inference. */
import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeOutputFile } from "./evidence-paths-lib.ts";
import { isFiniteNumber, summarizeVllmTelemetry } from "./vllm-telemetry-lib.ts";
import { vllmSeedProof } from "./vllm-proof-lib.ts";
import { compareVllmArms, vllmSweepProof } from "./vllm-sweep-proof-lib.ts";
import { summarizeBorrowAccounting, correlateReturnEvidence } from "./vllm-reporting-lib.ts";
import type { BorrowAccountingSource } from "./vllm-reporting-lib.ts";
import type { DemandReturn, ManagedSample } from "../types/arm-telemetry.ts";
import type {
  EngineSample, SavedVllmSummary, VllmArmResult, VllmPolicy, VllmSeedEvidence, VllmSeedRow, VllmWorkload,
} from "../types/vllm.ts";

/*
 * The files as this script reads them. A field it reads unguarded is required
 * here: a file without one has always stopped the script at that read.
 */

/** One scrape of the engine, as the telemetry summary takes it. */
type EngineScrape = NonNullable<Parameters<typeof summarizeVllmTelemetry>[0]>["start"];

/** `<arm>-seed-<n>.json`: one arm's load summary. */
type LoadgenFile = BorrowAccountingSource & { trace?: { hash?: unknown } | null };

/** `<arm>-telemetry-seed-<n>.json`: one arm's raw samples. */
interface TelemetryFile {
  arm: unknown;
  seed: unknown;
  vllm: { vllmSamples: EngineSample[]; start: EngineScrape; end: EngineScrape; vllmErrors: unknown[] };
  managed?: { samples?: ManagedSample[] } | null;
}

/** One arm of a saved seed. */
type SavedArm = VllmArmResult & {
  managed?: unknown;
  classes: { batch: { windows: { borrow: { goodputRps?: number | null } } } };
};

/** A seed's evidence about one managed arm, and the correlation this script adds to it. */
interface ArmEvidence {
  demandReturn?: DemandReturn;
  engineCorrelation?: ReturnType<typeof correlateReturnEvidence>;
}

/** One seed of the summary. */
type SavedRow = Omit<VllmSeedRow, "arms" | "evidence"> & {
  arms: Record<string, SavedArm>;
  evidence: VllmSeedEvidence & Record<string, ArmEvidence>;
};

/** The summary being rewritten, with what the rewrite adds to it. */
type Summary = Omit<SavedVllmSummary, "backend" | "experiment" | "results" | "proof"> & {
  backend?: string;
  experiment: {
    workload: VllmWorkload;
    policy: VllmPolicy;
    engine: { gpuMemoryUtilization?: number | null };
    armOrder?: { order: string[] }[];
  };
  results: SavedRow[];
  proof?: ReturnType<typeof vllmSweepProof>;
  passed?: boolean;
  reportingVersion?: number;
  question?: string;
  reanalysis?: { generatedAt: string; sourceSummary: string; sourceSha256: Record<string, string>; note: string };
};

const [input, output] = process.argv.slice(2);
if (!input || !output || process.argv.length !== 4) throw new Error("Usage: node demo/reanalyze-vllm-reporting.ts INPUT_SUMMARY NEW_OUTPUT_SUMMARY");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = realpathSync(input);
const target = path.join(realpathSync(path.dirname(path.resolve(output))), path.basename(output));
assertSafeOutputFile(target, root);
const hashes: Record<string, string> = {};
const read = <Shape>(file: string): Shape => {
  const bytes = readFileSync(file);
  hashes[path.basename(file)] = createHash("sha256").update(bytes).digest("hex");
  return JSON.parse(String(bytes));
};
const summary = read<Summary>(source);
const workload = summary.experiment.workload;
for (const row of summary.results) {
  for (const [id, arm] of Object.entries(row.arms)) {
    if (!/^[a-z-]+$/.test(id) || !Number.isSafeInteger(row.seed)) throw new Error("Invalid arm or seed");
    const loadgen = read<LoadgenFile>(path.join(path.dirname(source), `${id}-seed-${row.seed}.json`));
    const telemetry = read<TelemetryFile>(path.join(path.dirname(source), `${id}-telemetry-seed-${row.seed}.json`));
    if (loadgen.trace?.hash !== arm.trace?.hash || telemetry.arm !== id || telemetry.seed !== row.seed) {
      throw new Error("Raw evidence identity does not match summary");
    }
    // The old phase boundary already includes the measured load-generator skew.
    const phaseStart = arm.vllm?.phases?.contention?.fromMs;
    if (!isFiniteNumber(phaseStart)) throw new Error("Missing sampler-aligned phase boundary");
    arm.vllm = summarizeVllmTelemetry({ samples: telemetry.vllm.vllmSamples,
      start: telemetry.vllm.start, end: telemetry.vllm.end, errors: telemetry.vllm.vllmErrors,
      workload, workloadSkewMs: phaseStart - workload.interactiveResumeStartMs });
    const accounting = summarizeBorrowAccounting(loadgen, workload);
    arm.batchBorrowAccounting = accounting;
    if (accounting.arrivalCohort.goodputRps !== arm.classes.batch.windows.borrow.goodputRps) {
      throw new Error("Recomputed arrival cohort disagrees with the saved summary");
    }
    if (arm.managed) {
      row.evidence[id].engineCorrelation = correlateReturnEvidence(telemetry.vllm.vllmSamples,
        telemetry.managed?.samples, row.evidence[id].demandReturn);
    }
  }
  row.comparison = compareVllmArms(row.arms);
  row.proof = vllmSeedProof({arms:row.arms,evidence:row.evidence,backend:summary.backend,
    workload,policy:summary.experiment.policy,gpuMemoryUtilization:summary.experiment.engine.gpuMemoryUtilization});
}
summary.proof = vllmSweepProof({rows:summary.results,armOrder:summary.experiment.armOrder});
summary.passed = summary.proof.passed;
summary.reportingVersion = 2;
if (workload.engine) summary.question = "On one Apple-Silicon vLLM Metal server whose KV pool three long batch requests nearly fill, how do FCFS, native priority, a static protected partition, and MoFlux lending compare on SLO goodput, batch completion yield, and sampled admission and engine states?";
summary.reanalysis = {generatedAt:new Date().toISOString(),sourceSummary:source,sourceSha256:hashes,
  note:"Reporting-only reanalysis; original runtime and generatedAt retained. No new inference or changed hypothesis thresholds."};
writeFileSync(target, `${JSON.stringify(summary,null,2)}\n`, {flag:"wx"});
console.log(`Wrote ${target}; proof=${summary.proof.status}`);
