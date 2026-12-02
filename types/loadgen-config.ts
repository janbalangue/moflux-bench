/**
 * The load generator's configuration, as parsed from its command line.
 *
 * The fields are listed in the order `load/loadgen-config-lib.ts` builds them.
 * A summary echoes the configuration in that order, so the order is part of
 * what a summary looks like.
 *
 * A LoadgenConfig carries every field of a TraceConfig, which is how the same
 * object is handed to the trace builder and validator.
 */
export interface LoadgenConfig {
  targets: string[];
  interactiveTargets: string[];
  batchTargets: string[];
  interactiveIdentityToken: string;
  batchIdentityToken: string;
  /** Sent upstream as a bearer credential and never written to a summary. */
  providerApiKey: string;
  /** Zero disables the metrics endpoint. */
  metricsPort: number;
  metricsRelayUrl: string;
  metricsPushIntervalMs: number;
  metricsRelayRequired: boolean;
  armLabel: string;
  /** "openai" or "anthropic", checked by validateLoadgenConfig. */
  providerApi: string;
  durationMs: number;
  seed: number;
  interactiveModel: string;
  batchModel: string;
  interactiveRps: number;
  interactiveInputChars: number;
  /** "lognormal" selects per-request sizes; anything else is uniform. */
  sizeDistribution: string;
  interactiveSizeSigma: number;
  batchSizeSigma: number;
  interactiveMaxTokens: number;
  interactiveStartMs: number;
  interactiveDurationMs: number;
  interactiveResumeStartMs: number;
  interactiveResumeDurationMs: number;
  interactiveResumeRps: number;
  batchStartMs: number;
  batchDurationMs: number;
  batchRps: number;
  batchInputChars: number;
  batchMaxTokens: number;
  maxAttempts: number;
  backoffBaseMs: number;
  honorRetryHints: boolean;
  inFlightCeiling: number;
  drainIdleMs: number;
  drainMaxMs: number;
  /** "fail" or "censor", checked by validateLoadgenConfig. */
  drainTimeoutMode: string;
  windowMs: number;
  /** Null unless `--temperature` was given. */
  temperature: number | null;
  /** Null unless the matching priority option was given. */
  interactivePriority: number | null;
  batchPriority: number | null;
  forceOutputLength: boolean;
  fixedOutputMinTokens: boolean;
  emitPhaseSamples: boolean;
  backendAvailability: boolean;
  /** Present only when either burst-recovery option was given. */
  burstRecoveryProtocol?: string;
  burstSetupReadinessUrl?: string;
  traceFile: string;
  traceOut: string;
  out: string;
}
