/**
 * Pure helpers for turning Tyr's stable admission-provenance.v1 rings
 * into benchmark evidence. A synchronous pre-load sample establishes the
 * per-replica next-sequence baseline, so later records are attributable to the
 * measured run without relying on wall-clock ordering across processes.
 */
import { dig, isRecord } from "../load/json-lib.ts";
import type { GrantLineageEntry } from "../types/grant-lineage.ts";

function finiteInteger(value: unknown): number | null {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

/** One record of a provenance ring, kept as Tyr sent it. */
export type ProvenanceRecord = Record<string, unknown>;

/** A ring's counters as numbers, or null where Tyr sent something else. */
interface RingEvidence {
  capacity: number | null;
  retained: number | null;
  dropped: number | null;
  captureFailures: number | null;
  nextSequence: number | null;
  events: unknown[];
}

function normalizedEvidence(pool: unknown): RingEvidence | null {
  const evidence = dig(pool, "admissionProvenance") ?? null;
  if (!isRecord(evidence)) return null;
  return {
    capacity: finiteInteger(evidence.capacity),
    retained: finiteInteger(evidence.retained),
    dropped: finiteInteger(evidence.dropped),
    captureFailures: finiteInteger(evidence.captureFailures),
    nextSequence: finiteInteger(evidence.nextSequence),
    events: Array.isArray(evidence.events) ? evidence.events : [],
  };
}

function counterDelta(current: number | null, baseline: number | null): number | null {
  if (current === null || baseline === null) return null;
  return Math.max(0, current - baseline);
}

/** One replica's stats in a sample: its port, and each pool's stats under the pool's name. */
export interface ProvenanceReplica {
  port?: number | string | null;
  [pool: string]: unknown;
}

/** One read of every replica's stats. */
export interface ProvenanceSample {
  observedAt?: string | null;
  replicas?: (ProvenanceReplica | null)[] | null;
}

/** A ring record first seen during the measured run, with where and when it was seen. */
export type ObservedProvenanceEvent = ProvenanceRecord & {
  port: number | string | null;
  firstObservedAt: string | null;
};

/** One replica's baseline and how far its loss counters moved during the run. */
export interface ReplicaProvenance {
  port: number | string | null | undefined;
  baselineNextSequence: number;
  baselineDropped: number | null;
  baselineCaptureFailures: number | null;
  droppedDelta: number | null;
  captureFailuresDelta: number | null;
}

export interface AdmissionProvenanceSummary {
  source: string;
  schema: string;
  pool: string;
  /** True when every replica has a baseline and none lost or failed to capture a record. */
  complete: boolean;
  reason: "no_samples" | "no_provenance_baseline" | "invalid_provenance_counters" | "retention_loss" | "capture_failure" | null;
  replicas: ReplicaProvenance[];
  firstEventsByReplica: ObservedProvenanceEvent[];
  events: ObservedProvenanceEvent[];
  droppedDelta: number | null;
  captureFailuresDelta: number | null;
}

export function summarizeAdmissionProvenance(
  samples: ProvenanceSample[] | null | undefined,
  { pool = "batch" }: { pool?: string } = {},
): AdmissionProvenanceSummary {
  if (!Array.isArray(samples) || samples.length === 0) {
    return {
      source: "tyr.stats.tyr.admissionProvenance",
      schema: "tyr.admission-provenance.v1",
      pool,
      complete: false,
      reason: "no_samples",
      replicas: [],
      firstEventsByReplica: [],
      events: [],
      droppedDelta: null,
      captureFailuresDelta: null,
    };
  }

  const first = samples[0];
  const baselineByPort = new Map<ProvenanceReplica["port"], { nextSequence: number; dropped: number | null; captureFailures: number | null }>();
  for (const replica of first?.replicas ?? []) {
    const evidence = normalizedEvidence(replica?.[pool]);
    if (!evidence || evidence.nextSequence === null) continue;
    baselineByPort.set(replica?.port, {
      nextSequence: evidence.nextSequence,
      dropped: evidence.dropped,
      captureFailures: evidence.captureFailures,
    });
  }

  const seen = new Map<string, ObservedProvenanceEvent>();
  const latestCounters = new Map<ProvenanceReplica["port"], { dropped: number | null; captureFailures: number | null }>();
  for (const sample of samples) {
    for (const replica of sample?.replicas ?? []) {
      const evidence = normalizedEvidence(replica?.[pool]);
      if (!evidence) continue;
      const port = replica?.port ?? null;
      const baseline = baselineByPort.get(port);
      if (!baseline) continue;
      latestCounters.set(port, {
        dropped: evidence.dropped,
        captureFailures: evidence.captureFailures,
      });
      for (const event of evidence.events) {
        // Only an object can carry a sequence, so nothing else gets past the next check.
        if (!isRecord(event)) continue;
        const sequence = finiteInteger(event.sequence);
        if (sequence === null || sequence < baseline.nextSequence) continue;
        const key = `${String(port)}:${sequence}`;
        if (seen.has(key)) continue;
        seen.set(key, {
          ...event,
          port,
          firstObservedAt: sample?.observedAt ?? null,
        });
      }
    }
  }

  const replicas = [...baselineByPort.entries()].map(([port, baseline]): ReplicaProvenance => {
    const latest: { dropped?: number | null; captureFailures?: number | null } = latestCounters.get(port) ?? {};
    return {
      port,
      baselineNextSequence: baseline.nextSequence,
      baselineDropped: baseline.dropped,
      baselineCaptureFailures: baseline.captureFailures,
      droppedDelta: counterDelta(latest.dropped ?? baseline.dropped, baseline.dropped),
      captureFailuresDelta: counterDelta(
        latest.captureFailures ?? baseline.captureFailures,
        baseline.captureFailures,
      ),
    };
  });
  const events = [...seen.values()].sort((left, right) => {
    if (left.port === right.port) return Number(left.sequence) - Number(right.sequence);
    const leftAt = Date.parse(String(left.admittedAt ?? ""));
    const rightAt = Date.parse(String(right.admittedAt ?? ""));
    if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt) {
      return leftAt - rightAt;
    }
    return String(left.port).localeCompare(String(right.port));
  });
  const firstEventsByReplica = replicas.map(({ port }) =>
    events.find((event) => event.port === port) ?? null,
  ).filter((event): event is ObservedProvenanceEvent => Boolean(event));
  // A null delta takes the first branch, so Number() only restates each delta.
  const droppedDelta = replicas.some((replica) => replica.droppedDelta === null)
    ? null
    : replicas.reduce((total, replica) => total + Number(replica.droppedDelta), 0);
  const captureFailuresDelta = replicas.some((replica) => replica.captureFailuresDelta === null)
    ? null
    : replicas.reduce((total, replica) => total + Number(replica.captureFailuresDelta), 0);
  const complete =
    replicas.length > 0 &&
    droppedDelta === 0 &&
    captureFailuresDelta === 0;

  return {
    source: "tyr.stats.tyr.admissionProvenance",
    schema: "tyr.admission-provenance.v1",
    pool,
    complete,
    reason: complete
      ? null
      : replicas.length === 0
        ? "no_provenance_baseline"
        : droppedDelta === null || captureFailuresDelta === null
          ? "invalid_provenance_counters"
          : droppedDelta > 0
            ? "retention_loss"
            : "capture_failure",
    replicas,
    firstEventsByReplica,
    events,
    droppedDelta,
    captureFailuresDelta,
  };
}

/** A provenance summary, as far as the proof reads it. A saved one may lack any of it. */
export interface ProvenanceEvidence {
  complete?: boolean | null;
  reason?: string | null;
  source?: string;
  events?: ProvenanceRecord[] | null;
  firstEventsByReplica?: ProvenanceRecord[] | null;
}

/** Whether the first admissions after a handoff ran under its successor grant. */
export interface SuccessorGrantProof {
  proven: boolean;
  violated: boolean;
  status:
    | "inconclusive_provenance_loss"
    | "inconclusive_provenance_unavailable"
    | "unobserved"
    | "proven_before_commit_by_predecessor_grant"
    | "inconclusive_successor_lineage_timing"
    | "proven_after_commit_by_successor_grant"
    | "inconclusive_missing_grant_provenance"
    | "inconclusive_unexpected_grant";
  source: string | undefined;
  /** The first in-scope admission each replica recorded. */
  firstEvents: ProvenanceRecord[];
  violatingEvent?: ProvenanceRecord;
  successorGrantIds?: string[];
  successorGrantLineage?: GrantLineageEntry[];
}

const grantIdOf = (event: unknown): unknown => dig(event, "grant", "grantId");
const admittedAtOf = (event: unknown): unknown => dig(event, "admittedAt");

export function proveAdmissionUsesSuccessorGrant({
  provenance,
  successorGrantIds = [],
  successorGrantLineage = [],
  predecessorGrantIds = [],
  notBeforeAt = null,
}: {
  provenance?: ProvenanceEvidence | null;
  successorGrantIds?: readonly (string | null | undefined)[];
  successorGrantLineage?: readonly GrantLineageEntry[];
  predecessorGrantIds?: readonly (string | null | undefined)[];
  /** Admissions before this are out of scope. An ISO time or epoch milliseconds. */
  notBeforeAt?: string | number | null;
} = {}): SuccessorGrantProof {
  const successors = new Set(successorGrantIds.filter((id): id is string => Boolean(id)));
  const predecessors = new Set(predecessorGrantIds.filter((id): id is string => Boolean(id)));
  // A grant id read from an event or a lineage entry is not yet known to be a
  // string, so the lookups below take any value.
  const successorIds: ReadonlySet<unknown> = successors;
  const predecessorIds: ReadonlySet<unknown> = predecessors;
  const descendants = new Map(successorGrantLineage
    .filter((entry) => successorIds.has(entry.rootGrantId) && Number.isFinite(Date.parse(entry.notBeforeAt)))
    .map((entry) => [entry.grantId, entry]));
  const descendantsById: ReadonlyMap<unknown, GrantLineageEntry> = descendants;
  const lineage: ReadonlySet<unknown> = new Set([...successors, ...predecessors, ...descendants.keys()]);
  const fallbackFirstEvents = Array.isArray(provenance?.firstEventsByReplica)
    ? provenance.firstEventsByReplica
    : [];
  const allEvents = Array.isArray(provenance?.events) && provenance.events.length > 0
    ? provenance.events
    : fallbackFirstEvents;
  const parsedNotBeforeAt = typeof notBeforeAt === "string"
    ? Date.parse(notBeforeAt)
    : Number(notBeforeAt);
  const hasNotBeforeAt = Number.isFinite(parsedNotBeforeAt);
  const scopedEvents = allEvents.filter((event) => {
    const grantId = grantIdOf(event) ?? null;
    if (!grantId || !lineage.has(grantId)) return false;
    if (!hasNotBeforeAt) return true;
    const admittedAt = Date.parse(String(admittedAtOf(event) ?? ""));
    return Number.isFinite(admittedAt) && admittedAt >= parsedNotBeforeAt;
  });
  const firstByReplica = new Map<unknown, ProvenanceRecord>();
  for (const event of scopedEvents) {
    const key = event?.port ?? "unknown";
    const current = firstByReplica.get(key);
    if (!current) {
      firstByReplica.set(key, event);
      continue;
    }
    const currentAt = Date.parse(String(admittedAtOf(current) ?? ""));
    const nextAt = Date.parse(String(admittedAtOf(event) ?? ""));
    if (Number.isFinite(nextAt) && (!Number.isFinite(currentAt) || nextAt < currentAt)) {
      firstByReplica.set(key, event);
    }
  }
  const firstEvents = [...firstByReplica.values()];

  if (provenance?.complete !== true) {
    return {
      proven: false,
      violated: false,
      status: provenance?.reason === "retention_loss" || provenance?.reason === "capture_failure"
        ? "inconclusive_provenance_loss"
        : "inconclusive_provenance_unavailable",
      source: provenance?.source ?? "tyr.stats.tyr.admissionProvenance",
      firstEvents,
    };
  }
  if (firstEvents.length === 0) {
    return {
      proven: false,
      violated: false,
      status: "unobserved",
      source: provenance.source,
      firstEvents,
    };
  }

  const predecessorEvent = scopedEvents.find((event) => predecessorIds.has(grantIdOf(event)));
  if (predecessorEvent) {
    return {
      proven: false,
      violated: true,
      status: "proven_before_commit_by_predecessor_grant",
      source: provenance.source,
      firstEvents,
      violatingEvent: predecessorEvent,
    };
  }

  const invalidDescendant = scopedEvents.find((event) => {
    const entry = descendantsById.get(grantIdOf(event));
    return entry && !(Date.parse(String(admittedAtOf(event))) >= Date.parse(entry.notBeforeAt));
  });
  if (invalidDescendant) return {
    proven: false, violated: false, status: "inconclusive_successor_lineage_timing",
    source: provenance.source, firstEvents,
  };

  const allSuccessor =
    successors.size > 0 &&
    firstEvents.every((event) => successorIds.has(grantIdOf(event)) || descendantsById.has(grantIdOf(event)));
  if (allSuccessor) {
    return {
      proven: true,
      violated: false,
      status: "proven_after_commit_by_successor_grant",
      source: provenance.source,
      firstEvents,
      successorGrantIds: [...successors],
      successorGrantLineage: [...descendants.values()],
    };
  }

  return {
    proven: false,
    violated: false,
    status: firstEvents.some((event) => !grantIdOf(event))
      ? "inconclusive_missing_grant_provenance"
      : "inconclusive_unexpected_grant",
    source: provenance.source,
    firstEvents,
    successorGrantIds: [...successors],
  };
}
