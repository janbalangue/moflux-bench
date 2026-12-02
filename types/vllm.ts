/**
 * The vLLM contention experiment's shapes: its arms, the workload a run
 * replays, the admission policy of the managed arms, the engine metrics a run
 * samples, and an arm's result as the proofs read it.
 *
 * A result is read back from a file, and from files that earlier versions
 * wrote, so a field of a result is optional wherever the readers already
 * tolerate its absence. A value that is only compared or copied is typed
 * `unknown`.
 */

/** One arm of the experiment. */
export interface VllmArm {
  id: string;
  /** True when Tyr admits in front of vLLM. */
  managed: boolean;
  lending: boolean;
  /** The Latchflo pool of a managed arm. */
  pool: string | null;
  port: number;
  schedulingPolicy: string;
  requestPriorities: boolean;
  summary: string;
}

/** The KV pool a workload pins in the engine. */
export interface VllmEngineSettings {
  blockSize: number;
  kvCacheBlocks: number;
}

/** A registered workload: the trace the load generator replays, and any engine settings it needs. */
export interface VllmWorkload {
  profile: string;
  durationMs: number;
  interactiveRps: number;
  interactiveStartMs: number;
  interactiveDurationMs: number;
  interactiveInputChars: number;
  interactiveMaxTokens: number;
  batchStartMs: number;
  batchDurationMs: number;
  batchRps: number;
  batchInputChars: number;
  batchMaxTokens: number;
  interactiveResumeStartMs: number;
  interactiveResumeDurationMs: number;
  interactiveResumeRps: number;
  maxAttempts: number;
  backoffBaseMs: number;
  sizeDistribution: string;
  interactiveSizeSigma: number;
  batchSizeSigma: number;
  inFlightCeiling: number;
  windowMs: number;
  temperature: number;
  drainIdleMs: number;
  drainMaxMs: number;
  interactivePriority: number;
  batchPriority: number;
  forceOutputLength: boolean;
  engine?: Readonly<VllmEngineSettings>;
}

/** One admission class's fleet-wide limits. */
export interface VllmClassLimits {
  globalProtectedConcurrent: number;
  globalMaxConcurrent: number;
  globalProtectedInFlightTokens: number;
  globalMaxInFlightTokens: number;
}

/** The admission policy of the managed arms. */
export interface VllmPolicy {
  /** The policy profile it was built from. */
  profile: string;
  /** What Tyr may admit against the engine in total. */
  physical: Readonly<{
    maxConcurrent: number;
    tokenBudget: number;
    minimumGrantMaxConcurrent: number;
    minimumGrantTokenBudget: number;
  }>;
  classes: Readonly<{ interactive: Readonly<VllmClassLimits>; batch: Readonly<VllmClassLimits> }>;
  /** The part of each class's protected floor that is never lent. */
  unlentProtectedConcurrent: Readonly<{ interactive: number; batch: number }>;
  unlentProtectedTokens: Readonly<{ interactive: number; batch: number }>;
  lending: Readonly<{
    grantTtlMs: number;
    enrollmentTtlMs: number;
    reportStaleAfterMs: number;
    idleAfterMs: number;
    restorationSloMs: number;
    postRunObserveMs: number;
  }>;
}

/** One sample of a Prometheus scrape. */
export interface PrometheusRow {
  name: string;
  labels: Record<string, string>;
  value: number;
}

/** A histogram at one scrape, summed over the engine's label dimensions. Its buckets are cumulative. */
export interface VllmHistogram {
  count: number | null;
  sum: number | null;
  buckets: readonly Readonly<{ le: number; value: number }>[];
}

/** The KV pool the scheduler built, as the engine reports it. */
export interface VllmCacheConfig {
  blockSize: number | null;
  numGpuBlocks: number | null;
  numGpuBlocksOverride: number | null;
}

/** One scrape of the engine's metrics. */
export interface VllmSnapshot {
  gauges: Readonly<{ running: number | null; waiting: number | null; kvCacheUsage: number | null }>;
  preemptions: number | null;
  /** Each timing histogram by its short name, or null when the scrape lacked it. */
  histograms: Readonly<Record<string, Readonly<VllmHistogram> | null>>;
  /** The short names of the metrics the scrape carried. */
  available: readonly string[];
  cacheConfig: Readonly<VllmCacheConfig> | null;
}

/** A scrape read back from a saved file, where any part may be missing. */
export type SavedSnapshot = { [Part in keyof VllmSnapshot]?: VllmSnapshot[Part] | null };

/** One engine sample of a run, as far as the summaries read it. */
export interface EngineSample {
  /** When the sample was taken, as an offset into the arm's run. */
  atMs: number;
  snapshot?: {
    gauges?: { running?: number | null; waiting?: number | null; kvCacheUsage?: number | null } | null;
    preemptions?: number | null;
  } | null;
}

/** One gate of a proof: what was observed, what it had to meet, and why the gate exists. */
export interface ProofGate {
  gate: string;
  passed: boolean;
  observed: unknown;
  threshold: unknown;
  reason: string;
}

/** One window of a class's results. */
interface SavedWindow {
  sloGoodputRps?: number | null;
  goodputRps?: number | null;
  ttftP50Ms?: number | null;
  ttftP95Ms?: number | null;
}

/** One request class of an arm's result. */
export interface VllmArmClass {
  success?: number | null;
  completionTokens?: number | null;
  promptTokens?: number | null;
  promptTokenReports?: number | null;
  windows?: { contention?: SavedWindow | null; borrow?: SavedWindow | null } | null;
  /** Local rejections by pool and reason. */
  rejectionDetails?: readonly ({ reason?: unknown; grantUnavailable?: unknown } | null)[] | null;
  budgetRejectionSnapshots?: readonly unknown[] | null;
  /** Refusals made with a zero capacity envelope: the arm held no live grant. */
  grantUnavailableRejections?: number | null;
  grantUnavailableSnapshots?: readonly unknown[] | null;
  serverErrors?: number | null;
  requestErrors?: number | null;
  tornStreams?: number | null;
  serverErrorCauses?: unknown;
}

/** The peak of one gauge over a run or a phase of it. */
interface SavedGauge {
  max?: number | null;
}

/** An arm's engine telemetry. `demo/vllm-telemetry-lib.ts` writes it. */
export interface SavedVllmTelemetry {
  sampleCount?: number | null;
  missingRequiredMetrics?: string[] | null;
  scrapeErrors?: unknown[] | null;
  cacheConfig?: { numGpuBlocks?: number | null; blockSize?: number | null } | null;
  gauges?: { waiting?: SavedGauge | null; kvCacheUsage?: SavedGauge | null } | null;
  /** The engine's preemption counter at the start and end of the arm, and how far it moved. */
  preemptions?: { start?: number | null; end?: number | null; delta?: number | null } | null;
  histograms?: Record<string, { count?: number | null; mean?: number | null } | null | undefined> | null;
  /** The gauges within each phase of the workload, by phase, and where the phase starts on the sampler's clock. */
  phases?: Record<string, { fromMs?: number | null; waiting?: SavedGauge | null } | null | undefined> | null;
}

/** An arm's platform telemetry: the GPU's on CUDA, the vLLM process tree's on Metal. */
export interface SavedPlatformTelemetry {
  sampleCount?: number | null;
  errors?: unknown[] | null;
}

/** An arm's macOS host pressure. */
export interface SavedHostPressure {
  sampleCount?: number | null;
  errors?: unknown[] | null;
  worstPressure?: unknown;
  pressureSamples?: { critical?: number | null } | null;
  /** How far the host's paging counters moved during the arm. */
  pagesDuringArm?: { pageins?: number | null } | null;
  swapoutMiBDuringArm?: number | null;
  freeMiB?: { min?: number | null } | null;
}

/** The engine, model and host an arm ran on. Every field is compared, never computed with. */
export interface VllmRuntimeIdentity {
  backend?: unknown;
  imageId?: unknown;
  engineVersion?: unknown;
  pluginVersion?: unknown;
  model?: unknown;
  modelRevision?: unknown;
  servedModel?: unknown;
  gpuUuid?: unknown;
  gpuSelectionMatches?: unknown;
  containerGpuDeviceIds?: unknown;
  appleChip?: unknown;
  systemMemoryBytes?: unknown;
  platform?: unknown;
  arch?: unknown;
  macosVersion?: unknown;
  schedulingPolicy?: unknown;
  maxNumSeqs?: unknown;
  maxModelLen?: unknown;
  gpuMemoryUtilization?: unknown;
  prefixCaching?: unknown;
  pagedAttention?: unknown;
  blockSize?: unknown;
  kvCacheBlocks?: unknown;
}

/** One arm's result for one seed, as far as the proofs read it. */
export interface VllmArmResult {
  trace?: { hash?: string | null } | null;
  /** Arrivals the load generator dropped. */
  generatorSaturated?: number | null;
  classes?: Record<string, VllmArmClass | null | undefined> | null;
  /** Which limit refused work, by class. */
  bindingConstraint?: Record<string, { budgetLimited?: number | null; concurrencyLimited?: number | null } | null | undefined> | null;
  batchBorrowAccounting?: { completionWindow?: { goodputRps?: number | null } | null } | null;
  vllm?: SavedVllmTelemetry | null;
  gpu?: SavedPlatformTelemetry | null;
  hostProcess?: SavedPlatformTelemetry | null;
  hostPressure?: SavedHostPressure | null;
  managedSampleCount?: number | null;
  managedSampleErrors?: unknown[] | null;
  runtimeIdentity?: VllmRuntimeIdentity | null;
}

/** How the MoFlux arm's interactive floor was lent and came back. `demo/vllm-sweep-proof-lib.ts` writes it. */
export interface SavedManagedRecovery {
  lendingObserved?: boolean | null;
  restorationRequired?: boolean | null;
  floorRestorationLatencyMs?: number | null;
  floorWithinSlo?: boolean | null;
  occupancyRestorationLatencyMs?: number | null;
  nativeUnlentConcurrentBreaches?: number | null;
}

/** A seed's evidence about the MoFlux arm: its sampled recovery, and what the controller recorded. */
export interface VllmSeedEvidence {
  moflux?: {
    recovery?: SavedManagedRecovery | null;
    controlPlane?: {
      unlentGauges?: { concurrencyStatus?: unknown; totalUnlentConcurrent?: number | null; totalUnlentTokens?: number | null } | null;
      handoff?: { proofComplete?: unknown; unsafeHandoffs?: number | null } | null;
      latchfloEpisodes?: { status?: unknown; episodes?: number | null } | null;
    } | null;
  } | null;
}

/** One seed of a sweep, as the sweep's proofs read it. */
export interface VllmSeedRow {
  seed?: unknown;
  arms?: Record<string, VllmArmResult | null | undefined> | null;
  evidence?: VllmSeedEvidence | null;
  /** How the seed's arms compared. `compareVllmArms` writes it. */
  comparison?: {
    /** Each arm's completions of borrow-phase arrivals per second, by arm. */
    batchBorrowGoodputRps?: Readonly<Record<string, number | null | undefined>> | null;
    priorityGoodputDeltaVsFcfsRps?: number | null;
    mofluxGoodputDeltaVsPriorityRps?: number | null;
    mofluxBatchBorrowDeltaVsStaticRps?: number | null;
  } | null;
  proof?: { valid?: unknown } | null;
}

/** A sweep's boundary manipulation check. `vllmAdmissionBoundaryCheck` writes it. */
export interface SavedBoundaryCheck {
  passed?: unknown;
  requiredSeeds?: number | null;
  seedsMeeting?: number | null;
  bySeed?: readonly unknown[] | null;
}

/** The host a run was pinned to. */
export interface SavedVllmPlatform {
  platform?: unknown;
  arch?: unknown;
  macosVersion?: unknown;
  appleChip?: unknown;
  systemMemoryBytes?: unknown;
}

/** The versions, model and host a run was pinned to. Every field is compared or copied, never computed with. */
export interface SavedVllmRuntime {
  generatedAt?: unknown;
  mofluxBench?: unknown;
  tyr?: unknown;
  latchflo?: unknown;
  vllm?: unknown;
  vllmMetal?: unknown;
  model?: unknown;
  resolvedModelRevision?: unknown;
  platform?: SavedVllmPlatform | null;
}

/** The engine settings a run pinned. */
export interface SavedVllmEngine {
  maxNumSeqs?: unknown;
  maxModelLen?: unknown;
  gpuMemoryUtilization?: unknown;
  prefixCaching?: unknown;
  pagedAttention?: unknown;
  blockSize?: unknown;
  numGpuBlocksOverride?: unknown;
}

/** A run's `summary.json` as it is read back, as far as its readers go. */
export interface SavedVllmSummary {
  /** The sweep's name, and when its summary was written. */
  benchmark?: unknown;
  generatedAt?: unknown;
  backend?: unknown;
  /** Set on a backend-availability sweep. */
  backendAvailability?: unknown;
  /** Why the run stopped, when it did not finish. */
  error?: unknown;
  runtime?: SavedVllmRuntime | null;
  experiment?: {
    /** The burst-recovery protocol and variant of a burst trial. */
    protocol?: unknown;
    variant?: unknown;
    seeds?: readonly unknown[] | null;
    policy?: { profile?: unknown } | null;
    workload?: { profile?: unknown; interactiveResumeStartMs?: unknown; interactiveResumeDurationMs?: unknown } | null;
    engine?: SavedVllmEngine | null;
  } | null;
  admissionBoundary?: SavedBoundaryCheck | null;
  proof?: { status?: unknown; valid?: unknown; medians?: unknown } | null;
  results?: readonly VllmSeedRow[] | null;
}
