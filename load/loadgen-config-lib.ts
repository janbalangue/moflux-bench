/** The load generator's command line: parsing, defaults and validation. */
import type { LoadgenConfig } from "../types/loadgen-config.ts";

/** Reads `--name=value` pairs. A bare `--name` is the string "true". */
export function parseArgs(argv: readonly string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (const arg of argv) {
    const m = /^--([^=]+)=(.*)$/.exec(arg);
    if (m) args.set(m[1], m[2]);
    else if (arg.startsWith("--")) args.set(arg.slice(2), "true");
  }
  return args;
}

/** The configuration for a set of parsed arguments, with every default applied. */
export function loadgenConfig(args: ReadonlyMap<string, string>): Readonly<LoadgenConfig> {
  const num = (n: string, d: number) => (args.has(n) ? Number(args.get(n)) : d);
  const str = (n: string, d: string) => args.get(n) ?? d;
  const bool = (n: string, d = false) => (args.has(n) ? args.get(n) === "true" : d);

  return Object.freeze({
    targets: str("targets", "http://127.0.0.1:8100").split(",").filter(Boolean),
    interactiveTargets: str("interactive-targets", str("targets", "http://127.0.0.1:8100")).split(",").filter(Boolean),
    batchTargets: str("batch-targets", str("targets", "http://127.0.0.1:8100")).split(",").filter(Boolean),
    interactiveIdentityToken: str("interactive-identity-token", ""),
    batchIdentityToken: str("batch-identity-token", ""),
    // Optional credential for an authenticated OpenAI-compatible *local*
    // upstream. It is sent through Tyr as Authorization and is always redacted
    // from the emitted summary.
    providerApiKey: str("provider-api-key", ""),
    metricsPort: num("metrics-port", 8200),
    metricsRelayUrl: str("metrics-relay-url", ""),
    metricsPushIntervalMs: num("metrics-push-interval-ms", 1000),
    metricsRelayRequired: bool("metrics-relay-required", false),
    armLabel: str("arm-label", "unknown"),
    // The presenter uses Anthropic-shaped streams so Tyr can observe cumulative
    // usage during the call. Direct load-generator users retain the historical
    // OpenAI default unless they opt in explicitly.
    providerApi: str("provider-api", "openai"),
    durationMs: num("duration-ms", 60000),
    seed: num("seed", 1),

    // Tyr routes to pools by model prefix only, so the two tiers must carry
    // distinct model strings for a per-tier capacity floor to be expressible.
    interactiveModel: str("interactive-model", "sim-model-interactive"),
    batchModel: str("batch-model", "sim-model-batch"),

    interactiveRps: num("interactive-rps", 12),
    interactiveInputChars: num("interactive-input-chars", 1200),
    /**
     * "uniform" reproduces the version-1 trace exactly. "lognormal" draws a size
     * per request, which is what makes token-aware admission distinguishable
     * from a plain concurrency semaphore: with one fixed size per class the two
     * are the same algorithm.
     */
    sizeDistribution: str("size-distribution", "uniform"),
    interactiveSizeSigma: num("interactive-size-sigma", 0.75),
    batchSizeSigma: num("batch-size-sigma", 0),
    interactiveMaxTokens: num("interactive-max-tokens", 400),

    /**
     * Optional second interactive arrival window.
     *
     * Only a workload with a genuinely quiet interactive window can exercise
     * lending: a control plane cannot lend a floor it never observes idle. These
     * default to the historical single-window schedule, and the trace stays
     * version 1 or 2 — byte-identical — until `--interactive-resume-rps` is set.
     */
    interactiveStartMs: num("interactive-start-ms", 0),
    interactiveDurationMs: num("interactive-duration-ms", num("duration-ms", 60000)),
    interactiveResumeStartMs: num("interactive-resume-start-ms", 0),
    interactiveResumeDurationMs: num("interactive-resume-duration-ms", 0),
    interactiveResumeRps: num("interactive-resume-rps", 0),

    batchStartMs: num("batch-start-ms", 20000),
    batchDurationMs: num("batch-duration-ms", 25000),
    batchRps: num("batch-rps", 6),
    batchInputChars: num("batch-input-chars", 40000),
    batchMaxTokens: num("batch-max-tokens", 4000),

    maxAttempts: num("max-attempts", 4),
    backoffBaseMs: num("backoff-base-ms", 250),
    // When an admission layer tells the client when to come back, honor it.
    // Set false to force blind backoff and measure the hint's contribution in
    // isolation — the trace is identical either way, so the pair is an exact A/B.
    honorRetryHints: bool("honor-retry-hints", true),
    inFlightCeiling: num("in-flight-ceiling", 3000),
    /**
     * Drain bounds, applied after the last arrival so the summary is not written
     * mid-stream.
     *
     * `drainIdleMs` bounds a drain that has *stopped making progress*;
     * `drainMaxMs` bounds it absolutely. The distinction matters because the
     * uncontrolled arm's slowest request is not a hang: one batch call carries
     * roughly `batchInputChars / 3.6` prefill tokens and can draw up to
     * `batchMaxTokens` of decode, and the simulator's per-stream rate degrades by
     * close to an order of magnitude at a full envelope. A single constant
     * covering total drain time therefore does not bound that request — it just
     * decides the run on how loaded the host happened to be.
     */
    drainIdleMs: num("drain-idle-ms", 20000),
    drainMaxMs: num("drain-max-ms", 180000),
    /**
     * What to do when the absolute drain ceiling is reached while requests are
     * still making progress. `fail` preserves the historical behavior. `censor`
     * records the survivors as incomplete SLO failures, aborts their client
     * streams, writes the summary, and exits successfully so an experiment can
     * continue to its next arm. A true idle stall still fails in both modes.
     */
    drainTimeoutMode: str("drain-timeout-mode", "fail"),
    windowMs: num("window-ms", 30000),
    /**
     * Sampling temperature, sent only when set.
     *
     * Omitted by default so the request body stays byte-identical to every
     * previous release against the provider simulator, which has no temperature
     * to honor. A real self-hosted server does, and one left at its own default
     * makes a seeded replay less reproducible than it could be, so the local
     * benchmarks set it to 0 explicitly.
     */
    temperature: args.has("temperature") ? Number(args.get("temperature")) : null,
    /**
     * Optional OpenAI request priorities for schedulers such as vLLM's native
     * priority policy. Lower numbers run first. They are omitted by default so
     * every existing benchmark keeps its historical request body byte-for-byte.
     */
    interactivePriority: args.has("interactive-priority")
      ? Number(args.get("interactive-priority"))
      : null,
    batchPriority: args.has("batch-priority") ? Number(args.get("batch-priority")) : null,
    /**
     * Ask an OpenAI-compatible local runtime to decode the complete token budget.
     * This removes early-EOS variance from fixed-output contention experiments.
     * It is opt-in because `ignore_eos` and `min_tokens` are vLLM extensions.
     */
    forceOutputLength: bool("force-output-length", false),
    /**
     * Send vLLM's `min_tokens=max_tokens` companion field when fixed output is
     * enabled. CUDA vLLM supports it; vLLM Metal 0.29.0 rejects it because the
     * plugin does not implement logits-processor-backed sampling controls. Metal
     * can still force this benchmark's length with `ignore_eos` and `max_tokens`
     * because the request supplies no independent stop sequence.
     */
    fixedOutputMinTokens: bool("fixed-output-min-tokens", true),
    /**
     * Include every completion's offset, latency and TTFT in the summary.
     *
     * Off by default. `phaseSamples` is one record per completed request and the
     * simulator sweeps complete thousands per class per arm, so emitting it
     * unconditionally would inflate every existing summary — including reviewed
     * ones — for the benefit of runs that do not read it. The class percentiles
     * cover the whole run either way; a run that needs a distribution the
     * summary does not already carry asks for the samples.
     */
    emitPhaseSamples: bool("emit-phase-samples", false),
    backendAvailability: bool("backend-availability", false),
    ...(args.has("burst-recovery-protocol") || args.has("burst-setup-readiness-url") ? {
      burstRecoveryProtocol: str("burst-recovery-protocol", ""),
      burstSetupReadinessUrl: str("burst-setup-readiness-url", ""),
    } : {}),
    traceFile: str("trace-file", ""),
    traceOut: str("trace-out", ""),
    out: str("out", ""),
  });
}

/**
 * Rejects a configuration the load generator cannot run. The checks run in a
 * fixed order and the first failure is the one reported.
 */
export function validateLoadgenConfig(config: Readonly<LoadgenConfig>): void {
  if (config.interactiveTargets.length === 0 || config.batchTargets.length === 0) {
    throw new Error("interactive and batch target lists must both be non-empty");
  }
  if (!["openai", "anthropic"].includes(config.providerApi)) {
    throw new Error("--provider-api must be openai or anthropic");
  }
  if (config.temperature !== null && !Number.isFinite(config.temperature)) {
    throw new Error("--temperature must be a finite number when it is set");
  }
  if (!["fail", "censor"].includes(config.drainTimeoutMode)) {
    throw new Error("--drain-timeout-mode must be fail or censor");
  }
  const priorities: [string, number | null][] = [
    ["--interactive-priority", config.interactivePriority],
    ["--batch-priority", config.batchPriority],
  ];
  for (const [label, value] of priorities) {
    if (value !== null && !Number.isSafeInteger(value)) {
      throw new Error(`${label} must be a safe integer when supplied`);
    }
  }
  if (
    config.providerApi !== "openai" &&
    (config.forceOutputLength || config.interactivePriority !== null ||
      config.batchPriority !== null || config.providerApiKey)
  ) {
    throw new Error(
      "vLLM priority, fixed-output, and provider API-key options require --provider-api=openai",
    );
  }
  if (config.interactiveResumeRps > 0) {
    const firstEndMs = config.interactiveStartMs + config.interactiveDurationMs;
    if (config.interactiveResumeStartMs < firstEndMs) {
      // Overlapping windows would not be a second phase, they would be one higher
      // rate expressed twice — and the quiet interval a lending policy needs in
      // order to observe an idle floor would silently not exist.
      throw new Error(
        `--interactive-resume-start-ms (${config.interactiveResumeStartMs}) must be at or after the ` +
          `end of the first interactive window (${firstEndMs})`,
      );
    }
    if (
      config.interactiveResumeDurationMs <= 0 ||
      config.interactiveResumeStartMs >= config.durationMs
    ) {
      throw new Error("the interactive resume window must have positive duration inside the run");
    }
  }
}

/** The provider endpoint path for the configured API. */
export function providerPath(config: Pick<LoadgenConfig, "providerApi">): string {
  return config.providerApi === "anthropic"
    ? "/v1/messages"
    : "/v1/chat/completions";
}
