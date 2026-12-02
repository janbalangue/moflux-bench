/**
 * coordinator-ladder-lib.ts — how the coordinator ladder reads each seed's
 * arms at a rung, and what it makes of the rungs it has read: one series per
 * seed, the report it writes after every rung, and what it prints about the
 * finished report.
 */
import {
  admissionDecisionLabel,
  admissionDecisionStatus,
  ADMISSION_DECISION_STATES,
  armSensitivity,
  crossover,
  isCoordinatorIndependent,
  orderConfounding,
} from "./coordination-lib.ts";
import type { AdmissionDecisionStatus, ArmSensitivity } from "./coordination-lib.ts";
import {
  pairedCrossover,
  pairedSensitivity,
} from "./coordination-paired-lib.ts";
import type { PairedSensitivity } from "./coordination-paired-lib.ts";
import type { SavedAdmissionDecision, SweepRuntime } from "../types/sweep.ts";

const BOLD = "\u001b[1m";
const OFF = "\u001b[0m";

/** What the ladder reads of an arm at one rung. A metric the evidence does not carry is null. */
type RungMetrics = {
  coordinatorLatencyMs: number;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  successRate: number | null;
  admissionDecisionAdmittedMs: number | null;
  admissionDecisionRejectedMs: number | null;
  admissionDecisionAdmittedSamples: number | null;
  admissionDecisionRejectedSamples: number | null;
  admissionDecisionSamples: number | null;
};

/** One seed's reading of an arm at one rung. */
export type RungSeedPoint = RungMetrics & { seed: number };

/** One arm at one rung: its medians across the rung's seeds, and the per-seed values behind them. */
export type RungArm = RungMetrics & {
  /** One for an arm that consults the coordinator on every admission, which is redis alone, and zero for the others. */
  coordinatorOnAdmissionPath: number | null;
  perSeed?: RungSeedPoint[];
};

/** The adaptive proof a rung's sweep recorded, as far as the report repeats it. */
export interface RungAdaptiveProof {
  passed?: boolean | null;
  policyMatches?: boolean | null;
  passedSeeds?: number | null;
  seeds?: number | null;
  failures?: string[] | null;
}

/** One arm's part of the report: the fit through its medians, and the paired analysis the report stands behind. */
type ArmReport = ArmSensitivity & {
  paired: PairedSensitivity | null;
  unpairedCoordinatorIndependent: boolean | null;
  admissionDecision: {
    status: AdmissionDecisionStatus;
    framing: string;
    samplesPerRung: { coordinatorLatencyMs: number; admitted: number | null; rejected: number | null }[];
  };
  rungDetail: Omit<RungArm, "perSeed">[];
  perSeed: ReturnType<typeof seriesBySeed>;
};

/** A file a seed's run lists for an arm, as far as the ladder reads it. */
export interface RungArmFile {
  arm?: string | null;
  percentileScope?: string | null;
  coordinatorLadderRungMs?: number | null;
  classes?: {
    interactive?: { ttftMs?: { p50?: number | null; p95?: number | null } | null; successRate?: number | null } | null;
  } | null;
  admissionDecision?: SavedAdmissionDecision | null;
  runtime?: SweepRuntime | null;
}

/**
 * The per-seed values behind a rung's medians, read from the file each seed's
 * run wrote for each arm.
 *
 * A run lists its trace and its comparisons beside its arms. Only the files of
 * the arms the sweep aggregated are read. The others are not arm summaries:
 * read as one, they say nothing about the rung they ran at or about what their
 * percentiles cover. Through 0.54.0 every listed file was read, and once load
 * summaries declared whole-run percentiles in 0.42.0, the files that declare
 * nothing stopped the ladder on every sweep.
 *
 * With the points come the MoFlux arm's files, for the check that every rung
 * ran on one runtime, and every arm's files, for the check that every rung's
 * percentiles cover the same thing.
 */
export function readSeedArms({ latencyMs, runs, arms, read }: {
  latencyMs: number;
  /** Each seed's run, and the files it lists by name. */
  runs: readonly { seed: number; arms?: Record<string, string> | null }[];
  /** The arms the rung's summary aggregated, by name. */
  arms: Readonly<Record<string, unknown>>;
  /** Reads the file at a path the summary recorded. Null when the file is missing. */
  read: (relative: string) => RungArmFile | null;
}) {
  const perSeed: Record<string, RungSeedPoint[]> = {};
  const mofluxRecords: { seed: number; moflux: RungArmFile }[] = [];
  const armRecords: { seed: number; controlArms: Record<string, RungArmFile> }[] = [];
  for (const run of runs) {
    for (const [name, relative] of Object.entries(run.arms ?? {})) {
      if (!Object.hasOwn(arms, name)) continue;
      const arm = read(relative);
      if (arm === null) {
        throw new Error(
          `sweep at ${latencyMs}ms names ${relative} for arm ${name} seed ${run.seed}, but it is missing`,
        );
      }
      // Same guard as the aggregate's, applied one level down: a per-seed
      // file that ran at another rung would silently flatten the fitted slope.
      const recorded = arm.coordinatorLadderRungMs ?? null;
      if (recorded !== null && recorded !== latencyMs) {
        throw new Error(
          `${relative} records rung ${recorded}ms, not ${latencyMs}ms`,
        );
      }
      if (name === "moflux") mofluxRecords.push({ seed: run.seed, moflux: arm });
      armRecords.push({ seed: run.seed, controlArms: { [name]: arm } });
      const interactive = arm.classes?.interactive ?? {};
      (perSeed[name] ??= []).push({
        seed: run.seed,
        coordinatorLatencyMs: latencyMs,
        ttftP50Ms: interactive.ttftMs?.p50 ?? null,
        ttftP95Ms: interactive.ttftMs?.p95 ?? null,
        successRate: interactive.successRate ?? null,
        admissionDecisionAdmittedMs: arm.admissionDecision?.outcomes?.admitted?.decisionMsAvg ?? null,
        admissionDecisionRejectedMs: arm.admissionDecision?.outcomes?.rejected?.decisionMsAvg ?? null,
        admissionDecisionAdmittedSamples: arm.admissionDecision?.outcomes?.admitted?.decisions ?? null,
        admissionDecisionRejectedSamples: arm.admissionDecision?.outcomes?.rejected?.decisions ?? null,
        admissionDecisionSamples: arm.admissionDecision?.totalDecisions ?? arm.admissionDecision?.decisions ?? null,
      });
    }
  }
  return { perSeed, mofluxRecords, armRecords };
}

/**
 * Regroup a ladder's rungs into one series per seed.
 *
 * The measurement is paired — every seed replays a byte-identical trace at
 * every rung — so the analysis has to be paired too. Rungs-of-medians is the
 * shape the report used through 0.19.0 and it discards exactly the structure
 * the pairing exists to provide.
 */
export function seriesBySeed(rungs: readonly RungArm[]) {
  const bySeed = new Map<number, { seed: number; rungs: RungSeedPoint[] }>();
  for (const rung of rungs) {
    for (const point of rung.perSeed ?? []) {
      const series = bySeed.get(point.seed) ?? { seed: point.seed, rungs: [] };
      if (!bySeed.has(point.seed)) bySeed.set(point.seed, series);
      series.rungs.push(point);
    }
  }
  return [...bySeed.values()]
    .sort((a, b) => a.seed - b.seed)
    .map((entry) => ({
      ...entry,
      rungs: entry.rungs.sort((a, b) => a.coordinatorLatencyMs - b.coordinatorLatencyMs),
    }));
}

/**
 * The ladder's report on the rungs read so far. It is written after every
 * rung, so an interrupted ladder still leaves usable evidence.
 */
export function buildLadderReport({
  ladder, rungDiagnostics, generatedAt, ladderId, reanalyzed, resumed, capacityProfile, requireAdaptiveProof, runtime, percentileScope,
  rungsMs, rungOrder, rungsExecuted, seeds,
}: {
  /** Every arm's rungs, in the order they were read. */
  ladder: ReadonlyMap<string, RungArm[]>;
  /** The adaptive proof each rung's sweep recorded, by the rung's latency. */
  rungDiagnostics: ReadonlyMap<number, { adaptiveProof: RungAdaptiveProof | null }>;
  generatedAt: string;
  ladderId: string;
  /** Whether the rungs were re-read from a finished ladder, and whether an interrupted ladder was resumed. */
  reanalyzed: boolean;
  resumed: boolean;
  /** As given to the ladder: empty for its own default, the historical 31/1 profile. */
  capacityProfile: string;
  requireAdaptiveProof: boolean;
  /** The runtime every rung's MoFlux arm ran on, and what every rung's percentiles cover. Null before a rung says. */
  runtime: SweepRuntime | null;
  percentileScope: string | null;
  /** Every rung asked for, ascending. */
  rungsMs: readonly number[];
  rungOrder: string;
  /** The rungs read so far, in the order they were measured. */
  rungsExecuted: readonly number[];
  /** The seeds every rung ran, as given. */
  seeds: string;
}) {
  const sensitivity: Record<string, ArmReport> = {};
  const series = new Map<string, ReturnType<typeof seriesBySeed>>();
  for (const [arm, rungs] of ladder) {
    const armSeries = seriesBySeed(rungs);
    series.set(arm, armSeries);
    const unpaired = armSensitivity(rungs);
    sensitivity[arm] = {
      ...unpaired,
      /**
       * The paired analysis, and the verdict the report stands behind.
       *
       * It distinguishes "measured as flat" from "could not tell", which the
       * unpaired verdict below could not: that one returned true whenever the
       * fit was poor, so noise confirmed flatness for an arm predicted to be
       * flat and refuted degradation for an arm predicted to degrade. On the
       * 20260813T054929Z ladder that reported every arm — Redis included — as
       * coordinator-independent, from data in which Redis degraded on 5/5
       * seeds.
       */
      paired: armSeries.length > 0 ? pairedSensitivity(armSeries) : null,
      /**
       * Retained for continuity with ladders reported before the paired
       * analysis existed, and
       * because a reader comparing the two learns what the pairing is worth.
       * It is not the verdict.
       */
      unpairedCoordinatorIndependent: isCoordinatorIndependent(unpaired),
      /**
       * Whether this arm's admission decision was timed at all, kept separate
       * from what the timing said. `not-instrumented` is not a measurement of
       * zero. Historical evidence can predate direct Tyr timing; Tyr >= 0.27.0
       * missing/zero metrics are rejected during presentation.
       */
      admissionDecision: {
        status: admissionDecisionStatus(rungs[0]?.admissionDecisionSamples),
        framing: "Redis atomic reserve total decision cost vs MoFlux synchronous decisionDuration excluding queue wait; admitted and rejected are reported separately.",
        samplesPerRung: rungs.map((r) => ({
          coordinatorLatencyMs: r.coordinatorLatencyMs,
          admitted: r.admissionDecisionAdmittedSamples ?? null,
          rejected: r.admissionDecisionRejectedSamples ?? null,
        })),
      },
      rungDetail: rungs.map(({ perSeed, ...rest }) => rest),
      perSeed: armSeries,
    };
  }
  const redis = ladder.get("redis");
  const moflux = ladder.get("moflux");
  return {
    schemaVersion: 8,
    generatedAt,
    ladderId,
    reanalyzed: reanalyzed ? true : undefined,
    resumed: resumed ? true : undefined,
    capacityProfile: capacityProfile || "historical-31-1",
    runtime,
    /** What every rung's TTFT percentiles were taken over. */
    percentileScope,
    adaptiveProof:
      capacityProfile === "adaptive-28-4"
        ? {
            required: requireAdaptiveProof,
            perRung: [...rungDiagnostics.entries()]
              .sort((a, b) => a[0] - b[0])
              .map(([coordinatorLatencyMs, diagnostics]) => ({
                coordinatorLatencyMs,
                passed: diagnostics.adaptiveProof?.passed ?? null,
                policyMatches: diagnostics.adaptiveProof?.policyMatches ?? null,
                passedSeeds: diagnostics.adaptiveProof?.passedSeeds ?? null,
                seeds: diagnostics.adaptiveProof?.seeds ?? null,
                failures: diagnostics.adaptiveProof?.failures ?? [],
              })),
          }
        : null,
    rungs: rungsMs,
    /**
     * The sequence the rungs were measured in. Recorded because with
     * "ascending" — the default — rung
     * magnitude and run position are the same variable, so any drift across
     * the ladder's runtime is inseparable from the effect.
     */
    rungOrder,
    rungExecutionOrder: [...rungsExecuted],
    /**
     * Spearman correlation between rung magnitude and run position: 1 means
     * drift across the run is fully confounded with the measured effect.
     */
    rungOrderConfounding: orderConfounding(rungsExecuted),
    rungsCompleted: [...new Set([...ladder.values()].flatMap((r) => r.map((x) => x.coordinatorLatencyMs)))].sort((a, b) => a - b),
    seeds,
    sensitivity,
    crossover:
      redis && moflux
        ? {
            ttftP50: crossover(redis, moflux, "ttftP50Ms"),
            ttftP95: crossover(redis, moflux, "ttftP95Ms"),
          }
        : null,
    /**
     * The same head-to-head computed within each seed. A rung whose two arm
     * medians come from different seeds compares different workloads, so the
     * unpaired crossover above can move on a single seed changing rank. Here a
     * crossing requires a majority of seeds to change hands.
     */
    pairedCrossover:
      series.get("redis")?.length && series.get("moflux")?.length
        ? {
            ttftP50: pairedCrossover(series.get("redis"), series.get("moflux"), "ttftP50Ms"),
            ttftP95: pairedCrossover(series.get("redis"), series.get("moflux"), "ttftP95Ms"),
          }
        : null,
  };
}

/** The ladder's report, as it is written to results/coordinator-ladder.json. */
export type LadderReport = ReturnType<typeof buildLadderReport>;

/** Prints what the finished report found: each arm's sensitivity and verdict, which arms were timed, and whether MoFlux overtakes Redis. */
export function printLadderFindings(report: LadderReport) {
  console.log(`\n${BOLD}   Sensitivity to coordinator distance${OFF}`);
  console.table(
    Object.entries(report.sensitivity).map(([arm, s]) => {
      const p = s.paired?.ttftP50;
      return {
        arm,
        "TTFT p50 slope (median of seeds)": p ? `${p.medianSlope} ms/ms` : "—",
        "95% CI": p?.ci95 ? `[${p.ci95[0]}, ${p.ci95[1]}]` : "—",
        "seeds degrading": p ? `${p.seedsDegrading}/${p.seeds}` : "—",
        "positive-slope p": p?.directionalP ?? "—",
        // Never a bare dash: "not measured" and "measured zero" are different
        // claims, and printing both as "—" next to MoFlux invites a reader to
        // treat an absent counter as evidence of no admission overhead.
        "admit decision slope": s.paired?.admissionDecisionAdmitted
          ? `${s.paired.admissionDecisionAdmitted.medianSlope} ms/ms`
          : admissionDecisionLabel(s.admissionDecision?.status),
        "reject decision slope": s.paired?.admissionDecisionRejected
          ? `${s.paired.admissionDecisionRejected.medianSlope} ms/ms`
          : admissionDecisionLabel(s.admissionDecision?.status),
        verdict: s.paired?.verdict ?? "—",
      };
    }),
  );

  for (const [arm, s] of Object.entries(report.sensitivity)) {
    if (!s.paired) continue;
    if (s.paired.verdict === "inconclusive") {
      console.log(
        `   ${arm}: inconclusive at ${s.paired.ttftP50?.seeds ?? 0} seeds — the interval spans ` +
          `±${s.paired.resolutionMsPerMs} ms/ms, so flatness was not shown, only not disproved.`,
      );
    } else {
      console.log(`   ${arm}: ${s.paired.verdict} — ${s.paired.verdictBasis}.`);
    }
  }

  // Say plainly which arms the direct admission measurement covers, so its
  // absence against an arm is never read as a zero for that arm.
  const notMeasured = Object.entries(report.sensitivity)
    .filter(([, s]) => s.admissionDecision?.status === ADMISSION_DECISION_STATES.notInstrumented)
    .map(([arm]) => arm);
  if (notMeasured.length > 0) {
    console.log(
      `   admission decision not timed for: ${notMeasured.join(", ")} — absence is not a measurement of zero overhead.`,
    );
  }
  console.log(
    "   admission-cost framing: Redis's atomic Lua reserve round trip is the complete Redis decision cost; " +
      "MoFlux decisionDuration is synchronous local Tyr/ABL work and excludes queue wait. Outcomes are never pooled.",
  );

  const cross = report.pairedCrossover?.ttftP50;
  if (cross) {
    const transient = cross.transientMajorityLeadRungsMs ?? [];
    console.log(
      cross.observedCrossing
        ? `   MoFlux establishes a persistent majority TTFT p50 lead from ${cross.crossesAtMs}ms of coordinator distance.`
        : transient.length > 0
          ? `   No stable crossing inside the tested range. MoFlux held a transient majority lead at ${transient.join(", ")}ms, ` +
            `but it was not confirmed at a subsequent larger rung. The narrowest median deficit was ` +
            `${cross.narrowestMedianDeficitMs}ms.`
          : `   No stable crossing inside the tested range; the narrowest median deficit was ` +
            `${cross.narrowestMedianDeficitMs}ms. No crossing beyond the range is claimed.`,
    );
  }
}
