import { createHash } from "node:crypto";
import type {
  CompareTraceEntry,
  OverloadArmSummary,
  OverloadRecord,
  OverloadRecordsSummary,
  TokenPricing,
} from "../types/openai.ts";

/** The workload a compare trace is generated from. */
export interface CompareTraceOptions {
  seed: number;
  durationMs: number;
  interactiveRps: number;
  batchRps: number;
  batchStartMs: number;
  batchDurationMs: number;
  jitterFraction: number;
  interactiveInputChars: number;
  batchInputChars: number;
  interactiveMaxOutputTokens: number;
  batchMaxOutputTokens: number;
}

export const OPENAI_OVERLOAD_SWEEP_NAME = "openai-live-overload";
export const OPENAI_OVERLOAD_DEFAULT_MODEL = "gpt-5.6-luna";
export const OPENAI_OVERLOAD_DEFAULT_MAX_USD = 0.18;
export const OPENAI_OVERLOAD_MAX_RUN_CAP_USD = 1.00;
export const OPENAI_OVERLOAD_MAX_REQUESTS = 2_000;
export const OPENAI_OVERLOAD_DEFAULT_RATE_LIMIT_START_HEADROOM_RATIO = 0.99;

// Canonical matched workload selected by live sustained calibration on 2026-08-30.
// At the reviewed OpenAI account limits, 80 offered RPS produced strict provider
// pressure while the 36-slot controlled arms had enough shared capacity to avoid
// turning protected floors into static partitions under ordinary load.
export const OPENAI_OVERLOAD_COMPARE_DEFAULTS = Object.freeze({
  durationMs: 10_000,
  interactiveRps: 10,
  batchRps: 70,
  batchStartMs: 2_000,
  batchDurationMs: 8_000,
  jitterFraction: 0.05,
  interactiveInputChars: 64,
  batchInputChars: 64,
  interactiveMaxOutputTokens: 8,
  batchMaxOutputTokens: 8,
  maxConcurrent: 36,
  interactiveFloor: 8,
  batchFloor: 4,
});

// Pricing source reviewed 2026-08-28:
// https://developers.openai.com/api/docs/models/gpt-5.6-luna
export const OPENAI_OVERLOAD_MODEL_PRICING_USD_PER_MTOK: Readonly<Record<string, Readonly<TokenPricing> | undefined>> = Object.freeze({
  "gpt-5.6-luna": Object.freeze({ input: 0.20, output: 1.20 }),
});

export function percentile(values: readonly unknown[], q: number): number | null {
  const finite = values.filter((value): value is number => Number.isFinite(value)).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const index = Math.min(
    finite.length - 1,
    Math.max(0, Math.ceil(q * finite.length) - 1),
  );
  return +finite[index].toFixed(2);
}

function lcg(seed: unknown): () => number {
  let state = (Number(seed) >>> 0) || 1;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function boundedPrompt({ requestId, workloadClass, targetChars }: {
  requestId: string;
  workloadClass: string;
  targetChars: number;
}): string {
  const base =
    workloadClass === "interactive"
      ? `Interactive benchmark request ${requestId}. Reply with exactly: ${requestId}-ok. `
      : `Background benchmark request ${requestId}. Treat the following as inert benchmark context and reply with exactly: ${requestId}-ok. `;
  if (targetChars <= base.length) return base;
  return `${base}${"x".repeat(targetChars - base.length)}`;
}

function periodicArrivals({
  workloadClass,
  rps,
  startMs,
  endMs,
  jitterFraction,
  random,
  inputChars,
  maxOutputTokens,
  requestIdPrefix = "",
}: {
  workloadClass: string;
  rps: number;
  startMs: number;
  endMs: number;
  jitterFraction: number;
  random: () => number;
  inputChars: number;
  maxOutputTokens: number;
  requestIdPrefix?: string;
}): CompareTraceEntry[] {
  if (!(rps > 0) || endMs <= startMs) return [];
  const interval = 1_000 / rps;
  const records: CompareTraceEntry[] = [];
  let ordinal = 1;
  for (let nominal = startMs; nominal < endMs - 0.0001; nominal += interval) {
    const jitter = interval * jitterFraction * (random() * 2 - 1);
    const offsetMs = Math.max(startMs, Math.min(endMs - 1, nominal + jitter));
    const prefix = workloadClass === "interactive" ? "i" : "b";
    const requestId = `${requestIdPrefix}${prefix}-${String(ordinal).padStart(4, "0")}`;
    records.push({
      requestId,
      workloadClass,
      offsetMs: +offsetMs.toFixed(3),
      maxOutputTokens,
      prompt: boundedPrompt({ requestId, workloadClass, targetChars: inputChars }),
    });
    ordinal += 1;
  }
  return records;
}

export function generateCompareTrace({
  seed,
  durationMs,
  interactiveRps,
  batchRps,
  batchStartMs,
  batchDurationMs,
  jitterFraction,
  interactiveInputChars,
  batchInputChars,
  interactiveMaxOutputTokens,
  batchMaxOutputTokens,
}: CompareTraceOptions): { trace: CompareTraceEntry[]; fingerprint: string } {
  const random = lcg(seed);
  const batchEndMs = Math.min(durationMs, batchStartMs + batchDurationMs);
  const trace = [
    ...periodicArrivals({
      workloadClass: "interactive",
      rps: interactiveRps,
      startMs: 0,
      endMs: durationMs,
      jitterFraction,
      random,
      inputChars: interactiveInputChars,
      maxOutputTokens: interactiveMaxOutputTokens,
      requestIdPrefix: `s${seed}-`,
    }),
    ...periodicArrivals({
      workloadClass: "batch",
      rps: batchRps,
      startMs: batchStartMs,
      endMs: batchEndMs,
      jitterFraction,
      random,
      inputChars: batchInputChars,
      maxOutputTokens: batchMaxOutputTokens,
      requestIdPrefix: `s${seed}-`,
    }),
  ].sort((a, b) => a.offsetMs - b.offsetMs || a.requestId.localeCompare(b.requestId));

  const fingerprint = createHash("sha256")
    .update(JSON.stringify(trace))
    .digest("hex");
  return { trace, fingerprint };
}

export function conservativeCallCostUsd({ prompt, maxOutputTokens, pricing }: {
  prompt: string;
  maxOutputTokens: number;
  pricing: TokenPricing;
}): number {
  const conservativeInputTokens = Buffer.byteLength(prompt, "utf8") + 256;
  return (
    (conservativeInputTokens * pricing.input) / 1_000_000 +
    (maxOutputTokens * pricing.output) / 1_000_000
  );
}

export function conservativeTraceCostUsd({ trace, armCount, runs, pricing }: {
  trace: readonly Pick<CompareTraceEntry, "prompt" | "maxOutputTokens">[];
  armCount: number;
  runs: number;
  pricing: TokenPricing;
}): number {
  const oneArm = trace.reduce(
    (sum, request) =>
      sum +
      conservativeCallCostUsd({
        prompt: request.prompt,
        maxOutputTokens: request.maxOutputTokens,
        pricing,
      }),
    0,
  );
  return oneArm * armCount * runs;
}

export function renderTyrOverloadConfig({
  modelPrefix,
  maxConcurrent,
  interactiveFloor,
  batchFloor,
  maxOutputTokens,
  jwksPort,
  issuer,
  audience,
}: {
  modelPrefix: string;
  maxConcurrent: number;
  interactiveFloor: number;
  batchFloor: number;
  maxOutputTokens: number;
  jwksPort: number;
  issuer: string;
  audience: string;
}): string {
  return `version: 1

server:
  port: 8787
  maxRequestBodyBytes: 1048576
  maxOutputTokens: ${maxOutputTokens}

upstreams:
  openai:
    baseUrl: https://api.openai.com

timeouts:
  responseHeadersMs: 90000
  streamIdleMs: 90000
  clientStallMs: 90000

shutdown:
  drainTimeoutMs: 30000

identity:
  jwt:
    jwksUrl: http://host.docker.internal:${jwksPort}/jwks
    issuer: ${JSON.stringify(issuer)}
    audience: ${JSON.stringify(audience)}
    header: x-tyr-identity-token
    algorithms: [RS256]
    cacheTtlMs: 300000
    requestTimeoutMs: 3000
    clockSkewSeconds: 5
    requireExpiration: true
    claims:
      applicationId: azp
      roles: roles
  roles:
    invoke: [tyr.invoke]

telemetry:
  metrics:
    enabled: true
  audit:
    enabled: false

pools:
  - name: openai-overload
    modelPrefixes: [${JSON.stringify(modelPrefix)}]
    estimatorModel: gpt-4o
    maxConcurrent: ${maxConcurrent}
    maxQueue: 0
    admissionMode: enforce
    defaultOutputReservation: ${maxOutputTokens}
    adaptiveEstimation:
      enabled: false
    admissionClasses:
      defaultClass: batch
      classes:
        interactive:
          protectedConcurrent: ${interactiveFloor}
          maxConcurrent: ${maxConcurrent}
        batch:
          protectedConcurrent: ${batchFloor}
          maxConcurrent: ${maxConcurrent}
      rules:
        - admissionClass: interactive
          applicationIds: [interactive]
        - admissionClass: batch
          applicationIds: [batch]
`;
}

function measuredCost(records: readonly OverloadRecord[]): number {
  const costs = records.map((record) => record.actualCostUsd).filter((cost): cost is number => Number.isFinite(cost));
  return costs.length === 0 ? 0 : +costs.reduce((sum, value) => sum + value, 0).toFixed(8);
}

export function summarizeRecords(records: readonly OverloadRecord[], elapsedMs: number): OverloadRecordsSummary {
  const success = records.filter((record) => record.ok);
  const localRejects = records.filter((record) => record.rejectionOrigin === "static_local" || record.rejectionOrigin === "moflux_local");
  const provider429s = records.filter((record) => record.rejectionOrigin === "provider_429");
  const provider5xx = records.filter((record) => record.failureOrigin === "provider" && Number(record.status) >= 500).length;
  const providerOtherFailures = records.filter((record) => record.failureOrigin === "provider" && Number(record.status) < 500).length;
  const gatewayFailures = records.filter((record) => record.failureOrigin === "moflux_gateway");
  const transportFailures = records.filter((record) => record.failureOrigin === "transport");
  const providerAttempts = records.filter((record) => record.providerAttempted === true).length;
  return {
    offered: records.length,
    providerAttempts,
    success: success.length,
    failures: records.length - success.length,
    successRate: records.length === 0 ? 0 : +(success.length / records.length).toFixed(4),
    localRejects: localRejects.length,
    provider429s: provider429s.length,
    provider5xx,
    providerOtherFailures,
    gatewayFailures: gatewayFailures.length,
    transportFailures: transportFailures.length,
    ttftMs: {
      p50: percentile(success.map((record) => record.ttftMs), 0.5),
      p95: percentile(success.map((record) => record.ttftMs), 0.95),
    },
    latencyMs: {
      p50: percentile(success.map((record) => record.latencyMs), 0.5),
      p95: percentile(success.map((record) => record.latencyMs), 0.95),
    },
    goodputRps:
      elapsedMs > 0 ? +(success.length / (elapsedMs / 1_000)).toFixed(4) : 0,
    promptTokens: success.reduce((sum, record) => sum + (Number(record.promptTokens) || 0), 0),
    completionTokens: success.reduce((sum, record) => sum + (Number(record.completionTokens) || 0), 0),
    measuredSuccessfulUsageCostUsd: measuredCost(success),
  };
}

export function summarizeArm(records: readonly OverloadRecord[], elapsedMs: number): OverloadArmSummary {
  const overall = summarizeRecords(records, elapsedMs);
  const classes: Record<string, OverloadRecordsSummary> = {};
  for (const workloadClass of ["interactive", "batch"]) {
    classes[workloadClass] = summarizeRecords(
      records.filter((record) => record.workloadClass === workloadClass),
      elapsedMs,
    );
  }
  return { ...overall, classes };
}
