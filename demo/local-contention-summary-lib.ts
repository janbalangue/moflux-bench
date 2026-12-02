/**
 * local-contention-summary-lib.ts — the summary the local contention runner
 * writes for a sweep: its proof over the seeds that ran, each arm's aggregate,
 * what lending and restoration came to, and the table printed at the end.
 */
import {
  ASYNC_BULKHEAD_LLM_VERSION,
  ASYNC_BULKHEAD_TS_VERSION,
  LATCHFLO_VERSION,
  OLLAMA_VERSION,
  TYR_VERSION,
} from "./env-lib.ts";
import type { CredentialState, IdentityFixture } from "./identity-fixture-lib.ts";
import {
  CONTENTION_ENDPOINT,
  CONTENTION_POLICY,
  CONTENTION_PROFILE,
  EVIDENCE_LIMITS,
  LOCAL_CONTENTION_SWEEP_NAME,
  PUBLICATION_SEED_COUNT,
  armOrderIsCounterbalanced,
  contentionArm,
  scenarioId,
} from "./local-contention-lib.ts";
import type { ContentionWorkload, armOrderPlan } from "./local-contention-lib.ts";
import { median } from "./local-contention-metrics-lib.ts";
import { contentionRestorationClaim, nominalClassGrant } from "./local-contention-policy-lib.ts";
import type { localContentionSeedProof } from "./local-contention-proof-lib.ts";
import type { armResult, managedArmEvidence } from "./local-contention-run-lib.ts";
import { aggregateArmClass, localContentionProof } from "./local-contention-sweep-proof-lib.ts";
import type { compareLocalContention } from "./local-contention-sweep-proof-lib.ts";
import type { WarmupDiagnostic } from "./local-contention-warmup-lib.ts";
import { ENFORCEABILITY_FRAMING } from "./restoration-evidence-lib.ts";

/** A value that is there: what `filter(Boolean)` keeps. */
const present = <Value>(value: Value | null | undefined | false | 0 | ""): value is Value => Boolean(value);

/** What a managed arm's samples and control plane said about its run. */
export type ArmEvidence = Awaited<ReturnType<typeof managedArmEvidence>>["armEvidence"];

/** One class's aggregate over the seeds that ran. */
type ClassAggregate = ReturnType<typeof aggregateArmClass>;

/**
 * One seed of a sweep: the order its arms ran in, each arm's result, the
 * managed arms' evidence, and whether the seed is evidence.
 */
export interface SeedRow {
  seed: number;
  order: readonly string[];
  comparison: ReturnType<typeof compareLocalContention>;
  /** Each arm that ran, by its id. */
  arms: Record<string, ReturnType<typeof armResult>>;
  /** Each managed arm's evidence, by its id. */
  evidence: Record<string, ArmEvidence>;
  proof: ReturnType<typeof localContentionSeedProof>;
}

/**
 * The summary of a sweep, finished or not, with the proof and the per-arm
 * aggregates it was built from. Its top-level `passed` is this benchmark's own
 * proof and nothing else.
 */
export function contentionSummary({
  rows, seeds, arms, model, warmupRequestsPerClass, workload, orderPlan, armUrls, generatedAt, mofluxBenchVersion,
  nodeVersion, warmupDiagnostics, identity, caughtError,
}: {
  /** The seeds that finished, in the order they ran. */
  rows: readonly SeedRow[];
  /** The seeds and arms the run was asked for. */
  seeds: readonly number[];
  arms: readonly string[];
  model: string;
  warmupRequestsPerClass: number;
  workload: ContentionWorkload;
  orderPlan: ReturnType<typeof armOrderPlan>;
  /** Each arm's endpoint, by arm id: what the locality guard checked. */
  armUrls: Readonly<Record<string, string>>;
  generatedAt: string;
  /** This repository's version, from its package.json. */
  mofluxBenchVersion: unknown;
  nodeVersion: string;
  /** Every warm-up attempt that did not succeed, across the sweep. */
  warmupDiagnostics: readonly WarmupDiagnostic[];
  /** The identity fixture, for the state of its credentials. Null when the run stopped before it started. */
  identity: Pick<IdentityFixture, "tokenTtlSeconds" | "refreshSkewSeconds" | "credentialState"> | null;
  /** What stopped the run, when something did. */
  caughtError: Error | undefined;
}) {
  const proof = localContentionProof({
    seeds: rows.map((row) => row.seed),
    seedProofs: rows.map((row) => row.proof),
    comparisons: rows.map((row) => row.comparison),
    requiredSeeds: Math.min(seeds.length, PUBLICATION_SEED_COUNT),
  });

  const armAggregate = Object.fromEntries(
    arms.map((armId): [string, Record<string, ClassAggregate>] => [
      armId,
      Object.fromEntries(
        (["interactive", "batch"] as const).map((workload): [string, ClassAggregate] => [
          workload,
          aggregateArmClass(
            rows.map((row) => row.arms[armId]?.classes?.[workload]).filter(present),
          ),
        ]),
      ),
    ]),
  );

  const lendingRows = rows.map((row) => row.evidence?.moflux?.lending).filter(present);
  const summary = {
    schemaVersion: 1,
    benchmark: LOCAL_CONTENTION_SWEEP_NAME,
    generatedAt,
    question:
      "When interactive and batch requests contend for one self-hosted inference server, does " +
      "MoFlux preserve interactive service while still letting batch use otherwise-idle capacity?",
    runtime: {
      mofluxBench: mofluxBenchVersion,
      tyr: TYR_VERSION,
      latchflo: LATCHFLO_VERSION,
      asyncBulkheadLlm: ASYNC_BULKHEAD_LLM_VERSION,
      asyncBulkheadTs: ASYNC_BULKHEAD_TS_VERSION,
      ollama: OLLAMA_VERSION,
      model: model,
      node: nodeVersion,
      openaiApi: "chat-completions",
      endpoint: CONTENTION_ENDPOINT,
    },
    locality: {
      guard: "non-overridable",
      checkedEndpoints: Object.values(armUrls).map((url) => new URL(url).host),
      meteredProviderReachable: false,
      providerCredentialSent: false,
      note:
        "This benchmark has no spend guard because no upstream it is permitted to reach can bill. " +
        "Every arm endpoint, the Ollama upstream, and the control plane are checked against the " +
        "locality rule before the first request, and no flag disables the check.",
    },
    experiment: {
      profile: {
        ...CONTENTION_PROFILE,
        note:
          CONTENTION_PROFILE.interactiveUnlentConcurrent > 0
            ? "One interactive protected concurrency slot is allocation-enforced as unlent by Latchflo through globalUnlentProtectedConcurrent; both classes retain the baseline maxConcurrent=4 ceiling."
            : "Baseline profile: all three interactive protected concurrency slots may be lent while interactive is idle.",
      },
      arms: arms,
      armDescriptions: Object.fromEntries(
        arms.map((id): [string, string] => [id, contentionArm(id).summary]),
      ),
      seeds: seeds,
      armOrder: orderPlan,
      counterbalanced: armOrderIsCounterbalanced(orderPlan, arms),
      publicationSeedCount: seeds.length >= PUBLICATION_SEED_COUNT,
      workload: workload,
      drainPolicy: {
        direct: { hardTimeout: "censor", idleStall: "fail", resetOllamaAfterCensor: true },
        managed: { hardTimeout: "fail", idleStall: "fail" },
        note:
          "A direct request still incomplete at the 300s hard drain ceiling is a censored SLO failure, not a synthetic completion. Its client stream is aborted and Ollama is recreated before another arm runs. Managed-arm drain exhaustion still invalidates the run.",
      },
      phases: [
        { name: "warm-up", measured: false, note: `${warmupRequestsPerClass} requests per class per arm, excluded from every distribution` },
        { name: "interactive-with-spare-capacity", fromMs: 0, toMs: workload.batchStartMs },
        { name: "batch-uses-idle-capacity", fromMs: workload.batchStartMs, toMs: workload.interactiveResumeStartMs },
        { name: "interactive-contention", fromMs: workload.interactiveResumeStartMs, toMs: workload.batchStartMs + workload.batchDurationMs },
        { name: "recovery-drain", fromMs: workload.batchStartMs + workload.batchDurationMs, toMs: workload.durationMs },
      ],
      policy: CONTENTION_POLICY,
      nominalClassGrant: nominalClassGrant(),
      warmupRequestsPerClassPerArm: warmupRequestsPerClass,
      traceHashes: rows.map((row) => ({ seed: row.seed, hash: row.comparison.traceHash })),
    },
    arms: armAggregate,
    lending: {
      framing: ENFORCEABILITY_FRAMING,
      restorationClaim: contentionRestorationClaim("moflux"),
      /**
       * The measured behaviour of the two directions, restated with the numbers
       * so the asymmetry is not something a reader has to take on trust.
       *
       * Lending waits for a grant issuance and therefore for the lease;
       * restoration takes the acknowledged-handoff path and does not. The short
       * lease this benchmark runs is what makes a lend observable inside a
       * hundred-second run, and `leaseGap` is what that costs.
       */
      grantTtlMs: CONTENTION_POLICY.lending.grantTtlMs,
      mechanism: {
        lend: "deferred to the next grant issuance, which happens only after the current lease expires",
        restore: "accelerated acknowledged handoff; commits without waiting for the lease",
        upstreamReclamation: "not-claimed",
      },
      leaseGap: {
        note:
          "Latchflo issues a replacement grant only after the previous lease has expired, so the " +
          "pool briefly holds no grant and Tyr admits nothing. Both managed arms carry the same " +
          "lease, so this is never a variable between them.",
        sampleShareMedian: median(
          rows
            .map((row) => row.evidence?.moflux?.invariants?.leaseGapShare)
            .filter(Number.isFinite),
        ),
        maxShareAccepted: CONTENTION_POLICY.lending.maxLeaseGapShare,
      },
      handoff: {
        abortedTotal: rows.reduce(
          (sum, row) => sum + (row.evidence?.moflux?.handoff?.aborted ?? 0),
          0,
        ),
        committedTotal: rows.reduce(
          (sum, row) => sum + (row.evidence?.moflux?.handoff?.committed ?? 0),
          0,
        ),
        unsafeTotal: rows.reduce(
          (sum, row) => sum + (row.evidence?.moflux?.handoff?.unsafeHandoffs ?? 0),
          0,
        ),
        indeterminateTotal: rows.reduce(
          (sum, row) => sum + (row.evidence?.moflux?.handoff?.indeterminateHandoffs ?? 0),
          0,
        ),
        proofCompleteSeeds: rows.filter(
          (row) => row.evidence?.moflux?.handoff?.proofComplete === true,
        ).length,
        note:
          "Each handoff is correlated by handoffId. Every drain grant named by prepare must have " +
          "a first applied ACK ordered before commit. A bounded event window that cannot prove " +
          "its predecessor events is indeterminate and fails closed without being called unsafe.",
      },
      seedsWithLending: lendingRows.filter((row) => row.lendingEpisodes > 0).length,
      seedsWithRestoration: lendingRows.filter((row) => row.restorationEpisodes > 0).length,
      lendingEpisodesTotal: lendingRows.reduce((sum, row) => sum + row.lendingEpisodes, 0),
      /**
       * The four categories a lending episode can end in, kept apart.
       *
       * 0.33.2 reported eight lending episodes, zero restoration-required
       * episodes and a null restoration latency, which read as "lending never
       * needed restoring" and was an artifact of detecting demand return
       * through admissions the returning class was never granted. These four
       * counts must always sum to `lendingEpisodesTotal`.
       */
      restorationRequiredEpisodesTotal: lendingRows.reduce(
        (sum, row) => sum + row.restorationRequiredEpisodes,
        0,
      ),
      restorationEpisodesTotal: lendingRows.reduce((sum, row) => sum + row.restorationEpisodes, 0),
      unrestoredEpisodesTotal: lendingRows.reduce((sum, row) => sum + row.unrestoredEpisodes, 0),
      /** A floor that came back with nobody asking for it. Not a restoration. */
      passiveReturnEpisodesTotal: lendingRows.reduce(
        (sum, row) => sum + row.passiveReturnEpisodes,
        0,
      ),
      openAtEndOfRunEpisodesTotal: lendingRows.reduce(
        (sum, row) => sum + row.openAtEndOfRunEpisodes,
        0,
      ),
      restorationSloMs: CONTENTION_POLICY.lending.restorationSloMs,
      /** How long the controller took to reissue the grant. */
      restorationLatencyMsMedian: median(
        lendingRows.map((row) => row.restorationLatencyMsMedian).filter(Number.isFinite),
      ),
      restorationSloBreachesTotal: lendingRows.reduce(
        (sum, row) => sum + row.restorationSloBreaches,
        0,
      ),
      /**
       * How long the protected class waited before it could actually use the
       * restored floor. On a non-preemptive policy this is bounded by the
       * borrowers' remaining decode, not by the controller, and quoting only
       * the grant-side number above would price restoration at nothing.
       */
      occupancyRestorationLatencyMsMedian: median(
        lendingRows
          .map((row) => row.occupancyRestorationLatencyMsMedian)
          .filter(Number.isFinite),
      ),
      occupancyRestorationSloBreachesTotal: lendingRows.reduce(
        (sum, row) => sum + row.occupancyRestorationSloBreaches,
        0,
      ),
      restorationLatencyNote:
        "restorationLatencyMsMedian is the grant coming back. " +
        "occupancyRestorationLatencyMsMedian is the protected class being able to use it. " +
        "The two differ by however long the borrowers already in flight take to finish, " +
        "because no arm here preempts an admitted upstream request.",
      /** The cross-source 60 s timeline, per seed, in the sampler's timebase. */
      demandReturn: rows.map((row) => ({
        seed: row.seed,
        ...(row.evidence?.moflux?.demandReturn ?? {}),
      })),
      peakLentConcurrent: lendingRows.reduce(
        (peak, row) => Math.max(peak, row.peakLentConcurrent ?? 0),
        0,
      ),
      peakBorrowedConcurrent: lendingRows.reduce(
        (peak, row) => Math.max(peak, row.peakBorrowedConcurrent ?? 0),
        0,
      ),
      unlentConcurrentObserved: median(
        rows
          .map((row) => row.evidence?.moflux?.unlentGauges?.totalUnlentConcurrent)
          .filter(Number.isFinite),
      ),
      unlentTokensObserved: median(
        rows
          .map((row) => row.evidence?.moflux?.unlentGauges?.totalUnlentTokens)
          .filter(Number.isFinite),
      ),
    },
    comparisons: {
      interactiveTtftP95RatioVsDirectMedian: median(
        rows.map((row) => row.comparison.interactiveTtftP95RatioVsDirect).filter(Number.isFinite),
      ),
      interactiveGoodputRatioVsDirectMedian: median(
        rows.map((row) => row.comparison.interactiveGoodputRatioVsDirect).filter(Number.isFinite),
      ),
      batchBorrowWindowRatioVsStaticMedian: median(
        rows.map((row) => row.comparison.batchBorrowWindowRatioVsStatic).filter(Number.isFinite),
      ),
      perSeed: rows.map((row) => ({ seed: row.seed, ...row.comparison, interactive: undefined, batch: undefined })),
    },
    /**
     * Managed-arm warm-up failures, whether or not the run recovered.
     *
     * Empty is the expected value and is itself evidence. A non-empty list with
     * `credentialRefreshedForThisAttempt` set on the succeeding attempt says
     * the sweep hit a credential problem and recovered from it, which is a
     * different run from one that never hit it, and the summary has to be able
     * to tell them apart.
     */
    diagnostics: {
      managedArmWarmupFailures: warmupDiagnostics,
      warmupFailureCount: warmupDiagnostics.length,
      identityCredentialTtlSeconds: identity?.tokenTtlSeconds ?? null,
      identityCredentialRefreshSkewSeconds: identity?.refreshSkewSeconds ?? null,
      identityCredentials: identity
        ? Object.fromEntries(
            ["premium", "noisy", "operator"].map((name): [string, CredentialState] => [
              name,
              identity.credentialState(name),
            ]),
          )
        : null,
      note:
        "Credentials are minted by demo/identity-fixture-lib.ts and re-minted on access as " +
        "they approach expiry. Fingerprints and expiries are recorded; bearer tokens never are.",
    },
    localContentionProof: proof,
    // Mirrors this benchmark's own proof and nothing else. A shared `passed`
    // across unrelated benchmarks is how a regression in one becomes a silent
    // pass in another; that has happened in this repository before.
    passed: proof.passed,
    evidenceLimits: EVIDENCE_LIMITS,
    results: rows.map((row) => ({
      seed: row.seed,
      order: row.order,
      proof: row.proof,
      arms: row.arms,
      evidence: row.evidence,
    })),
    ...(caughtError ? { error: caughtError.message } : {}),
  };
  return {
    proof,
    armAggregate,
    summary: { ...summary, scenarioId: scenarioId({ workload, policy: CONTENTION_POLICY, seeds, arms, model }) },
  };
}

/** Each arm's aggregate over the seeds that ran, by arm id and workload class. */
export type ArmAggregate = ReturnType<typeof contentionSummary>["armAggregate"];

/** The rows of the table printed under the summary's path: one per arm. */
export function summaryTable(arms: readonly string[], armAggregate: ArmAggregate) {
  return arms.map((armId) => ({
    arm: armId,
    interactiveSuccess: `${armAggregate[armId].interactive.successTotal}/${armAggregate[armId].interactive.logicalTotal}`,
    interactiveTtftP95Ms: armAggregate[armId].interactive.contentionWindowTtftP95Ms.median,
    interactiveGoodputRps: armAggregate[armId].interactive.contentionWindowGoodputRps.median,
    batchSuccess: `${armAggregate[armId].batch.successTotal}/${armAggregate[armId].batch.logicalTotal}`,
    batchBorrowCompleted: armAggregate[armId].batch.borrowWindowCompleted.median,
    rejections:
      armAggregate[armId].interactive.rejectedAdmissionsTotal +
      armAggregate[armId].batch.rejectedAdmissionsTotal,
  }));
}
