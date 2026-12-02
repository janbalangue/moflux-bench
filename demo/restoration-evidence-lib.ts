/**
 * restoration-evidence-lib.ts — what Tyr and Latchflo each recorded about a
 * restoration, read into one summary per source.
 *
 * `restoration-enforceability-lib.ts` states the question, counts the client's
 * bill and gives the verdict. These are the three readings from the control
 * plane that the verdict rests on: Tyr's own restoration counters, Latchflo's
 * per-resource episodes and Latchflo's unlent floor gauges. Each keeps "not
 * instrumented" apart from "measured as nothing".
 *
 * Every function here is pure so the arithmetic is testable against fixtures
 * without Docker or a licensed image.
 */

import { prometheusSamples } from "./admission-timing-lib.ts";
import {
  latchfloUnlentConcurrencyExpected,
  latchfloUnlentFloorExpected,
  tyrBorrowedSlotDeadlinesExpected,
} from "./restoration-contract-lib.ts";

/** Tyr's admission-slot counters for one pool. */
interface TyrSlotStats {
  releaseMechanism?: string | null;
  enforceability?: string | null;
  /** The borrowed-slot deadline of each admission class that has one. */
  configuredDeadlinesMs?: Record<string, unknown> | null;
  released?: unknown;
  releasedByCause?: { deadline?: unknown; manual?: unknown } | null;
}

/** Tyr's upstream-capacity counters for one pool. */
interface TyrUpstreamStats {
  releaseMechanism?: string | null;
  enforceability?: string | null;
  cancellationRequested?: unknown;
  activeAccountingHolds?: unknown;
}

/** Tyr 0.30.0's `tyr.restoration` block, as far as it is read here. */
export interface TyrRestorationStats {
  admissionSlots?: TyrSlotStats | null;
  upstreamCapacity?: TyrUpstreamStats | null;
}

/** One pool's /stats payload. A Tyr before 0.30.0 has no `restoration` in it. */
export interface TyrPoolStats {
  tyr?: { restoration?: TyrRestorationStats } | null;
}

/** One pool's part of the Tyr summary. */
export interface TyrPoolRestoration {
  pool: string;
  admissionSlotReleaseMechanism: string | null;
  admissionSlotEnforceability: string | null;
  upstreamReleaseMechanism: string | null;
  upstreamEnforceability: string | null;
  configuredClasses: string[];
  released: number;
  releasedByCause: { deadline: number; manual: number };
  cancellationRequested: number;
  activeAccountingHolds: number;
}

/** Tyr's restoration counters over every pool, or the statement that this Tyr does not report them. */
export type TyrRestorationSummary =
  | Readonly<{
      status: "not-instrumented";
      framing: string;
      admissionSlots: null;
      upstreamCapacity: null;
      pools: readonly TyrPoolRestoration[];
    }>
  | Readonly<{
      status: "measured";
      framing: string;
      admissionSlots: Readonly<{
        releaseMechanism: "deadline_abandonment";
        enforceability: "enforced";
        configuredDeadlinesMs: Readonly<Record<string, number>>;
        released: number;
        releasedByCause: Readonly<{ deadline: number; manual: number; unattributed: number }>;
        deadlineShare: number | null;
      }>;
      upstreamCapacity: Readonly<{
        releaseMechanism: "abort_signal";
        enforceability: "unverified";
        cancellationRequested: number;
        activeAccountingHolds: number;
        reclamation: "unverified";
      }>;
      pools: readonly TyrPoolRestoration[];
    }>;

/** One resource's evidence in a Latchflo 0.15.0 restoration episode. */
interface EpisodeResourceEvidence {
  releaseMechanism?: string;
  enforceability?: string;
  sloMs?: number;
  target?: unknown;
  unlent?: unknown;
}

/** A restoration episode from `/v1/restoration-episodes`, as far as it is read here. */
export interface LatchfloRestorationEpisode {
  resources?: { admissionSlots?: EpisodeResourceEvidence; upstreamCapacity?: EpisodeResourceEvidence };
  resourceSloViolatedAt?: { admissionSlots?: unknown; upstreamCapacity?: unknown } | null;
  durationMs?: unknown;
  /** The flat fields 0.15.0 kept for 0.14 readers. They are not read: an episode with nothing else has no per-resource evidence. */
  restorationSloMs?: unknown;
  sloViolatedAt?: unknown;
}

/** One resource and mechanism, over every episode that reported it. */
export interface EpisodeResourceSummary {
  resource: string;
  releaseMechanism: string | undefined;
  enforceability: string | undefined;
  sloMs: number | undefined;
  episodes: number;
  sloViolations: number;
  targetTotal: number;
  unlentTotal: number;
  medianDurationMs: number | null;
  maxDurationMs: number | null;
}

/** Latchflo's per-resource restoration evidence, or why there is none. */
export type LatchfloEpisodesSummary =
  | Readonly<{ status: "no-episodes" | "not-instrumented"; episodes: number; resources: null }>
  | Readonly<{ status: "measured"; episodes: number; resources: readonly Readonly<EpisodeResourceSummary>[] }>;

/** One admission class's unlent floor, as Latchflo's gauges report it. */
export interface UnlentClassRow {
  pool: string;
  admissionClass: string;
  unlentTokens: number | null;
  unlentConcurrent: number | null;
}

/** One capacity-group member's unlent floor. */
export interface UnlentMemberRow {
  capacityGroup: string;
  pool: string;
  unlentTokens: number | null;
  unlentConcurrent: number | null;
}

/** What Latchflo's allocator is holding back from borrowing. */
export interface UnlentFloorGauges {
  status: "measured" | "not-configured" | "not-instrumented";
  concurrencyStatus: "measured" | "not-configured" | "not-instrumented";
  admissionClasses: readonly Readonly<UnlentClassRow>[];
  capacityGroupMembers: readonly Readonly<UnlentMemberRow>[];
  totalUnlentTokens: number;
  totalUnlentConcurrent: number;
  concurrentSamples: number;
}

const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

export const ENFORCEABILITY_FRAMING =
  "Admission slots are Tyr-local and can be taken back from a borrower by an expiring deadline (enforced). " +
  "Upstream token capacity cannot be reclaimed once in flight at the provider: an unlent slice is withheld " +
  "before lending (allocation-enforced), and everything else is a wall-clock objective. " +
  "Tyr reports upstream cancellation as unverified and this benchmark never restates it as reclaimed capacity.";

/** A count as it was reported: anything that is not a positive number is zero. */
export function nonNegative(value: unknown): number {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

/**
 * Collapses Tyr 0.30.0's per-pool `tyr.restoration` blocks into one record.
 *
 * `statsByPool` is `{ [poolName]: <pool /stats payload> }`, exactly as Tyr
 * returns it. A pool whose payload predates 0.30.0 has no `restoration` key;
 * that is a legitimate "not instrumented" answer on an older image and lost
 * instrumentation on a newer one, so the version gate decides which.
 */
export function summarizeTyrRestoration({ statsByPool = {}, tyrVersion }: {
  statsByPool?: Record<string, TyrPoolStats | null | undefined>;
  tyrVersion?: unknown;
} = {}): TyrRestorationSummary {
  const entries = Object.entries(statsByPool);
  const instrumented = entries.filter(
    (entry): entry is [string, { tyr: { restoration: TyrRestorationStats } }] =>
      entry[1]?.tyr?.restoration !== undefined,
  );
  if (instrumented.length === 0) {
    if (tyrBorrowedSlotDeadlinesExpected(tyrVersion)) {
      throw new Error(
        `Tyr ${tyrVersion} claims borrowed-slot deadline support but no pool exposed tyr.restoration`,
      );
    }
    return Object.freeze({
      status: "not-instrumented",
      framing: ENFORCEABILITY_FRAMING,
      admissionSlots: null,
      upstreamCapacity: null,
      pools: [],
    });
  }

  const configuredDeadlinesMs: Record<string, number> = {};
  let released = 0;
  let releasedByDeadline = 0;
  let releasedByManual = 0;
  let cancellationRequested = 0;
  let activeAccountingHolds = 0;
  const pools: TyrPoolRestoration[] = [];

  for (const [pool, stats] of instrumented) {
    const restoration = stats.tyr.restoration;
    const slots: TyrSlotStats = restoration.admissionSlots ?? {};
    const upstream: TyrUpstreamStats = restoration.upstreamCapacity ?? {};
    const byCause: NonNullable<TyrSlotStats["releasedByCause"]> = slots.releasedByCause ?? {};
    const deadlines: Record<string, unknown> = slots.configuredDeadlinesMs ?? {};
    for (const [admissionClass, deadlineMs] of Object.entries(deadlines)) {
      const key = `${pool}/${admissionClass}`;
      configuredDeadlinesMs[key] = Number(deadlineMs);
    }
    released += nonNegative(slots.released);
    releasedByDeadline += nonNegative(byCause.deadline);
    releasedByManual += nonNegative(byCause.manual);
    cancellationRequested += nonNegative(upstream.cancellationRequested);
    activeAccountingHolds += nonNegative(upstream.activeAccountingHolds);
    pools.push({
      pool,
      admissionSlotReleaseMechanism: slots.releaseMechanism ?? null,
      admissionSlotEnforceability: slots.enforceability ?? null,
      upstreamReleaseMechanism: upstream.releaseMechanism ?? null,
      upstreamEnforceability: upstream.enforceability ?? null,
      configuredClasses: Object.keys(deadlines).sort(),
      released: nonNegative(slots.released),
      releasedByCause: {
        deadline: nonNegative(byCause.deadline),
        manual: nonNegative(byCause.manual),
      },
      cancellationRequested: nonNegative(upstream.cancellationRequested),
      activeAccountingHolds: nonNegative(upstream.activeAccountingHolds),
    });
  }

  // Tyr splits early slot returns by cause precisely so a lease configured too
  // tight is distinguishable from deliberate shedding. Collapsing them would
  // throw away the only signal that says which of the two happened.
  const accountedByCause = releasedByDeadline + releasedByManual;
  if (accountedByCause > released) {
    throw new Error(
      `Tyr restoration cause split (${accountedByCause}) exceeds total slot releases (${released})`,
    );
  }

  return Object.freeze({
    status: "measured",
    framing: ENFORCEABILITY_FRAMING,
    admissionSlots: Object.freeze({
      releaseMechanism: "deadline_abandonment",
      enforceability: "enforced",
      configuredDeadlinesMs: Object.freeze(configuredDeadlinesMs),
      released,
      releasedByCause: Object.freeze({
        deadline: releasedByDeadline,
        manual: releasedByManual,
        /** Releases Tyr counted but did not attribute to a cause. */
        unattributed: released - accountedByCause,
      }),
      /** A rising deadline share means the configured lease is too tight. */
      deadlineShare: released > 0 ? +(releasedByDeadline / released).toFixed(4) : null,
    }),
    upstreamCapacity: Object.freeze({
      releaseMechanism: "abort_signal",
      enforceability: "unverified",
      cancellationRequested,
      /**
       * Requests Tyr still counts against the token budget after the local
       * concurrency slot went back. This is the accounting cost of an
       * unverified cancellation and must not be read as leaked capacity.
       */
      activeAccountingHolds,
      reclamation: "unverified",
    }),
    pools: Object.freeze(pools.sort((a, b) => a.pool.localeCompare(b.pool))),
  });
}

/**
 * Reads Latchflo 0.15.0 per-resource evidence off `/v1/restoration-episodes`.
 *
 * 0.15.0 kept the flat `restorationSloMs` / `sloViolatedAt` fields for 0.14
 * readers and deprecated them. This deliberately reads only the per-resource
 * `resources` and `resourceSloViolatedAt` shapes: the flat fields cannot say
 * which resource missed its objective, which is the whole point of the release.
 */
export function summarizeLatchfloRestorationEpisodes({
  episodes = [],
  latchfloVersion,
}: {
  episodes?: readonly (LatchfloRestorationEpisode | null | undefined)[];
  latchfloVersion?: unknown;
} = {}): LatchfloEpisodesSummary {
  const perResource = episodes.filter(
    (episode): episode is LatchfloRestorationEpisode & { resources: NonNullable<LatchfloRestorationEpisode["resources"]> } =>
      episode?.resources !== undefined,
  );
  if (perResource.length === 0) {
    if (episodes.length > 0 && latchfloUnlentFloorExpected(latchfloVersion)) {
      throw new Error(
        `Latchflo ${latchfloVersion} returned ${episodes.length} restoration episodes without per-resource evidence`,
      );
    }
    return Object.freeze({
      status: episodes.length === 0 ? "no-episodes" : "not-instrumented",
      episodes: 0,
      resources: null,
    });
  }

  const byResource = new Map<string, Omit<EpisodeResourceSummary, "medianDurationMs" | "maxDurationMs"> & { durationsMs: number[] }>();
  for (const episode of perResource) {
    const violations: NonNullable<LatchfloRestorationEpisode["resourceSloViolatedAt"]> = episode.resourceSloViolatedAt ?? {};
    for (const resource of ["admissionSlots", "upstreamCapacity"] as const) {
      const evidence = episode.resources[resource];
      if (evidence === undefined) continue;
      const key = `${resource}/${evidence.releaseMechanism}`;
      const current = byResource.get(key) ?? {
        resource,
        releaseMechanism: evidence.releaseMechanism,
        enforceability: evidence.enforceability,
        sloMs: evidence.sloMs,
        episodes: 0,
        sloViolations: 0,
        targetTotal: 0,
        unlentTotal: 0,
        durationsMs: [],
      };
      if (current.enforceability !== evidence.enforceability) {
        throw new Error(
          `Latchflo reported ${key} as both ${current.enforceability} and ${evidence.enforceability}`,
        );
      }
      current.episodes += 1;
      if (violations[resource] !== undefined && violations[resource] !== null) {
        current.sloViolations += 1;
      }
      current.targetTotal += nonNegative(evidence.target);
      current.unlentTotal += nonNegative(evidence.unlent);
      const duration = Number(episode.durationMs);
      if (Number.isFinite(duration) && duration >= 0) current.durationsMs.push(duration);
      byResource.set(key, current);
    }
  }

  const resources = [...byResource.values()]
    .map((row) => Object.freeze({
      resource: row.resource,
      releaseMechanism: row.releaseMechanism,
      enforceability: row.enforceability,
      sloMs: row.sloMs,
      episodes: row.episodes,
      sloViolations: row.sloViolations,
      /** Tokens or slots the episode was restoring, summed across episodes. */
      targetTotal: row.targetTotal,
      /** Non-zero only where Latchflo withheld a slice from borrowing. */
      unlentTotal: row.unlentTotal,
      medianDurationMs: median(row.durationsMs),
      maxDurationMs: row.durationsMs.length > 0 ? Math.max(...row.durationsMs) : null,
    }))
    .sort((a, b) => `${a.resource}/${a.releaseMechanism}`.localeCompare(`${b.resource}/${b.releaseMechanism}`));

  return Object.freeze({
    status: "measured",
    episodes: perResource.length,
    resources: Object.freeze(resources),
  });
}

/** The median of a list, to one decimal place. Null for an empty list. */
export function median(values: number[]): number | null {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? +sorted[middle].toFixed(1)
    : +(((sorted[middle - 1] + sorted[middle]) / 2)).toFixed(1);
}

/**
 * Reads the allocation-enforced unlent floors straight off Latchflo's gauges.
 *
 * The configured policy says what was asked for; these gauges say what the
 * allocator is actually holding back. A benchmark that only echoes its own
 * configuration has not measured the control plane.
 */
export function summarizeUnlentFloorGauges({
  metricsTexts = [],
  latchfloVersion,
  pools = null,
}: {
  /** Latchflo's metrics text, one per scrape. */
  metricsTexts?: Iterable<unknown>;
  latchfloVersion?: unknown;
  /** The pools to count. Left out, every pool in the scrape is counted. */
  pools?: Iterable<string> | null;
} = {}): Readonly<UnlentFloorGauges> {
  // One Latchflo serves every pool in the deployment, so a single scrape
  // carries gauges for arms this one is being compared against. Attributing
  // another arm's withheld capacity to this one would manufacture an enforced
  // floor out of a neighbor's configuration, so a caller measuring one arm
  // must name its pools.
  const wanted = pools === null ? null : new Set(pools);
  const included = (pool: string) => wanted === null || wanted.has(pool);
  const classRows = new Map<string, UnlentClassRow>();
  const memberRows = new Map<string, UnlentMemberRow>();

  const classRow = (pool: string, admissionClass: string): UnlentClassRow => {
    const key = `${pool}\u0000${admissionClass}`;
    let row = classRows.get(key);
    if (!row) {
      row = { pool, admissionClass, unlentTokens: null, unlentConcurrent: null };
      classRows.set(key, row);
    }
    return row;
  };
  const memberRow = (capacityGroup: string, pool: string): UnlentMemberRow => {
    const key = `${capacityGroup}\u0000${pool}`;
    let row = memberRows.get(key);
    if (!row) {
      row = { capacityGroup, pool, unlentTokens: null, unlentConcurrent: null };
      memberRows.set(key, row);
    }
    return row;
  };

  for (const text of metricsTexts) {
    for (const row of prometheusSamples(text, "latchflo_admission_class_unlent_protected_in_flight_tokens")) {
      const pool = row.labels.pool ?? "unknown";
      if (!included(pool)) continue;
      classRow(pool, row.labels.admission_class ?? "unknown").unlentTokens = row.value;
    }
    for (const row of prometheusSamples(text, "latchflo_admission_class_unlent_protected_concurrent")) {
      const pool = row.labels.pool ?? "unknown";
      if (!included(pool)) continue;
      classRow(pool, row.labels.admission_class ?? "unknown").unlentConcurrent = row.value;
    }
    for (const row of prometheusSamples(text, "latchflo_capacity_group_member_unlent_token_budget")) {
      const pool = row.labels.pool ?? "unknown";
      if (!included(pool)) continue;
      memberRow(row.labels.capacity_group ?? "unknown", pool).unlentTokens = row.value;
    }
    for (const row of prometheusSamples(text, "latchflo_capacity_group_member_unlent_concurrent")) {
      const pool = row.labels.pool ?? "unknown";
      if (!included(pool)) continue;
      memberRow(row.labels.capacity_group ?? "unknown", pool).unlentConcurrent = row.value;
    }
  }

  const classes = [...classRows.values()]
    .sort((a, b) => `${a.pool}/${a.admissionClass}`.localeCompare(`${b.pool}/${b.admissionClass}`));
  const members = [...memberRows.values()]
    .sort((a, b) => `${a.capacityGroup}/${a.pool}`.localeCompare(`${b.capacityGroup}/${b.pool}`));
  const observed = classes.length + members.length;
  const concurrentSamples = [...classes, ...members]
    .filter((row) => Number.isFinite(row.unlentConcurrent)).length;
  const total = (rows: readonly (UnlentClassRow | UnlentMemberRow)[], field: "unlentTokens" | "unlentConcurrent") => rows.reduce(
    (sum, row) => {
      const value = row[field];
      return sum + (isFiniteNumber(value) ? value : 0);
    },
    0,
  );

  if (observed === 0) {
    return Object.freeze({
      status: latchfloUnlentFloorExpected(latchfloVersion) ? "not-configured" : "not-instrumented",
      concurrencyStatus: latchfloUnlentConcurrencyExpected(latchfloVersion)
        ? "not-configured"
        : "not-instrumented",
      admissionClasses: Object.freeze([]),
      capacityGroupMembers: Object.freeze([]),
      totalUnlentTokens: 0,
      totalUnlentConcurrent: 0,
      concurrentSamples: 0,
    });
  }
  return Object.freeze({
    status: "measured",
    concurrencyStatus: concurrentSamples > 0
      ? "measured"
      : latchfloUnlentConcurrencyExpected(latchfloVersion)
        ? "not-configured"
        : "not-instrumented",
    admissionClasses: Object.freeze(classes.map((row) => Object.freeze({ ...row }))),
    capacityGroupMembers: Object.freeze(members.map((row) => Object.freeze({ ...row }))),
    totalUnlentTokens: total(classes, "unlentTokens") + total(members, "unlentTokens"),
    totalUnlentConcurrent:
      total(classes, "unlentConcurrent") + total(members, "unlentConcurrent"),
    concurrentSamples,
  });
}
