/**
 * The local-inference contention benchmark's fixed configuration: the profile a
 * run selects, its arms, the admission policy of the managed arms, the
 * workload, the order arms run in, the thresholds its hypotheses are judged
 * by, and what its evidence does not show.
 *
 * Nothing in this module or the ones beside it starts Docker or touches
 * evidence. `local-contention-policy-lib.ts` has the Latchflo pools the managed
 * arms run under, `local-contention-metrics-lib.ts` reads a load summary,
 * `local-contention-demand-lib.ts`, `local-contention-invariants-lib.ts`,
 * `local-contention-lending-lib.ts` and `local-contention-timeline-lib.ts` read
 * what a run sampled, and `local-contention-proof-lib.ts` and
 * `local-contention-sweep-proof-lib.ts` decide what a seed and a sweep prove.
 *
 * What this benchmark asks, and what it is not
 * -------------------------------------------
 * `demo/local-inference.ts` (0.32.0) is a **compatibility** benchmark: two
 * arms, one request at a time, against an unsaturated server. It establishes
 * that Tyr can sit in front of Ollama without breaking the protocol. It
 * establishes nothing about workload protection, and its latency deltas are not
 * quotable — `results/README.md` records exactly why.
 *
 * This benchmark asks a different question, and it deliberately does not reuse
 * that one's evidence:
 *
 *   When interactive and batch requests contend for the same self-hosted
 *   inference capacity, can MoFlux preserve interactive service while still
 *   letting batch traffic use otherwise-idle capacity?
 *
 * What makes the question answerable here is a measured property of the server,
 * not an assumption about it: on the reference host, `qwen3:0.6b` under
 * `ollama/ollama:0.12.3` decodes at a roughly constant aggregate rate
 * regardless of how many requests are in flight. Four concurrent requests each
 * take about four times as long as one. Concurrency is therefore a genuinely
 * scarce resource, and admitting a batch request really does cost an
 * interactive one — which is the precondition for any isolation result to mean
 * anything.
 *
 * What this benchmark may not claim
 * ---------------------------------
 * Nothing here observes a GPU, an Ollama scheduler slot, or a KV cache. The
 * measured layer is admission: which requests Tyr let through, when, and what
 * the caller experienced. A rejected batch request never reaches Ollama, so no
 * preemption or reclamation of any kind is required for the result to hold —
 * and equally, none is evidenced by it. `EVIDENCE_LIMITS` below is carried into
 * every summary this benchmark writes so the boundary travels with the numbers.
 */

import { createHash } from "node:crypto";

/** One experiment profile: the sweep it writes, and how much of the interactive floor is never lent. */
export interface ContentionProfile {
  id: string;
  sweepName: string;
  interactiveUnlentConcurrent: number;
  batchMaxConcurrent: number;
  implementation: string;
}

/** One arm of the benchmark. */
/** The control arm: requests go straight to Ollama, with no Tyr, no pool and nothing to lend. */
export interface DirectContentionArm {
  id: string;
  managed: false;
  pool: null;
  port: number;
  lending: false;
  summary: string;
}

/** An arm in which Tyr admits in front of Ollama. */
export interface ManagedContentionArm {
  id: string;
  managed: true;
  /** The arm's Latchflo pool. */
  pool: string;
  port: number;
  /** True when Latchflo may lend an idle protected floor. */
  lending: boolean;
  summary: string;
}

/** One arm of the experiment. `managed` tells the two kinds apart. */
export type ContentionArm = DirectContentionArm | ManagedContentionArm;

/** One admission class's fleet-wide limits. */
export interface ContentionClassLimits {
  globalProtectedConcurrent: number;
  globalMaxConcurrent: number;
  globalProtectedInFlightTokens: number;
  globalMaxInFlightTokens: number;
}

/** The capacity policy of both managed arms. */
export interface ContentionPolicy {
  physical: Readonly<{
    maxConcurrent: number;
    tokenBudget: number;
    minimumGrantMaxConcurrent: number;
    minimumGrantTokenBudget: number;
  }>;
  classes: Readonly<{
    interactive: Readonly<ContentionClassLimits>;
    batch: Readonly<ContentionClassLimits>;
  }>;
  unlentProtectedConcurrent: Readonly<{ interactive: number; batch: number }>;
  unlentProtectedTokens: Readonly<{ interactive: number; batch: number }>;
  lending: Readonly<{
    grantTtlMs: number;
    enrollmentTtlMs: number;
    reportStaleAfterMs: number;
    idleAfterMs: number;
    restorationSloMs: number;
    observeIntervalMs: number;
    postRunObserveMs: number;
    maxLeaseGapShare: number;
  }>;
}

/**
 * Experiment profile selected before this module is loaded.
 *
 * `baseline` is the published 0.34.0 experiment. `unlent-concurrency-1` is the
 * one-slot-reserve follow-up. In 0.36.0 it uses Latchflo 0.16.0's native
 * `globalUnlentProtectedConcurrent` policy: the protected floors remain 3/1,
 * both classes retain their original maxConcurrent=4 ceilings, and one of the
 * interactive floor's three slots is never released into shared capacity.
 */
export const LOCAL_CONTENTION_PROFILE =
  process.env.MOFLUX_LOCAL_CONTENTION_PROFILE ?? "baseline";

export const LOCAL_CONTENTION_PROFILES: Readonly<Record<string, Readonly<ContentionProfile>>> = Object.freeze({
  baseline: Object.freeze({
    id: "baseline",
    sweepName: "local-inference-contention",
    interactiveUnlentConcurrent: 0,
    batchMaxConcurrent: 4,
    implementation: "fully-lendable-protected-concurrency",
  }),
  "unlent-concurrency-1": Object.freeze({
    id: "unlent-concurrency-1",
    sweepName: "local-inference-contention-unlent-concurrency",
    interactiveUnlentConcurrent: 1,
    batchMaxConcurrent: 4,
    implementation: "latchflo-native-unlent-concurrency",
  }),
});

if (!Object.hasOwn(LOCAL_CONTENTION_PROFILES, LOCAL_CONTENTION_PROFILE)) {
  throw new Error(
    `unknown MOFLUX_LOCAL_CONTENTION_PROFILE ${JSON.stringify(LOCAL_CONTENTION_PROFILE)}`,
  );
}

export const CONTENTION_PROFILE = LOCAL_CONTENTION_PROFILES[LOCAL_CONTENTION_PROFILE];

/** Evidence sweep name; also the results/ subdirectory a run writes into. */
export const LOCAL_CONTENTION_SWEEP_NAME = CONTENTION_PROFILE.sweepName;

/**
 * Loopback ports published by demo/ollama/compose-contention.yaml.
 *
 * Ollama is on neither 11434 (very likely an operator's own server) nor 11435
 * (the compatibility stack in compose.yaml, which `--keep-stack` may have left
 * running). Measuring a different server than the summary names is the failure
 * these numbers exist to prevent.
 */
export const CONTENTION_OLLAMA_PORT = 11436;
export const CONTENTION_LATCHFLO_PORT = 18085;
export const CONTENTION_IDENTITY_PORT = 9011;

/** Ollama implements the OpenAI Chat Completions surface and no other. */
export const CONTENTION_ENDPOINT = "/v1/chat/completions";

/**
 * The arms, in their canonical declaration order.
 *
 * `direct` is the control: no admission control at all, so Ollama's own FIFO
 * queue is the only thing standing between offered load and the model.
 *
 * `static` and `moflux` are numerically identical partitions of the same
 * physical capacity. The single variable between them is whether Latchflo may
 * lend an idle protected floor and restore it on demand. That is deliberate:
 * any difference the run measures has exactly one candidate cause.
 */
export const CONTENTION_ARMS: readonly Readonly<ContentionArm>[] = Object.freeze([
  Object.freeze({
    id: "direct",
    managed: false,
    pool: null,
    port: CONTENTION_OLLAMA_PORT,
    lending: false,
    summary: "requests go straight to Ollama; no admission control",
  }),
  Object.freeze({
    id: "static",
    managed: true,
    pool: "local-static",
    port: 18115,
    lending: false,
    summary: "fixed per-class protected floors, never lent",
  }),
  Object.freeze({
    id: "moflux",
    managed: true,
    pool: "local-moflux",
    port: 18116,
    lending: true,
    summary: "same floors, lent while idle and restored on demand",
  }),
]);

export const CONTENTION_ARM_IDS = Object.freeze(CONTENTION_ARMS.map((arm) => arm.id));

/** Arm descriptor by id; throws rather than returning undefined. */
export function contentionArm(id: string): Readonly<ContentionArm> {
  const arm = CONTENTION_ARMS.find((candidate) => candidate.id === id);
  if (arm === undefined) throw new Error(`unknown local-contention arm ${JSON.stringify(id)}`);
  return arm;
}

/**
 * Capacity policy for both managed arms.
 *
 * `maxConcurrent: 4` is pinned to `OLLAMA_NUM_PARALLEL=4` in the compose file.
 * An admission bound above the server's real parallelism would shed against
 * capacity that does not exist; a bound below it would leave the server idle
 * and make the managed arms win by not using the machine.
 *
 * The 3/1 concurrency split is the experiment. Because the two floors sum to
 * the physical ceiling there is no unreserved shared capacity, so under the
 * static policy neither class can ever exceed its own floor — batch is pinned
 * at one slot even while three interactive slots sit empty. That wasted
 * capacity is precisely what the lending arm is asked to recover.
 *
 * Token floors are configured, honest, and **not the binding constraint**. A
 * measured interactive request reserves on the order of 130 tokens and a batch
 * request about 460, so four concurrent requests never approach a 4,000-token
 * budget. They are configured anyway because Latchflo's `unlent_floor`
 * mechanism is defined over token capacity and cannot be exercised at all on a
 * concurrency-only policy — and because a run must be able to report which
 * limit actually bound rather than implying it was the interesting one.
 */
export const CONTENTION_POLICY: Readonly<ContentionPolicy> = Object.freeze({
  physical: Object.freeze({
    maxConcurrent: 4,
    tokenBudget: 4_000,
    minimumGrantMaxConcurrent: 1,
    minimumGrantTokenBudget: 512,
  }),
  classes: Object.freeze({
    interactive: Object.freeze({
      globalProtectedConcurrent: 3,
      globalMaxConcurrent: 4,
      globalProtectedInFlightTokens: 2_400,
      globalMaxInFlightTokens: 4_000,
    }),
    batch: Object.freeze({
      globalProtectedConcurrent: 1,
      // Keep the baseline class ceiling. In the native unlent profile, the
      // one-slot reserve is enforced by Latchflo retaining part of interactive's
      // protected floor, not by narrowing the borrower's maximum.
      globalMaxConcurrent: CONTENTION_PROFILE.batchMaxConcurrent,
      globalProtectedInFlightTokens: 1_600,
      globalMaxInFlightTokens: 4_000,
    }),
  }),
  /**
   * Concurrency intentionally unavailable to borrowing. Under the follow-up
   * profile this is sent to Latchflo 0.16.0 as
   * `globalUnlentProtectedConcurrent` on the lending arm.
   */
  unlentProtectedConcurrent: Object.freeze({
    interactive: CONTENTION_PROFILE.interactiveUnlentConcurrent,
    batch: 0,
  }),
  /**
   * Half of each protected token floor is withheld from borrowing under
   * Latchflo's `unlent_floor` mechanism.
   *
   * A 50/50 split is interpretable rather than optimal: the allocation-enforced
   * half and the objective-only half are the same size, so the arm reports what
   * the mechanism withheld without that number being an artifact of how much
   * capacity each half happened to guard. Batch carries a slice too because
   * Latchflo requires a positive slice on every token-carrying class once the
   * policy uses `unlent_floor`.
   */
  unlentProtectedTokens: Object.freeze({ interactive: 1_200, batch: 800 }),
  lending: Object.freeze({
    /**
     * Grant lease length, and the single most consequential number here.
     *
     * Measured against `latchflo-control-plane:0.15.0` and preserved by 0.16.0, lending and restoration
     * do not travel by the same path, and the asymmetry decides what a run of a
     * given length can observe at all:
     *
     *   Restoration is accelerated. Raising a protected floor requires the
     *   borrower to give capacity back, so the allocator stages an
     *   acknowledged handoff and commits as soon as every drain grant is
     *   applied and occupancy-ready — without waiting for the lease.
     *
     *   Lending is not. Lowering a floor strands nobody, so it needs no drain,
     *   the handoff path is skipped entirely, and the change is deferred to the
     *   next grant issuance. A new grant is issued only once the current lease
     *   has expired.
     *
     * That is a safety property rather than a defect — capacity returns fast
     * and leaves slowly — but it means no lend can land inside a run shorter
     * than the lease. At the 240 s lease the tenant-fairness scenario uses,
     * this benchmark measured a floor that was correctly computed as released
     * and never once applied, across 94 samples. Fifteen seconds is short
     * enough that a lend lands well inside the 35-second borrow window and long
     * enough that expiry is rare.
     *
     * The price is paid at every expiry: Latchflo issues the replacement grant
     * only after the old one is gone, so the pool briefly holds no grant and
     * Tyr admits nothing. That window is measured per run
     * (`leaseGapSamples`), gated, and reported rather than assumed away, and
     * both managed arms carry the identical lease so it is never a variable
     * between them.
     */
    grantTtlMs: 15_000,
    enrollmentTtlMs: 3_000,
    reportStaleAfterMs: 5_000,
    /**
     * How long a class must show no demand before its floor becomes lendable.
     *
     * Shorter than the interactive quiet window in the workload below, and by a
     * wide margin: a threshold close to that window would make "did the floor
     * get lent" a question about scheduler jitter rather than about policy.
     */
    idleAfterMs: 2_000,
    /**
     * Restoration objective for both resources. Deliberately not a guarantee —
     * see `restoration-contract-lib.ts`. Latchflo stops issuing new borrowed
     * capacity immediately; capacity already in flight returns by attrition,
     * so the honest bound on an interactive request's wait is one batch
     * request's remaining decode.
     */
    restorationSloMs: 15_000,
    observeIntervalMs: 250,
    /** Samples taken after the offered-load window closes, to catch restoration. */
    postRunObserveMs: 20_000,
    /**
     * Share of samples in which the pool may hold no usable grant.
     *
     * A lease gap is a real cost of the short lease above and is reported, not
     * hidden — but past a few percent the arm is measuring the control plane's
     * reconcile loop rather than its admission policy, and the run should fail
     * instead of publishing that.
     */
    maxLeaseGapShare: 0.1,
  }),
});

/**
 * The deterministic five-phase workload, in milliseconds from the first
 * measured arrival. Warm-up is not in here: it is issued before the trace
 * starts and never enters a measured distribution.
 *
 *   phase 2  0 – 25s     interactive only, well below capacity. Establishes
 *                        that spare capacity exists and gives an uncontended
 *                        interactive baseline.
 *   phase 3  25 – 60s    interactive quiesces; batch starts. The interactive
 *                        floor is now idle, which is the only condition under
 *                        which Latchflo will lend it.
 *   phase 4  60 – 85s    interactive returns at double its earlier rate while
 *                        batch is still running. This is the critical window:
 *                        genuine overlap, and the moment the lent floor has to
 *                        come back.
 *   phase 5  85 – 105s   no new arrivals; drain and recovery.
 *
 * Rates are low because the server is slow. Measured on the reference host, an
 * interactive request costs roughly three seconds of exclusive server time and
 * a batch request about six. The schedule offers around 1.4x what the machine
 * can decode in the window — enough that admission decisions matter, far enough
 * from a stampede that the direct arm still finishes rather than collapsing
 * into a queue whose depth is the only thing being measured.
 *
 * Phase 3 is 35 seconds rather than the 20 that would suffice to create
 * contention. Interactive demand takes `idleAfterMs` to be recognized as idle
 * and a lend then waits for the next grant issuance, so the window has to
 * exceed `idleAfterMs + grantTtlMs` by a comfortable margin or the benchmark
 * would be testing whether a lend fits in the window rather than whether
 * lending helps.
 */
export const CONTENTION_WORKLOAD = Object.freeze({
  durationMs: 105_000,

  interactiveRps: 0.25,
  interactiveStartMs: 0,
  interactiveDurationMs: 25_000,
  interactiveInputChars: 400,
  interactiveMaxTokens: 32,

  batchStartMs: 25_000,
  batchDurationMs: 60_000,
  batchRps: 0.25,
  batchInputChars: 1_600,
  batchMaxTokens: 64,

  interactiveResumeStartMs: 60_000,
  interactiveResumeDurationMs: 25_000,
  interactiveResumeRps: 0.5,

  maxAttempts: 3,
  backoffBaseMs: 500,
  sizeDistribution: "uniform",
  interactiveSizeSigma: 0.75,
  batchSizeSigma: 0,
  inFlightCeiling: 3_000,
  windowMs: 105_000,
  /**
   * `temperature: 0` and the per-attempt seed the trace already carries make a
   * single arm's decode reproducible. They do **not** make two arms decode
   * identically: a rejected request retries under a different attempt index and
   * therefore a different seed, and the server's cache state differs. See
   * `EVIDENCE_LIMITS.decodeDeterminism`.
   */
  temperature: 0,
  drainIdleMs: 90_000,
  drainMaxMs: 300_000,
});

/** A workload of the constant's shape. A run measures the constant with the duration it was given. */
export type ContentionWorkload = {
  readonly [Field in keyof typeof CONTENTION_WORKLOAD]: (typeof CONTENTION_WORKLOAD)[Field] extends number
    ? number
    : (typeof CONTENTION_WORKLOAD)[Field];
};

/**
 * Requests per class issued before the measured trace, per arm, per seed.
 *
 * Five is `adaptiveEstimation.minSamples`. Below that, Tyr's token estimate for
 * this model is still an untuned GPT-4o proxy, and the first measured requests
 * would be reserving against a number the controller was in the middle of
 * correcting. It also covers weight loading and the prompt-prefix cache for
 * both request shapes, so no measured request pays a cost that only the first
 * request of a run can pay.
 */
export const WARMUP_REQUESTS_PER_CLASS = 5;

/** Seeds required before a run may describe itself as publication quality. */
export const PUBLICATION_SEED_COUNT = 5;

/**
 * Claims this benchmark is structurally incapable of supporting, carried in
 * every summary it writes.
 *
 * Kept as data rather than prose because prose gets summarized away. A reader
 * who quotes the numbers gets these in the same file.
 */
export const EVIDENCE_LIMITS = Object.freeze({
  measuredLayer:
    "Admission only. Every number here is a decision Tyr made about whether to let a request " +
    "reach Ollama, plus what the caller then experienced.",
  gpuPreemption: "not-claimed: nothing in this stack observes or controls a GPU.",
  gpuUtilization: "not-measured: no GPU counter is read, so no utilization figure is reported.",
  kvCacheReclamation: "not-claimed: Ollama's KV cache is neither observed nor addressed.",
  ollamaSchedulerPreemption:
    "not-claimed: Ollama's internal scheduler is treated as an opaque FIFO with " +
    "OLLAMA_NUM_PARALLEL slots. A shed request is one that never arrived, not one that was preempted.",
  upstreamReclamation:
    "not-claimed for the managed policy: no managed arm configures a borrowed-slot deadline. " +
    "The unmanaged direct control may abort client streams only after its 300s hard drain " +
    "ceiling; those requests are censored failures, Ollama is recreated before another arm, " +
    "and the teardown is not reported as reclaimed upstream capacity.",
  decodeDeterminism:
    "unverified: temperature is 0 and each attempt carries a trace-derived seed, but arms " +
    "differ in retry count and therefore in attempt seeds, and the server's prefix cache state " +
    "differs. Equal token totals would not evidence equal text and are not presented as doing so.",
  generalization:
    "none: qwen3:0.6b on a CPU-only containerised Ollama. The concurrency scaling that makes " +
    "this workload contended is a property of that configuration and does not transfer to a " +
    "GPU-backed server or a larger model.",
  productionScale:
    "none: single host, single model, single replica per arm, tens of requests per arm per seed.",
});

/**
 * Deterministic, counterbalanced arm order for one seed.
 *
 * Two effects have to be balanced away, and rotation alone balances only the
 * first. Position matters because the machine warms and thermally throttles
 * over a run; adjacency matters because the arm that follows `direct` inherits
 * a server that has just been driven into a deep queue. Rotating by seed index
 * and reversing every full cycle gives every arm every position and both
 * neighbors across a five-seed sweep, from a rule that is a pure function of
 * the index rather than a shuffle nobody can replay.
 */
export function armOrderForSeedIndex(index: number, arms: readonly string[] = CONTENTION_ARM_IDS): readonly string[] {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new Error("armOrderForSeedIndex requires a non-negative integer index");
  }
  const list = [...arms];
  if (list.length === 0) throw new Error("armOrderForSeedIndex requires at least one arm");
  const rotation = index % list.length;
  const cycle = Math.floor(index / list.length);
  const rotated = [...list.slice(rotation), ...list.slice(0, rotation)];
  return Object.freeze(cycle % 2 === 1 ? rotated.reverse() : rotated);
}

/** Every arm order the sweep will use, for the record and for the proof. */
export function armOrderPlan(seeds: readonly number[], arms: readonly string[] = CONTENTION_ARM_IDS) {
  return Object.freeze(
    seeds.map((seed, index) => Object.freeze({ seed, order: armOrderForSeedIndex(index, arms) })),
  );
}

/**
 * True when every arm appeared in every position at least once.
 *
 * Reported rather than enforced. A three-seed development run cannot satisfy it
 * and should still produce a readable result; a publication run that cannot is
 * a run whose ordering did not do the job it was there to do.
 */
export function armOrderIsCounterbalanced(
  plan: readonly { order: readonly string[] }[],
  arms: readonly string[] = CONTENTION_ARM_IDS,
): boolean {
  if (plan.length === 0) return false;
  return arms.every((arm) =>
    arms.every((_, position) => plan.some((entry) => entry.order[position] === arm)),
  );
}

/**
 * Pre-registered effect sizes for the two performance hypotheses.
 *
 * Fixed here, in the library, rather than derived from a run. A threshold
 * chosen after seeing the data is not a test. Both are deliberately coarse:
 * this is a five-seed benchmark on one machine, and an effect that needs a
 * tighter threshold than these to be visible is not one this design can claim.
 */
export const HYPOTHESIS_THRESHOLDS = Object.freeze({
  /** A latency-sensitive interactive request must produce a first token within 5 s. */
  interactiveSloTtftMaxMs: 5_000,
  /** And it must finish within 30 s to count as useful work. */
  interactiveSloLatencyMaxMs: 30_000,
  /** H1: at least one additional SLO-good completion per 25 s contention window. */
  interactiveSloGoodputDeltaMinRps: 0.04,
  /** H2: batch work done while the interactive floor is idle, versus static. */
  batchBorrowRatioMin: 1.2,
});

/**
 * Stable identifier for "this exact experiment", so two runs can be compared
 * only when they really are the same experiment.
 */
export function scenarioId({ workload, policy, seeds, arms, model }: {
  workload: unknown;
  policy: unknown;
  seeds: unknown;
  arms: unknown;
  model: unknown;
}): string {
  return createHash("sha256")
    .update(JSON.stringify({ workload, policy, seeds, arms, model }))
    .digest("hex")
    .slice(0, 12);
}
