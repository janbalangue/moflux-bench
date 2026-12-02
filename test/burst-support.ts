/**
 * Shared builder for the burst-recovery unit tests: everything one valid trial
 * leaves behind, for either variant and any protocol.
 */
import { waitForBurstHostReady } from "../demo/burst-host-preflight-lib.ts";
import { burstTrace, burstWorkload, BURST_PROTOCOL } from "../demo/burst-recovery-lib.ts";
import type { BurstSample, BurstTrialInput } from "../demo/burst-recovery-lib.ts";
import type { BurstPreflightEvidence } from "../demo/burst-v4-analysis-lib.ts";
import type { ManagedClassSample } from "../types/arm-telemetry.ts";
import type { BackendEvent } from "../types/backend-event.ts";
import type { ClockProbeRow } from "../types/burst-timing.ts";
import type { AttemptSample, BurstSetupResult, ClockSample, LoadSummary } from "../types/summary.ts";

/** When the trial's load generator started. */
export const EPOCH = 1_800_000_000_000;

// A recorded host preflight: ten quiet seconds of normal pressure, swap-outs flat.
let preflightClock = 0;
const hostPreflight = await waitForBurstHostReady({ now: () => preflightClock,
  sleep: async (ms) => { preflightClock += ms; },
  readPressure: async () => ({ memory: { pressure: "normal" }, vm: { swapouts: 10, pageSizeBytes: 16_384 } }) });

/** Paired host readings at the 250 ms capture cadence. */
function clockRows(fromMs: number, toMs: number): ClockSample[] {
  const rows = [];
  for (let t = fromMs; t <= toMs; t += 250) rows.push({ epochMs: EPOCH + t, monotonicMs: 5_000_000 + t, readSpanMs: 0.01 });
  return rows;
}

/** Container probes at the same cadence, each answered within two milliseconds. */
function probeRows(fromMs: number, toMs: number): ClockProbeRow[] {
  const rows = [];
  for (let t = fromMs; t <= toMs; t += 250) rows.push({ sampleId: rows.length + 1,
    hostSentEpochMs: EPOCH + t, hostSentMonotonicMs: 5_000_000 + t, hostSentReadSpanMs: 0.01,
    hostReceivedEpochMs: EPOCH + t + 2, hostReceivedMonotonicMs: 5_000_002 + t, hostReceivedReadSpanMs: 0.01,
    remoteEpochMs: EPOCH + t + 2, remoteMonotonicMs: 300_000 + t, remoteReadSpanMs: 0.02 });
  return rows;
}

/** One admission as Tyr's provenance ring records it. */
export interface AdmissionRecord {
  sequence: number;
  admissionId: string | null | undefined;
  admittedAt: string;
  admissionClass: string;
  resources: { borrowedConcurrency: boolean };
  grant: { grantId: string };
  limits: { admissionClasses: { batch: { protectedConcurrent: number } } };
}

/** A sample's provenance ring. */
export interface ProvenanceRing {
  capacity: number;
  nextSequence: number;
  dropped: number;
  captureFailures: number;
  retained: number;
  events: AdmissionRecord[];
}

/** One admission class of a fixture sample. Its limits are always there. */
type FixtureClass = ManagedClassSample & { limits: { protectedConcurrent: number } };

/** One sample of a fixture: every part the sampler records is there. */
export type FixtureSample = BurstSample & {
  sampleStartedAtMs: number;
  observedAt: string;
  clockErrorMs: number;
  admissionProvenance: ProvenanceRing;
  classes: { batch: FixtureClass; interactive: FixtureClass };
};

/** One request class of a fixture's load summary. */
interface FixtureClassSummary {
  serverError: number;
  transportError: number;
  requestError: number;
  upstreamReject: number;
  localRejectGrantUnavailable: Record<string, number> | null;
  attemptSamples: AttemptSample[];
}

/** A trial whose parts are all present, so a test can change any of them. */
export type BurstFixture = Omit<BurstTrialInput, "loadgen" | "managed" | "backendEvents" | "armSummary" | "protocol"> & {
  protocol: string;
  loadgen: Omit<NonNullable<BurstTrialInput["loadgen"]>, "classes" | "burstSetup"> & {
    classes: Record<"interactive" | "batch", FixtureClassSummary>;
    /** The whole checkpoint, as the load generator writes it. The analysis reads its status and observations. */
    burstSetup?: LoadSummary["burstSetup"];
  };
  managed: Omit<NonNullable<BurstTrialInput["managed"]>, "samples" | "errors"> & { samples: FixtureSample[]; errors: unknown[] };
  backendEvents: BackendEvent[];
  armSummary: NonNullable<BurstTrialInput["armSummary"]>;
};

/**
 * A valid trial. Setup requests 2 and 3 borrow and stream until six seconds
 * after the return (sixteen in the long variant), the second request of the
 * burst is refused for concurrency, and every other request completes in 200 ms.
 */
export function burstFixture(variant = "short", seed = 1, protocol: string = BURST_PROTOCOL): BurstFixture {
  const trace = burstTrace(seed, variant, protocol);
  const borrowEndsAtMs = 66_000 + (variant === "long" ? 10_000 : 0);
  const attempts = trace.entries.map((entry, i): AttemptSample => {
    const rejected = entry.id === "interactive-burst-2";
    const end = entry.id.startsWith("batch-setup-") ? borrowEndsAtMs : entry.arrivalMs + 200;
    return { requestId: `moflux-bench-${entry.id}-a1`, admissionId: rejected ? null : `admission-${i}`,
      sentAtMs: entry.arrivalMs, sentAtEpochMs: EPOCH + entry.arrivalMs,
      firstTokenAtMs: rejected ? null : entry.arrivalMs + 100,
      firstTokenAtEpochMs: rejected ? null : EPOCH + entry.arrivalMs + 100,
      endedAtMs: end, endedAtEpochMs: EPOCH + end, httpStatus: rejected ? 429 : 200,
      outcome: rejected ? "failed" : "completed", outputTokensReported: true,
      outputTokens: entry.maxTokens ?? (entry.class === "interactive" ? 16 : 64),
      admissionReason: rejected ? "concurrency_limit" : null };
  });
  const events = attempts.filter((a) => a.admissionId).map((a, sequence): AdmissionRecord => ({
    sequence, admissionId: a.admissionId, admittedAt: new Date(a.sentAtEpochMs).toISOString(),
    admissionClass: a.requestId.includes("batch-") ? "batch" : "interactive",
    resources: { borrowedConcurrency: /batch-setup-[23]/u.test(a.requestId) }, grant: { grantId: "grant" },
    limits: { admissionClasses: { batch: { protectedConcurrent: 1 } } } }));
  const resumeMs = burstWorkload(protocol).interactiveResumeDurationMs;
  const samples: FixtureSample[] = [];
  for (let offsetMs = 0; offsetMs <= 60_500 + resumeMs; offsetMs += 250) {
    const retained = events.filter((e) => Date.parse(e.admittedAt) <= EPOCH + offsetMs);
    const borrowing = offsetMs < borrowEndsAtMs;
    samples.push({ offsetMs, sampleStartedAtMs: offsetMs - 1, observedAt: new Date(EPOCH + offsetMs).toISOString(), clockErrorMs: 0,
      admissionProvenance: { capacity: 512, nextSequence: retained.length, dropped: 0, captureFailures: 0, retained: retained.length, events: retained },
      pool: { maxConcurrent: 4, grant: { grantId: "grant" } },
      classes: { batch: { inFlight: offsetMs >= 42_000 && borrowing ? 3 : 0, borrowedConcurrent: borrowing ? 2 : 0, limits: { protectedConcurrent: 1 } },
        interactive: { inFlight: 0, limits: { protectedConcurrent: offsetMs >= 60_750 ? 3 : 1 },
          demandState: offsetMs >= 60_250 ? "demanding" : "idle" } } });
  }
  const v4 = protocol === "burst-recovery-v4";
  const endMs = 61_000 + resumeMs;
  const row = (event: string, offset: number, fields: Partial<BackendEvent> = {}): BackendEvent => ({ event, atEpochMs: EPOCH + offset,
    monotonicMs: 7_000_000 + offset, clockErrorMs: 0, ...(v4 ? { clockReadSpanMs: 0.01 } : {}), ...fields });
  const observed = [];
  for (let offset = 59_900; offset <= 60_100 + resumeMs; offset += 100) observed.push(row("pressure", offset,
    { runningRequestIds: offset < borrowEndsAtMs ? [1, 2, 3].map((i) => `moflux-bench-batch-setup-${i}-a1`) : [], waitingRequestIds: [] }));
  // V4's scheduler probe also emits an idle heartbeat; rows stay in capture order.
  if (v4) for (let offset = -500; offset <= endMs; offset += 250) observed.push(row("clock", offset + 1));
  observed.sort((a, b) => a.atEpochMs - b.atEpochMs);
  const preflight: BurstPreflightEvidence = { schemaVersion: 1, host: hostPreflight, clock: { requiredDurationMs: 180_000, durationMs: 180_005,
    clockSamples: clockRows(-400_000, -220_000), errors: [],
    clockAlignment: { tyr: probeRows(-400_000, -220_000), latchflo: probeRows(-400_000, -220_000) } } };
  const classSummary = (cls: string): FixtureClassSummary => ({ serverError: 0, transportError: 0, requestError: 0, upstreamReject: 0,
    localRejectGrantUnavailable: {}, attemptSamples: attempts.filter((a) => a.requestId.includes(`-${cls}-`)) });
  return { seed, variant, protocol, trace, arm: { pool: "test-pool", port: 8104 },
    ...(v4 ? { preflight: structuredClone(preflight) } : {}),
    loadgen: { trace: { hash: trace.hash }, generatorSaturated: 0, backendClockErrorMs: 0, startedAtEpochMs: EPOCH,
      ...(v4 ? { clockSamples: clockRows(0, endMs), burstSetup: { schemaVersion: 1, status: "ready", reasons: [],
        decidedAtMs: 41_910, decidedAtEpochMs: EPOCH + 41_910, setupSentAtEpochMs: EPOCH + 42_000, primeEndedAtEpochMs: EPOCH + 41_200, observation: null,
        observations: [41_100, 41_500, 41_900].map((at) => ({ atMs: at, requestedAtEpochMs: EPOCH + at,
          sampleStartedAtEpochMs: EPOCH + at + 2, observedAtEpochMs: EPOCH + at + 8, receivedAtEpochMs: EPOCH + at + 10,
          batchInFlight: at < 41_200 ? 1 : 0, batchProtectedConcurrent: 1 })) } } : {}),
      classes: { interactive: classSummary("interactive"), batch: classSummary("batch") } },
    managed: { samples, errors: [], ...(v4 ? { burstTiming: { clockSamples: clockRows(-500, endMs), errors: [], setupReports: [],
      clockAlignment: { tyr: probeRows(-500, endMs), latchflo: probeRows(-500, endMs) } } } : {}) },
    backendEvents: [row("installed", -600_000, { schemaVersion: v4 ? 4 : 3, schedulerSourceSha256: "source" }), ...observed],
    armSummary: { runtimeIdentity: { schedulingPolicy: "priority" },
      vllm: { cacheConfig: { numGpuBlocks: 320, blockSize: 16 }, missingRequiredMetrics: [], scrapeErrors: [] },
      hostProcess: { sampleCount: 1, errors: [] }, hostPressure: { sampleCount: 1, errors: [], pressureSamples: { critical: 0 }, swapoutMiBDuringArm: 0 } } };
}

/** A copy of `fixture` after `change` has been applied to it. */
export function changed(fixture: BurstFixture, change: (trial: BurstFixture) => void): BurstFixture {
  const copy = structuredClone(fixture);
  change(copy);
  return copy;
}

/** The attempt of one planned request, by the trace entry's id. */
export function attemptOf(trial: BurstFixture, entryId: string): AttemptSample {
  const requestId = `moflux-bench-${entryId}-a1`;
  const attempt = [...trial.loadgen.classes.interactive.attemptSamples, ...trial.loadgen.classes.batch.attemptSamples]
    .find((candidate) => candidate.requestId === requestId);
  if (!attempt) throw new Error(`the fixture has no attempt for ${entryId}`);
  return attempt;
}

/** Tyr's record of one request's admission. Every sample that retains it holds this same object. */
export function recordOf(trial: BurstFixture, entryId: string): AdmissionRecord {
  const { admissionId } = attemptOf(trial, entryId);
  const record = trial.managed.samples[trial.managed.samples.length - 1].admissionProvenance.events.find((event) => event.admissionId === admissionId);
  if (!record) throw new Error(`the fixture has no admission record for ${entryId}`);
  return record;
}

/** The sample taken at one offset into the run. */
export function sampleAt(trial: BurstFixture, offsetMs: number): FixtureSample {
  const sample = trial.managed.samples.find((candidate) => candidate.offsetMs === offsetMs);
  if (!sample) throw new Error(`the fixture has no sample at ${offsetMs} ms`);
  return sample;
}

/** The load generator's setup checkpoint of a burst-recovery-v4 fixture. */
export function checkpointOf(trial: BurstFixture): BurstSetupResult {
  const checkpoint = trial.loadgen.burstSetup;
  if (!checkpoint || !("decidedAtMs" in checkpoint)) throw new Error("the fixture has no setup checkpoint");
  return checkpoint;
}

/** The names of the gates a trial fails, in the order they are judged. */
export const failedGates = (analysis: { gates: readonly { name: string; passed: boolean }[] }): string[] =>
  analysis.gates.filter((gate) => !gate.passed).map((gate) => gate.name);

/** What one gate observed. */
export function observedBy(analysis: { gates: readonly { name: string; observed: unknown }[] }, name: string): unknown {
  const gate = analysis.gates.find((candidate) => candidate.name === name);
  if (!gate) throw new Error(`the analysis has no ${name} gate`);
  return gate.observed;
}
