/**
 * local-contention-run-lib.ts — what the local contention runner makes of one
 * arm's measured run: the load generator's arguments for it, the arm's entry
 * in a seed's row, the evidence a managed arm adds, and the lines printed
 * about an arm and about a seed. The seeds and arms of a run, as they are
 * given on the command line, are read here too.
 */
import { summarizeAdmissionProvenance } from "./admission-provenance-lib.ts";
import type { ProvenanceSample } from "./admission-provenance-lib.ts";
import type { IdentityFixture } from "./identity-fixture-lib.ts";
import type { ContentionControlPlane } from "./local-contention-control-lib.ts";
import { capacityInvariantViolations } from "./local-contention-invariants-lib.ts";
import { summarizeLendingEpisodes } from "./local-contention-lending-lib.ts";
import { contentionArm } from "./local-contention-lib.ts";
import type { ContentionArm, ContentionWorkload, ManagedContentionArm } from "./local-contention-lib.ts";
import { median, summarizeArmClasses } from "./local-contention-metrics-lib.ts";
import type { localContentionSeedProof } from "./local-contention-proof-lib.ts";
import type { compareLocalContention } from "./local-contention-sweep-proof-lib.ts";
import { criticalWindowDigest, summarizeDemandTransitions } from "./local-contention-timeline-lib.ts";
import type { WarmupResult } from "./local-contention-warmup-lib.ts";
import type { ManagedSample } from "../types/arm-telemetry.ts";
import type { ContentionLoadClass, ContentionLoadSummary } from "../types/local-contention.ts";
import type { BindingConstraint, DrainSummary } from "../types/summary.ts";
import type { RequestTrace } from "../types/trace.ts";

/** The seeds of a run: numbers and ranges, each seed once, in the order first given. */
export function parseSeeds(raw: string): number[] {
  const values: number[] = [];
  for (const part of String(raw).split(",").map((value) => value.trim()).filter(Boolean)) {
    const range = /^(\d+)-(\d+)$/.exec(part);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (end < start) throw new Error(`invalid seed range ${part}`);
      for (let seed = start; seed <= end; seed += 1) values.push(seed);
    } else {
      values.push(Number(part));
    }
  }
  const unique = [...new Set(values)];
  if (unique.length === 0 || unique.some((seed) => !Number.isSafeInteger(seed) || seed < 0)) {
    throw new Error("--seeds must contain non-negative integer seeds or ranges");
  }
  return unique;
}

/** The arms of a run, each once, in the order first given. A comparison needs two. */
export function parseArms(raw: string): string[] {
  const requested = String(raw).split(",").map((value) => value.trim()).filter(Boolean);
  for (const id of requested) contentionArm(id);
  const unique = [...new Set(requested)];
  if (unique.length < 2) throw new Error("--arms must name at least two arms to compare");
  return unique;
}

/**
 * The command line of the load generator for one arm's measured run. A managed
 * arm is sent each class's identity token, the direct arm none.
 */
export function loadgenArguments({ seed, arm, target, traceFile, outFile, model, workload, identity }: {
  seed: number;
  arm: Readonly<ContentionArm>;
  /** The origin of the arm's endpoint. */
  target: string;
  traceFile: string;
  outFile: string;
  model: string;
  workload: ContentionWorkload;
  identity: Pick<IdentityFixture, "tokens">;
}): string[] {
  return [
    `--targets=${target}`,
    `--interactive-targets=${target}`,
    `--batch-targets=${target}`,
    `--interactive-model=${model}`,
    `--batch-model=${model}`,
    // The direct arm has nothing to authenticate to, so it is sent no identity.
    // Ollama would ignore the header, but a benchmark that sends a credential
    // to a server with no notion of one is describing a topology it does not have.
    ...(arm.managed
      ? [
          `--interactive-identity-token=${identity.tokens.premium}`,
          `--batch-identity-token=${identity.tokens.noisy}`,
        ]
      : []),
    `--arm-label=local-contention-${arm.id}`,
    "--provider-api=openai",
    `--duration-ms=${workload.durationMs}`,
    `--seed=${seed}`,
    `--interactive-rps=${workload.interactiveRps}`,
    `--interactive-start-ms=${workload.interactiveStartMs}`,
    `--interactive-duration-ms=${workload.interactiveDurationMs}`,
    `--interactive-input-chars=${workload.interactiveInputChars}`,
    `--interactive-max-tokens=${workload.interactiveMaxTokens}`,
    `--interactive-resume-start-ms=${workload.interactiveResumeStartMs}`,
    `--interactive-resume-duration-ms=${workload.interactiveResumeDurationMs}`,
    `--interactive-resume-rps=${workload.interactiveResumeRps}`,
    `--batch-start-ms=${workload.batchStartMs}`,
    `--batch-duration-ms=${workload.batchDurationMs}`,
    `--batch-rps=${workload.batchRps}`,
    `--batch-input-chars=${workload.batchInputChars}`,
    `--batch-max-tokens=${workload.batchMaxTokens}`,
    `--max-attempts=${workload.maxAttempts}`,
    `--backoff-base-ms=${workload.backoffBaseMs}`,
    `--size-distribution=${workload.sizeDistribution}`,
    `--interactive-size-sigma=${workload.interactiveSizeSigma}`,
    `--batch-size-sigma=${workload.batchSizeSigma}`,
    `--in-flight-ceiling=${workload.inFlightCeiling}`,
    `--window-ms=${workload.windowMs}`,
    `--temperature=${workload.temperature}`,
    // Whole-run TTFT and latency distributions are computed from these; the
    // pre-cut phase windows alone cannot produce a per-class p95 over the run.
    "--emit-phase-samples=true",
    `--drain-idle-ms=${workload.drainIdleMs}`,
    `--drain-max-ms=${workload.drainMaxMs}`,
    // Only the unmanaged control may convert a progressing hard-drain tail to
    // censored failures. A managed-arm drain timeout still invalidates the run.
    `--drain-timeout-mode=${arm.managed ? "fail" : "censor"}`,
    `--trace-file=${traceFile}`,
    "--metrics-port=0",
    `--out=${outFile}`,
  ];
}

/**
 * An arm's load summary, as far as the runner reads it. The load generator
 * writes every part; a summary that lacks one reads as a run that had none of it.
 */
export interface ArmLoadSummary extends ContentionLoadSummary {
  trace?: { hash?: string } | null;
  drain?: DrainSummary | null;
  generatorSaturated?: number | null;
  classes?: Record<
    string,
    (ContentionLoadClass & { bindingConstraint?: BindingConstraint | null }) | null | undefined
  > | null;
}

/** What a measured run's sampler collected. An arm that is not managed has none of it. */
export interface SampledRun {
  samples: readonly ManagedSample[];
  provenanceSamples: ProvenanceSample[];
  errors: readonly string[];
}

/** One arm's entry in a seed's row: what it was offered, how its classes fared, and how the run around it went. */
export function armResult({
  arm, loadgenSummary, trace, startingGrant, warmup, warmupRequestsPerClass, runtimeResetAfterCensoredDrain, sampled,
}: {
  arm: Readonly<ContentionArm>;
  loadgenSummary: ArmLoadSummary;
  /** The trace the runner built for the seed, whose hash stands in when the load generator reported none. */
  trace: Pick<RequestTrace, "hash">;
  /** The sample the arm was measured from. Null for an arm that is not managed. */
  startingGrant: Pick<ManagedSample, "classes"> | null;
  warmup: readonly Pick<WarmupResult, "latencyMs">[];
  warmupRequestsPerClass: number;
  runtimeResetAfterCensoredDrain: boolean;
  sampled: Pick<SampledRun, "samples" | "errors">;
}) {
  return {
    arm: arm.id,
    managed: arm.managed,
    pool: arm.pool,
    trace: { hash: loadgenSummary?.trace?.hash ?? trace.hash },
    startingGrant: startingGrant?.classes ?? null,
    warmup: {
      requestsPerClass: warmupRequestsPerClass,
      requests: warmup.length,
      excludedFromMeasurement: true,
      latencyMsMedian: median(warmup.map((entry) => entry.latencyMs)),
    },
    classes: summarizeArmClasses(loadgenSummary),
    drain: loadgenSummary?.drain ?? null,
    runtimeResetAfterCensoredDrain,
    bindingConstraint: {
      interactive: loadgenSummary?.classes?.interactive?.bindingConstraint ?? null,
      batch: loadgenSummary?.classes?.batch?.bindingConstraint ?? null,
    },
    generatorSaturated: loadgenSummary?.generatorSaturated ?? 0,
    samples: sampled.samples.length,
    sampleErrors: sampled.errors.length,
  };
}

/**
 * The evidence a managed arm's samples and control plane give about its run,
 * and what the arm's capacity file keeps of them. The control plane is asked
 * after the samples have been read for lending and before the demand's return
 * is placed on their clock.
 */
export async function managedArmEvidence({
  arm, sampled, startedAt, trace, loadgenSummary, workload, collectControlPlaneEvidence,
}: {
  arm: ManagedContentionArm;
  sampled: Pick<SampledRun, "samples" | "provenanceSamples">;
  /** When the arm's measured run started, in milliseconds since 1970. */
  startedAt: number;
  /** The trace the arm replayed, whose arrivals say when the interactive class asked again. */
  trace: Pick<RequestTrace, "entries">;
  loadgenSummary: ContentionLoadSummary;
  workload: ContentionWorkload;
  collectControlPlaneEvidence: ContentionControlPlane["collectControlPlaneEvidence"];
}) {
  const admissionProvenance = summarizeAdmissionProvenance(
    sampled.provenanceSamples ?? [],
    { pool: arm.pool },
  );
  const invariants = capacityInvariantViolations(sampled.samples, {
    admissionProvenance,
    startedAtEpochMs: startedAt,
  });
  const lending = summarizeLendingEpisodes(sampled.samples);
  const controlPlane = await collectControlPlaneEvidence(arm, loadgenSummary, startedAt);
  // The cross-source timeline of the 60 s demand return, reconciled
  // onto the sampler's clock. This is what makes the run diagnosable
  // from the summary rather than from a 600 KB per-seed capacity file.
  const demandReturn = summarizeDemandTransitions({
    samples: sampled.samples,
    trace,
    loadgenSummary,
    workload,
    startedAtEpochMs: startedAt,
  });
  const criticalWindow = criticalWindowDigest(sampled.samples, {
    fromMs: workload.interactiveResumeStartMs - 10_000,
    toMs: workload.interactiveResumeStartMs + 10_000,
  });
  // `demandTransitions` is lifted out of `invariants` rather than
  // copied: it is evidence about demand rather than a violation list,
  // and carrying it twice would roughly double the summary for no
  // additional information.
  const { demandTransitions, ...invariantViolations } = invariants;
  const armEvidence = {
    invariants: invariantViolations,
    demandTransitions,
    admissionProvenance,
    lending,
    demandReturn,
    criticalWindow,
    ...controlPlane,
  };
  return {
    armEvidence,
    capacity: { samples: sampled.samples, invariants, lending, demandReturn, criticalWindow, controlPlane },
  };
}

/** The line printed when an arm's measured run is done. */
export function armLine(seed: number, armId: string, classes: ReturnType<typeof summarizeArmClasses>): string {
  return (
    `seed ${seed} arm ${armId}: interactive ${classes.interactive.success}/${classes.interactive.logical} ` +
      `(ttft p95 ${classes.interactive.ttftMs.p95 ?? "no samples"}${classes.interactive.ttftMs.p95 === null ? "" : "ms"}), ` +
      `batch ${classes.batch.success}/${classes.batch.logical}, ` +
      `rejections ${classes.interactive.rejectedAdmissions + classes.batch.rejectedAdmissions}`
  );
}

/**
 * The line printed when a seed is done: what the arms' comparison and the
 * MoFlux arm's lending came to, and whether the seed is evidence.
 */
export function seedLine({ seed, comparison, lending, proof }: {
  seed: number;
  comparison: Pick<
    ReturnType<typeof compareLocalContention>,
    "interactiveTtftP95RatioVsDirect" | "batchBorrowWindowRatioVsStatic"
  >;
  lending: Pick<
    ReturnType<typeof summarizeLendingEpisodes>,
    "lendingEpisodes" | "restorationRequiredEpisodes" | "restorationEpisodes" | "occupancyRestorationLatencyMsMedian"
  >;
  proof: Pick<ReturnType<typeof localContentionSeedProof>, "passed">;
}): string {
  return (
    `seed ${seed}: interactive contention ttft p95 ratio ${comparison.interactiveTtftP95RatioVsDirect} ` +
      `(moflux/direct), batch borrow ratio ${comparison.batchBorrowWindowRatioVsStatic} (moflux/static), ` +
      `lend=${lending.lendingEpisodes} needRestore=${lending.restorationRequiredEpisodes} ` +
      `restored=${lending.restorationEpisodes} ` +
      `occupancyRestoreMs=${lending.occupancyRestorationLatencyMsMedian}, ` +
      `seed proof=${proof.passed ? "pass" : "FAIL"}`
  );
}
