/**
 * What a burst-recovery-v4 run records about its clocks: the host's own paired
 * readings, each container's answers to the clock probe, and what stopped a
 * capture. `demo/burst-clock-probe.ts` produces the probe rows,
 * `demo/burst-runtime-lib.ts` collects them, and
 * `demo/burst-v4-analysis-lib.ts` judges them once they are read back.
 */

import type { ClockSample } from "./summary.ts";

/** Why a probe gave no reading. */
export type ClockProbeError =
  | "aborted"
  | "spawn_error"
  | "process_exited"
  | "stopped"
  | "write_error"
  | "invalid_response"
  | "timeout";

/**
 * One request to a container's clock and what came back: a remote wall read
 * between the host's readings at send and at receipt. A failed request keeps
 * its host readings, carries no remote ones and says why.
 */
export interface ClockProbeRow {
  sampleId: number;
  hostSentEpochMs: number;
  hostSentMonotonicMs: number;
  hostSentReadSpanMs: number;
  hostReceivedEpochMs: number;
  hostReceivedMonotonicMs: number;
  hostReceivedReadSpanMs: number;
  remoteEpochMs: number | null;
  remoteMonotonicMs: number | null;
  remoteReadSpanMs: number | null;
  error?: ClockProbeError;
}

/** One capture: the host's readings, each container's probe rows by name, and what went wrong. */
export interface BurstClockCapture {
  clockSamples: ClockSample[];
  clockAlignment: Record<string, ClockProbeRow[]>;
  /** Empty for a capture that ran to its end. */
  errors: string[];
}

/** The clock preflight: a capture, how long it was asked to last and how long it did. */
export type BurstClockPreflight = BurstClockCapture & {
  requiredDurationMs: number;
  durationMs: number;
};

/** The load generator's setup checkpoint verdict, as the runner received it. */
export interface BurstSetupReport {
  receivedAtEpochMs: number;
  status: "ready" | "missed";
  reasons: string[];
}

/** The measured trace's capture, saved as a managed arm's `burstTiming`. */
export type BurstTiming = BurstClockCapture & {
  setupReports: BurstSetupReport[];
};
