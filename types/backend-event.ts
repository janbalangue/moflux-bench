/**
 * One line of the engine observer's event log, written by the scheduler probe
 * in demo/backend-probe/sitecustomize.py.
 *
 * Every event carries when it was observed. The other fields depend on the
 * kind of event, so they are optional here and a reader checks the ones it
 * needs.
 */
export interface BackendEvent {
  /** "installed", "enqueued", "pressure", "first_scheduled" or "clock". */
  event: string;
  /** The wall-clock time of the observation. */
  atEpochMs: number;
  /** Wall-clock slew since the probe was installed. The probe always writes it. A row that lost it is reported by its reader, not assumed away. */
  clockErrorMs?: number | null;
  monotonicMs?: number;
  /** How long the bracketing clock reads took. Recorded from schema 4. */
  clockReadSpanMs?: number;
  pid?: number;
  /** On "installed". */
  schemaVersion?: number;
  clockBasis?: string;
  schedulerSourceSha256?: string;
  /** On "enqueued" and "first_scheduled": the benchmark's request id. */
  requestId?: string;
  /** On "first_scheduled". */
  scheduledTokens?: number;
  /** On "pressure" and "first_scheduled": the share of the KV cache in use, from 0 to 1. */
  kvUsage?: number;
  /** On "pressure": how many requests the scheduler is running and holding back. */
  running?: number;
  waiting?: number;
  /** On "pressure" in a burst-recovery run: which benchmark requests those are. */
  runningRequestIds?: string[];
  waitingRequestIds?: string[];
}

/**
 * A row read back from a file before any of it has been checked: each field
 * may be missing or hold something else. A reader that takes rows this way
 * checks every value where it uses it.
 */
export type Unchecked<Row> = { [Field in keyof Row]?: unknown };
