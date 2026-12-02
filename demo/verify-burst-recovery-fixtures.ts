/**
 * The trial that demo/verify-burst-recovery.ts analyzes and damages: everything
 * one valid burst-recovery trial leaves behind, for either variant and any
 * protocol. Its types have every part present, so that a check can change it.
 */
import type { HostPreflightRun } from "./burst-host-preflight-lib.ts";
import { BURST_PROTOCOL, burstTrace, burstWorkload } from "./burst-recovery-lib.ts";
import type { BurstSample, BurstTrialInput } from "./burst-recovery-lib.ts";
import type { ManagedClassSample } from "../types/arm-telemetry.ts";
import type { BackendEvent } from "../types/backend-event.ts";
import type { ClockProbeError, ClockProbeRow } from "../types/burst-timing.ts";
import type { AttemptSample, ClockSample, ReadinessObservation } from "../types/summary.ts";
import type { RequestTrace } from "../types/trace.ts";

/** One admission as Tyr's provenance ring records it. */
interface AdmissionRecord {
  sequence: number;
  admissionId: string | null | undefined;
  admittedAt: string;
  admissionClass: string;
  resources: { borrowedConcurrency: boolean };
  grant: { grantId: string };
  limits: { admissionClasses: { batch: { protectedConcurrent: number } } };
}

/** One admission class of a sample. Its limits are always there. */
type FixtureClass = ManagedClassSample & { limits: { protectedConcurrent: number } };

/** One sample of the managed arm: every part the sampler records is there. */
type FixtureSample = BurstSample & {
  sampleStartedAtMs: number;
  observedAt: string;
  clockErrorMs: number;
  admissionProvenance: { capacity: number; nextSequence: number; dropped: number; captureFailures: number; retained: number; events: AdmissionRecord[] };
  classes: { batch: FixtureClass; interactive: FixtureClass };
};

/** An attempt of the fixture. Every one ended, so a check can move its end. */
type FixtureAttempt = AttemptSample & { endedAtMs: number; endedAtEpochMs: number };

/** One request class of the fixture's load summary. */
interface FixtureClassSummary {
  serverError: number;
  transportError: number;
  requestError: number;
  upstreamReject: number;
  localRejectGrantUnavailable: Record<string, number>;
  attemptSamples: FixtureAttempt[];
}

/** A probe that was answered, as the fixture builds every one. */
type AnsweredProbe = ClockProbeRow & { remoteEpochMs: number; remoteMonotonicMs: number; remoteReadSpanMs: number };

/** Each container's probes. The checks shift Tyr's, and replace some of Latchflo's with lost ones. */
interface FixtureAlignment {
  tyr: AnsweredProbe[];
  latchflo: (AnsweredProbe | { sampleId: number; error: ClockProbeError })[];
}

/** Both preflights of a burst-recovery-v4 trial, as the runner saves them. */
interface FixturePreflight {
  schemaVersion: number;
  host: HostPreflightRun | null;
  clock: { requiredDurationMs: number; durationMs: number; clockSamples: ClockSample[]; errors: string[]; clockAlignment: FixtureAlignment };
}

/** The load generator's setup checkpoint, as the fixture reports it. */
interface FixtureCheckpoint {
  schemaVersion: number;
  status: "ready" | "missed";
  reasons: string[];
  observations: ReadinessObservation[];
}

/** The load generator's summary. A check damages one of its clock readings, so a reading's wall time may be lost. */
interface FixtureLoad {
  trace: { hash: string };
  generatorSaturated: number;
  backendClockErrorMs: number;
  startedAtEpochMs: number;
  clockSamples?: (Omit<ClockSample, "epochMs"> & { epochMs: number | null })[];
  burstSetup?: FixtureCheckpoint;
  classes: Record<string, FixtureClassSummary>;
}

/** The runner's clock capture of a burst-recovery-v4 trial. */
interface FixtureTiming {
  clockSamples: ClockSample[];
  errors: string[];
  setupReports: unknown[];
  clockAlignment: FixtureAlignment;
}

/** A trial of any protocol. The parts only burst-recovery-v4 records may be absent. */
export interface BurstFixture {
  seed: number;
  variant: string;
  protocol: string;
  trace: RequestTrace;
  arm: { pool: string; port: number };
  preflight?: FixturePreflight;
  loadgen: FixtureLoad;
  managed: { samples: FixtureSample[]; errors: unknown[]; burstTiming?: FixtureTiming };
  backendEvents: BackendEvent[];
  armSummary: NonNullable<BurstTrialInput["armSummary"]>;
}

/** A burst-recovery-v4 trial: its preflight, checkpoint and clock captures are there. */
export type V4Fixture = BurstFixture & {
  preflight: FixturePreflight;
  loadgen: { clockSamples: NonNullable<FixtureLoad["clockSamples"]>; burstSetup: FixtureCheckpoint };
  managed: { burstTiming: FixtureTiming };
};

/** Builds a trial. With no protocol named it is a trial of the current one, burst-recovery-v4. */
export interface FixtureBuilder {
  (variant?: string, seed?: number): V4Fixture;
  (variant: string, seed: number, protocol: string): BurstFixture;
}

/** What a search found. The fixture always holds what a check looks for in it. */
export function found<Item>(item: Item | null | undefined): Item {
  if (item === null || item === undefined) throw new TypeError("the fixture does not hold what the check looks for");
  return item;
}

// Paired host readings and container probes at the 250ms capture cadence.
const clockRows = (epoch: number, fromMs: number, toMs: number): ClockSample[] => {
  const rows = [];
  for (let t = fromMs; t <= toMs; t += 250) rows.push({ epochMs: epoch + t, monotonicMs: 5_000_000 + t, readSpanMs: 0.01 });
  return rows;
};
const probeRows = (epoch: number, fromMs: number, toMs: number): AnsweredProbe[] => {
  const rows = [];
  for (let t = fromMs; t <= toMs; t += 250) rows.push({ sampleId: rows.length + 1,
    hostSentEpochMs: epoch + t, hostSentMonotonicMs: 5_000_000 + t, hostSentReadSpanMs: 0.01,
    hostReceivedEpochMs: epoch + t + 2, hostReceivedMonotonicMs: 5_000_002 + t, hostReceivedReadSpanMs: 0.01,
    remoteEpochMs: epoch + t + 2, remoteMonotonicMs: 300_000 + t, remoteReadSpanMs: 0.02 });
  return rows;
};

/**
 * Returns the builder of a trial, given the host preflight a v4 trial carries.
 * Setup requests 2 and 3 borrow, the second request of the burst is refused,
 * and every other request completes in 200 ms.
 */
export function burstFixtures(hostPreflight: HostPreflightRun): FixtureBuilder {
  function fixture(variant?: string, seed?: number): V4Fixture;
  function fixture(variant: string, seed: number, protocol: string): BurstFixture;
  function fixture(variant = "short", seed = 1, protocol: string = BURST_PROTOCOL): BurstFixture {
    const trace = burstTrace(seed, variant, protocol), epoch = 1_800_000_000_000;
    const attempts = trace.entries.map((entry, i): FixtureAttempt => {
      const rejected = entry.id === "interactive-burst-2";
      const setup = entry.id.startsWith("batch-setup-");
      const end = setup ? 66_000 + (variant === "long" ? 10_000 : 0) : entry.arrivalMs + 200;
      return { requestId: `moflux-bench-${entry.id}-a1`, admissionId: rejected ? null : `admission-${i}`,
        sentAtMs: entry.arrivalMs, sentAtEpochMs: epoch + entry.arrivalMs,
        firstTokenAtMs: rejected ? null : entry.arrivalMs + 100,
        firstTokenAtEpochMs: rejected ? null : epoch + entry.arrivalMs + 100,
        endedAtMs: end, endedAtEpochMs: epoch + end, httpStatus: rejected ? 429 : 200,
        outcome: rejected ? "failed" : "completed", outputTokensReported: true,
        outputTokens: entry.maxTokens ?? (entry.class === "interactive" ? 16 : 64),
        admissionReason: rejected ? "concurrency_limit" : null };
    });
    const events = attempts.filter((a) => a.admissionId).map((a, sequence): AdmissionRecord => ({
      sequence, admissionId: a.admissionId, admittedAt: new Date(a.sentAtEpochMs).toISOString(),
      admissionClass: a.requestId.includes("batch-") ? "batch" : "interactive",
      resources: { borrowedConcurrency: /batch-setup-[23]/u.test(a.requestId) }, grant: { grantId: "grant" }, limits: { admissionClasses: { batch: { protectedConcurrent: 1 } } } }));
    const samples: FixtureSample[] = [];
    for (let offsetMs = 0; offsetMs <= 60_500 + burstWorkload(protocol).interactiveResumeDurationMs; offsetMs += 250) {
      const retained = events.filter((e) => Date.parse(e.admittedAt) <= epoch + offsetMs);
      const borrowing = offsetMs < 66_000 + (variant === "long" ? 10_000 : 0);
      samples.push({ offsetMs, sampleStartedAtMs: offsetMs - 1, observedAt: new Date(epoch + offsetMs).toISOString(), clockErrorMs: 0,
        admissionProvenance: { capacity: 512, nextSequence: retained.length, dropped: 0, captureFailures: 0, retained: retained.length, events: retained },
        pool: { maxConcurrent: 4, grant: { grantId: "grant" } },
        classes: { batch: { inFlight: offsetMs >= 42_000 && borrowing ? 3 : 0, borrowedConcurrent: borrowing ? 2 : 0, limits: { protectedConcurrent: 1 } },
          interactive: { inFlight: 0, limits: { protectedConcurrent: offsetMs >= 60_750 ? 3 : 1 },
            demandState: offsetMs >= 60_250 ? "demanding" : "idle" } } });
    }
    const v4 = protocol === "burst-recovery-v4";
    const endMs = 61_000 + burstWorkload(protocol).interactiveResumeDurationMs;
    const row = (event: string, offset: number, fields: Partial<BackendEvent> = {}): BackendEvent => ({ event, atEpochMs: epoch + offset, monotonicMs: 7_000_000 + offset,
      clockErrorMs: 0, ...(v4 ? { clockReadSpanMs: 0.01 } : {}), ...fields });
    const pressure: BackendEvent[] = [];
    for (let offset = 59_900; offset <= 60_100 + burstWorkload(protocol).interactiveResumeDurationMs; offset += 100) pressure.push(row("pressure", offset,
      { runningRequestIds: offset < 66_000 + (variant === "long" ? 10_000 : 0)
        ? [1, 2, 3].map((i) => `moflux-bench-batch-setup-${i}-a1`) : [], waitingRequestIds: [] }));
    // V4's scheduler probe also emits an idle heartbeat; rows stay in capture order.
    if (v4) for (let offset = -500; offset <= endMs; offset += 250) pressure.push(row("clock", offset + 1));
    pressure.sort((a, b) => a.atEpochMs - b.atEpochMs);
    return { seed, variant, protocol, trace, arm: { pool: "test-pool", port: 8104 },
      ...(v4 ? { preflight: { schemaVersion: 1, host: hostPreflight, clock: { requiredDurationMs: 180_000, durationMs: 180_005,
        clockSamples: clockRows(epoch, -400_000, -220_000), errors: [],
        clockAlignment: { tyr: probeRows(epoch, -400_000, -220_000), latchflo: probeRows(epoch, -400_000, -220_000) } } } } : {}),
      loadgen: { trace: { hash: trace.hash }, generatorSaturated: 0, backendClockErrorMs: 0, startedAtEpochMs: epoch,
        ...(v4 ? { clockSamples: clockRows(epoch, 0, endMs), burstSetup: { schemaVersion: 1, status: "ready", reasons: [],
          observations: [41_100, 41_500, 41_900].map((at) => ({ atMs: at, requestedAtEpochMs: epoch + at,
            sampleStartedAtEpochMs: epoch + at + 2, observedAtEpochMs: epoch + at + 8, receivedAtEpochMs: epoch + at + 10,
            batchInFlight: at < 41_200 ? 1 : 0, batchProtectedConcurrent: 1 })) } } : {}),
        classes: Object.fromEntries(["interactive", "batch"].map((c) => [c, { serverError: 0, transportError: 0, requestError: 0,
          upstreamReject: 0, localRejectGrantUnavailable: {}, attemptSamples: attempts.filter((a) => a.requestId.includes(`-${c}-`)) }])) },
      managed: { samples, errors: [], ...(v4 ? { burstTiming: { clockSamples: clockRows(epoch, -500, endMs), errors: [], setupReports: [],
        clockAlignment: { tyr: probeRows(epoch, -500, endMs), latchflo: probeRows(epoch, -500, endMs) } } } : {}) },
      backendEvents: [row("installed", -600_000, { schemaVersion: v4 ? 4 : 3, schedulerSourceSha256: "source" }), ...pressure],
      armSummary: { runtimeIdentity: { schedulingPolicy: "priority" },
        vllm: { cacheConfig: { numGpuBlocks: 320, blockSize: 16 }, missingRequiredMetrics: [], scrapeErrors: [] },
        hostProcess: { sampleCount: 1, errors: [] }, hostPressure: { sampleCount: 1, errors: [], pressureSamples: { critical: 0 }, swapoutMiBDuringArm: 0 } } };
  }
  return fixture;
}
