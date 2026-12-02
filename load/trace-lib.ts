import { createHash } from "node:crypto";
import type {
  InteractiveWindow,
  RequestClass,
  RequestTrace,
  SizeBounds,
  SizeDistribution,
  SizeRange,
  TraceBody,
  TraceConfig,
  TraceEntry,
  TraceVersion,
  TraceWorkload,
} from "../types/trace.ts";

/** A uniform random stream over [0, 1). */
type Rand = () => number;

function mulberry32(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function streamSeed(seed: number, label: string): number {
  const digest = createHash("sha256").update(`${seed}:${label}`).digest();
  return digest.readUInt32BE(0);
}

/**
 * Standard normal via Box-Muller, from a uniform stream.
 */
function standardNormal(rand: Rand): number {
  let u1 = rand();
  while (u1 === 0) u1 = rand();
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Lognormal draw with the given median, clamped to [min, max].
 *
 * Real LLM traffic within one class varies by one to two orders of magnitude:
 * a chat turn is 200 tokens or 20,000 depending on context length, retrieved
 * documents, and conversation history. A benchmark where every request in a
 * class is the same size cannot distinguish token-aware admission from a plain
 * concurrency semaphore, because with a fixed size those two policies are the
 * same algorithm.
 *
 * The clamp is not cosmetic. A request whose reservation exceeds the smallest
 * per-replica grant can never be admitted anywhere, which reproduces the
 * stranded-capacity failure through the workload instead of the configuration.
 * Bounding the tail keeps every drawn request admittable by construction.
 */
function lognormal(
  rand: Rand,
  { median, sigma, min, max }: SizeRange & { sigma: number | undefined },
): number {
  // A lognormal configuration that names no sigma has always drawn NaN here,
  // and validateTrace then rejects the size as outside the admittable range.
  const value = median * Math.exp((sigma ?? Number.NaN) * standardNormal(rand));
  return Math.round(Math.min(max, Math.max(min, value)));
}

function gapMs(rand: Rand, rps: number): number {
  return (-Math.log(1 - rand()) / rps) * 1000;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function sizeDistribution(config: Pick<TraceConfig, "sizeDistribution">): SizeDistribution {
  return config.sizeDistribution === "lognormal" ? "lognormal" : "uniform";
}

/**
 * The interactive class's arrival windows.
 *
 * A version-1 or version-2 trace has exactly one, spanning the whole run, which
 * is what `batchStartMs` alone can express: interactive traffic that is always
 * present and batch traffic that joins it.
 *
 * A contention benchmark needs the other shape. To lend an idle protected floor
 * a control plane must first observe one, so the workload has to contain a
 * window in which interactive demand is genuinely absent while batch traffic
 * runs — and then a window in which it returns. That is two interactive
 * windows, not one, and no arrangement of a single rate produces it.
 *
 * `interactiveResumeRps` is what selects the shape. When it is unset or zero
 * this returns the single historical window and every draw downstream is
 * unchanged, so a uniform version-1 trace still hashes exactly as it did.
 */
export function interactiveWindows(config: TraceConfig): InteractiveWindow[] {
  const startMs = Number(config.interactiveStartMs ?? 0);
  const durationMs = Number(
    config.interactiveDurationMs ?? Math.max(0, config.durationMs - startMs),
  );
  const windows: InteractiveWindow[] = [
    { label: "interactive", startMs, durationMs, rps: config.interactiveRps },
  ];
  if (Number(config.interactiveResumeRps ?? 0) > 0) {
    windows.push({
      label: "interactive-resume",
      startMs: Number(config.interactiveResumeStartMs ?? 0),
      durationMs: Number(config.interactiveResumeDurationMs ?? 0),
      rps: Number(config.interactiveResumeRps),
    });
  }
  return windows;
}

/** True when the configuration uses the multi-window interactive schedule. */
export function hasInteractiveResume(
  config: Pick<TraceConfig, "interactiveResumeRps"> | null | undefined,
): boolean {
  return Number(config?.interactiveResumeRps ?? 0) > 0;
}

/**
 * Trace format version for a configuration.
 *
 * 1 — uniform sizes, one interactive window.
 * 2 — per-request lognormal sizes.
 * 3 — a second interactive arrival window.
 *
 * Version 3 wins over 2 because it is the more recent addition and its
 * validator handles both; a version-3 trace may carry lognormal sizes.
 */
export function traceVersion(
  config: Pick<TraceConfig, "sizeDistribution" | "interactiveResumeRps">,
): TraceVersion {
  if (hasInteractiveResume(config)) return 3;
  return sizeDistribution(config) === "lognormal" ? 2 : 1;
}

/** Per-class size bounds, derived from the class median and the spread. */
export function sizeBounds(config: TraceConfig, cls: RequestClass): SizeBounds {
  const isBatch = cls === "batch";
  const medianChars = isBatch ? config.batchInputChars : config.interactiveInputChars;
  const medianTokens = isBatch ? config.batchMaxTokens : config.interactiveMaxTokens;
  const sigma = isBatch ? config.batchSizeSigma : config.interactiveSizeSigma;
  // A floor of one eighth and a ceiling of four times the median gives a 32x
  // spread within a class while keeping the largest request comfortably inside
  // a single pool grant.
  return {
    sigma,
    inputChars: { median: medianChars, min: Math.round(medianChars / 8), max: medianChars * 4 },
    maxTokens: { median: medianTokens, min: Math.round(medianTokens / 8), max: medianTokens * 4 },
  };
}

export function traceWorkload(config: TraceConfig): TraceWorkload {
  const distribution = sizeDistribution(config);
  const heterogeneous =
    distribution === "uniform"
      ? {}
      : {
          sizeDistribution: distribution,
          interactiveSizeSigma: config.interactiveSizeSigma,
          batchSizeSigma: config.batchSizeSigma,
        };
  // Emitted only for a version-3 configuration, so the recorded workload of a
  // version-1 or version-2 trace — and therefore its hash — is untouched.
  const phased = hasInteractiveResume(config)
    ? {
        interactiveStartMs: Number(config.interactiveStartMs ?? 0),
        interactiveDurationMs: Number(
          config.interactiveDurationMs ?? Math.max(0, config.durationMs - (config.interactiveStartMs ?? 0)),
        ),
        interactiveResumeStartMs: Number(config.interactiveResumeStartMs ?? 0),
        interactiveResumeDurationMs: Number(config.interactiveResumeDurationMs ?? 0),
        interactiveResumeRps: Number(config.interactiveResumeRps),
      }
    : {};
  return {
    durationMs: config.durationMs,
    seed: config.seed,
    interactiveRps: config.interactiveRps,
    interactiveInputChars: config.interactiveInputChars,
    interactiveMaxTokens: config.interactiveMaxTokens,
    batchStartMs: config.batchStartMs,
    batchDurationMs: config.batchDurationMs,
    batchRps: config.batchRps,
    batchInputChars: config.batchInputChars,
    batchMaxTokens: config.batchMaxTokens,
    maxAttempts: config.maxAttempts,
    backoffBaseMs: config.backoffBaseMs,
    ...heterogeneous,
    ...phased,
  };
}

/**
 * Arrivals for one class, or for one window of the interactive class.
 *
 * `window` is `null` for batch and for the historical single-window interactive
 * schedule; passing one selects a named window whose arrival stream and request
 * ids are derived from that name. Naming the stream is what keeps the addition
 * additive: the resume window draws from `interactive-resume:arrivals`, which
 * no earlier trace ever consumed, so not one existing draw shifts position.
 */
function classEntries(
  config: TraceConfig,
  cls: RequestClass,
  window: InteractiveWindow | null = null,
): TraceEntry[] {
  const isBatch = cls === "batch";
  const label = window?.label ?? cls;
  const startMs = window ? window.startMs : isBatch ? config.batchStartMs : 0;
  const durationMs = window
    ? window.durationMs
    : isBatch
      ? config.batchDurationMs
      : config.durationMs;
  const rps = window ? window.rps : isBatch ? config.batchRps : config.interactiveRps;
  const endMs = Math.min(config.durationMs, startMs + durationMs);
  if (!(rps > 0) || !(durationMs > 0) || startMs >= endMs) return [];

  // Non-null exactly when sizes are drawn per request.
  const bounds = sizeDistribution(config) === "lognormal" ? sizeBounds(config, cls) : null;
  const arrivalRand = mulberry32(streamSeed(config.seed, `${label}:arrivals`));
  let atMs = startMs;
  let index = 0;
  const entries: TraceEntry[] = [];
  while (true) {
    atMs += gapMs(arrivalRand, rps);
    if (atMs >= endMs) break;
    index += 1;
    const id = `${label}-${index}`;
    const requestRand = mulberry32(streamSeed(config.seed, id));
    const retryJitter: number[] = [];
    const targetSlots: number[] = [];
    const providerSeeds: number[] = [];
    for (let attempt = 0; attempt < config.maxAttempts; attempt += 1) {
      retryJitter.push(0.5 + requestRand());
      targetSlots.push(Math.floor(requestRand() * 0x100000000) >>> 0);
      providerSeeds.push(Math.floor(requestRand() * 0x7fffffff));
    }
    const entry: TraceEntry = {
      id,
      class: cls,
      arrivalMs: roundMs(atMs),
      retryJitter,
      targetSlots,
      providerSeeds,
    };
    if (bounds) {
      // A separate named stream, so adding sizes does not shift the existing
      // arrival, retry, target, or provider draws by a single value. That is
      // what lets a uniform trace stay hash-identical to version 1.
      const sizeRand = mulberry32(streamSeed(config.seed, `${id}:size`));
      entry.inputChars = lognormal(sizeRand, { ...bounds.inputChars, sigma: bounds.sigma });
      entry.maxTokens = lognormal(sizeRand, { ...bounds.maxTokens, sigma: bounds.sigma });
    }
    entries.push(entry);
  }
  return entries;
}

export function buildTrace(config: TraceConfig): RequestTrace {
  const workload = traceWorkload(config);
  const entries = [
    // Windows are passed explicitly rather than defaulted so the single-window
    // case still calls the historical code path with `window === null`.
    ...(hasInteractiveResume(config)
      ? interactiveWindows(config).flatMap((window) =>
          classEntries(config, "interactive", window),
        )
      : classEntries(config, "interactive")),
    ...classEntries(config, "batch"),
  ].sort((a, b) => a.arrivalMs - b.arrivalMs || a.class.localeCompare(b.class) || a.id.localeCompare(b.id));

  const trace: TraceBody = {
    // Version 2 carries per-request sizes and version 3 a second interactive
    // arrival window. A uniform single-window trace stays at version 1 and
    // hashes exactly as before, so results recorded against v1 remain
    // reproducible rather than merely archived.
    version: traceVersion(config),
    workload,
    planned: {
      interactive: entries.filter((entry) => entry.class === "interactive").length,
      batch: entries.filter((entry) => entry.class === "batch").length,
      total: entries.length,
    },
    entries,
  };
  return { ...trace, hash: traceHash(trace) };
}

/**
 * The hash of the four covered fields, in this order. It takes them untyped
 * because validateTrace has to hash a trace before it has checked its entries.
 */
function canonicalHash(version: unknown, workload: unknown, planned: unknown, entries: unknown): string {
  const canonical = { version, workload, planned, entries };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function traceHash(trace: TraceBody): string {
  return canonicalHash(trace.version, trace.workload, trace.planned, trace.entries);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRequestClass(value: unknown): value is RequestClass {
  return value === "interactive" || value === "batch";
}

function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => typeof item === "number");
}

/**
 * How each workload field is checked. The keys are tied to TraceWorkload, so a
 * field added to the type without a rule here fails the type check.
 */
const WORKLOAD_FIELDS: Record<keyof TraceWorkload, "number" | "optional number" | "lognormal marker"> = {
  durationMs: "number",
  seed: "number",
  interactiveRps: "number",
  interactiveInputChars: "number",
  interactiveMaxTokens: "number",
  batchStartMs: "number",
  batchDurationMs: "number",
  batchRps: "number",
  batchInputChars: "number",
  batchMaxTokens: "number",
  maxAttempts: "number",
  backoffBaseMs: "number",
  sizeDistribution: "lognormal marker",
  interactiveSizeSigma: "optional number",
  batchSizeSigma: "optional number",
  interactiveStartMs: "optional number",
  interactiveDurationMs: "optional number",
  interactiveResumeStartMs: "optional number",
  interactiveResumeDurationMs: "optional number",
  interactiveResumeRps: "optional number",
};

const PER_ATTEMPT_FIELDS = ["retryJitter", "targetSlots", "providerSeeds"];

function workloadShapeProblem(workload: unknown): string | null {
  if (!isRecord(workload)) return "workload is not an object";
  for (const [key, rule] of Object.entries(WORKLOAD_FIELDS)) {
    const value = workload[key];
    if (rule === "lognormal marker") {
      if (value !== undefined && value !== "lognormal") return `workload.${key} is not "lognormal"`;
    } else if (value === undefined) {
      if (rule === "number") return `workload.${key} is missing`;
    } else if (typeof value !== "number") {
      return `workload.${key} is not a number`;
    }
  }
  return null;
}

function entryShapeProblem(entry: unknown): string | null {
  if (!isRecord(entry)) return "is not an object";
  if (typeof entry.id !== "string") return "has no string id";
  if (!isRequestClass(entry.class)) return "has a class that is not interactive or batch";
  if (typeof entry.arrivalMs !== "number") return "has an arrivalMs that is not a number";
  for (const key of PER_ATTEMPT_FIELDS) {
    if (!isNumberArray(entry[key])) return `has a ${key} that is not an array of numbers`;
  }
  for (const key of ["inputChars", "maxTokens"]) {
    if (entry[key] !== undefined && typeof entry[key] !== "number") {
      return `has a non-numeric ${key}`;
    }
  }
  return null;
}

/**
 * Why a value does not have the shape of a request trace, or null when it does.
 *
 * This is the run-time counterpart of the RequestTrace type: every field the
 * type declares is present with the right type. It says nothing about whether
 * the trace matches a configuration or its own hash; validateTrace checks that.
 */
export function traceShapeProblem(value: unknown): string | null {
  if (!isRecord(value)) return "the trace is not an object";
  if (value.version !== 1 && value.version !== 2 && value.version !== 3) {
    return "version is not 1, 2 or 3";
  }
  const workloadProblem = workloadShapeProblem(value.workload);
  if (workloadProblem) return workloadProblem;
  const planned = value.planned;
  if (!isRecord(planned)) return "planned is not an object";
  for (const key of ["interactive", "batch", "total"]) {
    if (typeof planned[key] !== "number") return `planned.${key} is not a number`;
  }
  if (!Array.isArray(value.entries)) return "entries is not an array";
  const entries: unknown[] = value.entries;
  for (const [index, entry] of entries.entries()) {
    const problem = entryShapeProblem(entry);
    if (problem) return `entries[${index}] ${problem}`;
  }
  if (typeof value.hash !== "string") return "hash is not a string";
  if (value.availabilityProtocol !== undefined && typeof value.availabilityProtocol !== "string") {
    return "availabilityProtocol is not a string";
  }
  return null;
}

/** True when a value has the shape of a request trace. */
export function isRequestTrace(value: unknown): value is RequestTrace {
  return traceShapeProblem(value) === null;
}

/**
 * Checks a trace against a configuration and returns it with its hash.
 *
 * The trace is `unknown` because it is usually the parsed contents of a
 * `--trace-file`. The checks run in their historical order with their
 * historical messages. The shape check at the end is newer: it is what makes
 * the returned value a RequestTrace in fact and not only by declaration, and
 * it can only reject a trace that every earlier check has already accepted.
 */
export function validateTrace(trace: unknown, config: TraceConfig): RequestTrace {
  const expectedVersion = traceVersion(config);
  if (!isRecord(trace) || !Array.isArray(trace.entries)) {
    throw new Error("trace must be a benchmark trace with entries");
  }
  const entries: unknown[] = trace.entries;
  if (trace.version !== expectedVersion) {
    throw new Error(
      `trace is version ${trace.version} but this configuration expects version ${expectedVersion}; ` +
        "a uniform run cannot replay a heterogeneous trace, or the reverse",
    );
  }
  const expected = traceWorkload(config);
  if (JSON.stringify(trace.workload) !== JSON.stringify(expected)) {
    throw new Error("trace workload does not match the load-generator configuration");
  }
  const computed = canonicalHash(trace.version, trace.workload, trace.planned, entries);
  if (trace.hash !== undefined && trace.hash !== computed) {
    throw new Error(`trace hash mismatch: expected ${trace.hash}, computed ${computed}`);
  }
  for (const entry of entries) {
    if (!isRecord(entry)) throw new Error("trace contains an invalid request class");
    const cls = entry.class;
    if (!isRequestClass(cls)) throw new Error("trace contains an invalid request class");
    const arrivalMs = entry.arrivalMs;
    if (
      typeof arrivalMs !== "number" ||
      !Number.isFinite(arrivalMs) ||
      arrivalMs < 0 ||
      arrivalMs >= config.durationMs
    ) {
      throw new Error(`trace entry ${entry.id ?? "unknown"} has an invalid arrival time`);
    }
    for (const key of PER_ATTEMPT_FIELDS) {
      const values = entry[key];
      if (!Array.isArray(values) || values.length < config.maxAttempts) {
        throw new Error(`trace entry ${entry.id ?? "unknown"} is missing ${key}`);
      }
    }
    if (expectedVersion === 3 && cls === "interactive") {
      // Every interactive arrival has to fall inside a window the configuration
      // actually declares. Without this, a trace whose quiet window was filled
      // in by an edit would replay as an ordinary contended run and the
      // benchmark would report lending that the workload never made possible.
      const windows = interactiveWindows(config).filter((window) => window.rps > 0);
      const inSomeWindow = windows.some(
        (window) =>
          arrivalMs >= window.startMs &&
          arrivalMs < Math.min(config.durationMs, window.startMs + window.durationMs),
      );
      if (!inSomeWindow) {
        throw new Error(
          `trace entry ${entry.id ?? "unknown"} arrives at ${arrivalMs}ms, outside every ` +
            "configured interactive window",
        );
      }
    }
    if (expectedVersion === 2 || (expectedVersion === 3 && sizeDistribution(config) === "lognormal")) {
      const bounds = sizeBounds(config, cls);
      const sizeChecks: [string, SizeRange][] = [
        ["inputChars", bounds.inputChars],
        ["maxTokens", bounds.maxTokens],
      ];
      for (const [key, range] of sizeChecks) {
        const value = entry[key];
        if (typeof value !== "number" || !Number.isInteger(value) || value < range.min || value > range.max) {
          throw new Error(
            `trace entry ${entry.id ?? "unknown"} has ${key} ${value}, outside the admittable range [${range.min}, ${range.max}]`,
          );
        }
      }
    }
  }
  const validated = { ...trace, hash: computed };
  if (!isRequestTrace(validated)) {
    throw new Error(`trace is malformed: ${traceShapeProblem(validated)}`);
  }
  return validated;
}
