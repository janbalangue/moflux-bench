/**
 * restoration-enforceability-lib.ts — measuring what a restoration mechanism
 * actually guarantees, for Tyr 0.30.0 and Latchflo 0.15.0.
 *
 * The question
 * ------------
 * Every capacity control plane in this space says "protected floor". Almost
 * none of them say what happens at the moment the floor is demanded back while
 * a borrower is still holding it. There are only three honest answers:
 *
 *   objective     the borrower is asked to finish and the floor returns when
 *                 it does. A wall-clock SLO is a target, not a mechanism. This
 *                 is Latchflo's `lease_safe_handoff` for admission slots and
 *                 `non_preemptive` for upstream tokens.
 *
 *   unlent_floor  a slice of the floor was never lent, so it needs no
 *                 reclamation. Allocation-enforced and instant — and the price
 *                 is that the slice sat idle for the entire borrow window.
 *                 Latchflo 0.15.0.
 *
 *   enforced      the resource is taken back from the borrower mid-request.
 *                 Only Tyr's own admission slot can do this, via 0.30.0's
 *                 `deadline_abandonment`. The price is a shed request.
 *
 * One property of the enforced case is easy to misread and worth stating
 * plainly: the deadline is unconditional. It bounds how long a borrowed slot
 * may be held at all, not how long it may be held *after the owner asks for it
 * back*. A borrower running past the deadline is shed even when the pool is
 * idle and nobody wanted the capacity. What that buys is a bounded worst-case
 * wait for the floor owner; what it costs is every over-running borrower,
 * needed or not.
 *
 * Nothing in this stack can reclaim upstream tokens already in flight at the
 * provider. Tyr sends an abort signal and reports the result as `unverified`.
 * This module refuses to upgrade that word, and every summary it produces
 * carries the distinction explicitly rather than leaving it to prose.
 *
 * What this measures, and what it costs
 * -------------------------------------
 * An enforceability claim is only worth publishing next to its bill. For each
 * mechanism the summary pairs the benefit (how fast the protected floor came
 * back) with the cost (borrower requests shed, or borrowable capacity withheld
 * for the whole idle window). A mechanism that restores instantly by never
 * lending anything has not beaten lending; it has declined to lend.
 *
 * Every function here is pure so the arithmetic is testable against fixtures
 * without Docker or a licensed image.
 *
 * This file counts the client's bill, gives the verdict and rolls it up across
 * a sweep. `restoration-evidence-lib.ts` reads what Tyr and Latchflo recorded.
 */

import { ENFORCEABILITY_FRAMING, median, nonNegative } from "./restoration-evidence-lib.ts";
import type { LatchfloEpisodesSummary, TyrRestorationSummary } from "./restoration-evidence-lib.ts";
import type { BorrowedDeadlineSnapshot } from "../types/summary.ts";

/** What the cost reads of one shed request. A `BorrowedDeadlineSnapshot` satisfies it. */
export type ShedRequest =
  Partial<Pick<BorrowedDeadlineSnapshot, "admissionClass" | "deadlineMs" | "upstreamReclamation" | "localSlotReleased">> &
  { outcome?: string | null };

/** One workload class of a load summary, as far as the cost reads it. */
interface DeadlineClassCounts {
  borrowedDeadlineAbandoned?: unknown;
  success?: unknown;
  logical?: unknown;
  borrowedDeadlineSnapshots?: readonly ShedRequest[] | null;
}

/** What the deadline mechanism cost the client. */
export interface BorrowedDeadlineCost {
  abandoned: number;
  abandonedRate: number | null;
  perClass: readonly { workload: string; abandoned: number; success: number; logical: number }[];
  /** Shed requests by what the caller saw. An older summary's are "unattributed". */
  byOutcome: Readonly<Record<string, number>>;
  silentTruncationRate: number | null;
  observedDeadlinesMs: readonly number[];
  admissionClasses: readonly (string | undefined)[];
  localSlotReleasedAlways: boolean;
  upstreamReclamation: "unverified";
}

/**
 * The contract an arm was configured with and what it entitles the arm to
 * claim, as `tenantClassRestorationClaim` and `capacityGroupRestorationClaim`
 * report it.
 */
export interface RestorationClaim {
  contract?: { upstreamCapacity?: { releaseMechanism?: string | null } | null } | null;
  enforceability?: { admissionSlots?: string | null; upstreamCapacity?: string | null } | null;
}

/** The verdict on admission slots. */
export interface SlotVerdict {
  configuredEnforceability: string | null;
  effectiveEnforceability: string | null;
  releaseMechanism: "deadline_abandonment" | "lease_safe_handoff";
  observed: boolean;
  deadlinesReleased: number;
  requestsShed: number;
}

/** The verdict on upstream token capacity. */
export interface UpstreamVerdict {
  configuredEnforceability: string | null;
  effectiveEnforceability: string | null;
  releaseMechanism: string | null;
  unlentTokens: number;
  observed: boolean;
  reclamation: "not-claimed";
}

/** One arm's verdict: per resource what was configured, what it guarantees, whether the run exercised it, and the bill. */
export interface RestorationVerdict {
  arm: string | null;
  framing: string;
  admissionSlots: Readonly<SlotVerdict>;
  upstreamCapacity: Readonly<UpstreamVerdict>;
  cost: Readonly<{
    requestsShed: number;
    shedRate: number | null;
    tokensWithheldFromBorrowing: number;
    controllerReportedDeadlineReleases: number;
    clientAttributionGap: number;
  }>;
}

/** What the roll-up reads of a verdict. A `RestorationVerdict` satisfies it. */
interface VerdictView {
  admissionSlots: { effectiveEnforceability?: string | null; observed?: unknown };
  upstreamCapacity: { effectiveEnforceability?: string | null; observed?: unknown };
  cost: { requestsShed?: unknown; tokensWithheldFromBorrowing?: unknown };
}

/** One arm's entry in a seed's restoration ladder, as the runner collects it. */
export interface LadderEntry {
  pool?: string | null;
  verdict: VerdictView;
  deadlineCost?: { silentTruncationRate?: number | null } | null;
}

/** One seed's row of a sweep. A seed without a ladder is skipped. */
export interface LadderSeed {
  /** The row's seed, which the roll-up does not read. */
  seed?: number;
  restorationLadder?: Record<string, LadderEntry | undefined>;
}

/** One arm of the ladder, over every seed that ran it. */
export interface LadderArmSummary {
  seeds: number;
  pool: string | null;
  admissionSlotEnforceability: string | null;
  upstreamEnforceability: string | null;
  seedsWithSlotDeadlineObserved: number;
  seedsWithUnlentTokensObserved: number;
  requestsShedTotal: number;
  requestsShedMedian: number | null;
  tokensWithheldFromBorrowing: number;
  silentTruncationRateMedian: number | null;
  upstreamReclamation: "not-claimed";
}

const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

/**
 * The deadline mechanism's bill, taken from the load generator rather than
 * from Tyr.
 *
 * Tyr counts slots it released; the client counts requests it lost. Those are
 * the same event seen from the two sides that matter, and reporting only the
 * first would describe an enforced restoration as free.
 */
export function summarizeBorrowedDeadlineCost(
  summary: { classes?: Record<string, DeadlineClassCounts | null | undefined> | null } | null | undefined,
): Readonly<BorrowedDeadlineCost> {
  const classes: Record<string, DeadlineClassCounts | null | undefined> = summary?.classes ?? {};
  const perClass = Object.entries(classes).map(([workload, values]) => ({
    workload,
    abandoned: nonNegative(values?.borrowedDeadlineAbandoned),
    success: nonNegative(values?.success),
    logical: nonNegative(values?.logical),
  }));
  const abandoned = perClass.reduce((sum, row) => sum + row.abandoned, 0);
  const logical = perClass.reduce((sum, row) => sum + row.logical, 0);
  const snapshots = Object.values(classes).flatMap(
    (values) => values?.borrowedDeadlineSnapshots ?? [],
  );

  // Every 504 must agree with Tyr's own wire contract. A snapshot claiming a
  // reclaimed upstream request would be a strictly stronger statement than the
  // controller made, so refuse to summarize it.
  for (const snapshot of snapshots) {
    if (
      snapshot.upstreamReclamation !== null &&
      snapshot.upstreamReclamation !== undefined &&
      snapshot.upstreamReclamation !== "unverified"
    ) {
      throw new Error(
        `borrowed-deadline response claimed upstream reclamation "${snapshot.upstreamReclamation}"; only "unverified" is a supported claim`,
      );
    }
  }

  const deadlinesMs = [...new Set(
    snapshots.map((snapshot) => snapshot.deadlineMs).filter(isFiniteNumber),
  )].sort((a, b) => a - b);

  // The two client-visible outcomes are not equally good and must not be
  // averaged. Tyr can only write its `504 borrowed_admission_deadline` while it
  // still owns the response; once a stream has started it destroys the
  // connection instead, so a streaming caller gets a truncated body with no
  // explanation at all. On this benchmark's canonical streaming workload the
  // second is the common case, and reporting only the total would describe the
  // mechanism as better-behaved than callers actually experience.
  const byOutcome: Record<string, number> = { gateway_timeout: 0, stream_destroyed: 0, unattributed: 0 };
  for (const snapshot of snapshots) {
    const outcome = snapshot.outcome ?? "unattributed";
    byOutcome[outcome] = (byOutcome[outcome] ?? 0) + 1;
  }

  return Object.freeze({
    abandoned,
    abandonedRate: logical > 0 ? +(abandoned / logical).toFixed(4) : null,
    perClass: Object.freeze(perClass.sort((a, b) => a.workload.localeCompare(b.workload))),
    byOutcome: Object.freeze(byOutcome),
    /** Share of shed requests that reached the caller with no error body. */
    silentTruncationRate:
      abandoned > 0 ? +(byOutcome.stream_destroyed / abandoned).toFixed(4) : null,
    observedDeadlinesMs: Object.freeze(deadlinesMs),
    /** Distinct admission classes that actually lost a borrowed slot. */
    admissionClasses: Object.freeze(
      [...new Set(snapshots.map((snapshot) => snapshot.admissionClass))].sort(),
    ),
    localSlotReleasedAlways: snapshots.every(
      (snapshot) => snapshot.localSlotReleased === true || snapshot.localSlotReleased === null,
    ),
    upstreamReclamation: "unverified",
  });
}

/**
 * The headline verdict: per resource, which mechanism was configured, what it
 * can honestly guarantee, whether the run actually exercised it, and the bill.
 *
 * `restorationClaim` is the configured contract (from the capacity group or the
 * admission-class policy). The observed evidence must not out-rank it: a run
 * configured for a wall-clock objective cannot report an enforced restoration
 * just because nothing happened to miss the SLO.
 */
export function restorationEnforceabilityVerdict({
  arm,
  restorationClaim,
  tyrRestoration,
  latchfloEpisodes,
  unlentGauges,
  deadlineCost,
}: {
  arm?: string | null;
  restorationClaim?: RestorationClaim | null;
  tyrRestoration?: TyrRestorationSummary | null;
  latchfloEpisodes?: LatchfloEpisodesSummary | null;
  /** Scoped to this arm's own pools. */
  unlentGauges?: { totalUnlentTokens?: unknown } | null;
  deadlineCost?: { abandoned?: unknown; abandonedRate?: number | null } | null;
}): Readonly<RestorationVerdict> {
  const configured: NonNullable<RestorationClaim["enforceability"]> = restorationClaim?.enforceability ?? {};
  const tyrEnforced =
    tyrRestoration?.status === "measured" &&
    Object.keys(tyrRestoration.admissionSlots.configuredDeadlinesMs).length > 0;

  // Admission slots: Latchflo always calls its own mechanism an objective.
  // Tyr's per-class deadline is separate local policy, and it is the only
  // thing that upgrades this resource to enforced.
  const admissionSlots: SlotVerdict = {
    configuredEnforceability: configured.admissionSlots ?? null,
    effectiveEnforceability: tyrEnforced ? "enforced" : (configured.admissionSlots ?? null),
    releaseMechanism: tyrEnforced ? "deadline_abandonment" : "lease_safe_handoff",
    observed: tyrEnforced
      ? nonNegative(tyrRestoration.admissionSlots.releasedByCause.deadline) > 0
      : sloObserved(latchfloEpisodes, "admissionSlots"),
    deadlinesReleased: tyrEnforced
      ? nonNegative(tyrRestoration.admissionSlots.releasedByCause.deadline)
      : 0,
    requestsShed: nonNegative(deadlineCost?.abandoned),
  };

  // An arm with no configured deadline cannot lose requests to one. If it did,
  // the load generator's summary and Tyr's configuration describe different
  // pools, and the comparison this arm exists to make is invalid.
  if (!tyrEnforced && admissionSlots.requestsShed > 0) {
    throw new Error(
      `arm ${arm ?? "(unnamed)"} shed ${admissionSlots.requestsShed} requests to a borrowed-slot ` +
        "deadline but no pool in its Tyr stats configures one; the summary and the stats disagree",
    );
  }

  // An arm configured for a wall-clock objective bought no withheld capacity,
  // whatever the scrape contains. Crediting it with a neighboring arm's
  // unlent slice would report a benefit this configuration never paid for.
  const scrapedUnlentTokens = nonNegative(unlentGauges?.totalUnlentTokens);
  const unlentConfigured = configured.upstreamCapacity === "unlent_floor";
  if (!unlentConfigured && scrapedUnlentTokens > 0) {
    throw new Error(
      `arm ${arm ?? "(unnamed)"} is configured as ${configured.upstreamCapacity ?? "non-lending"} ` +
        `but was given ${scrapedUnlentTokens} unlent tokens; scope the gauges to this arm's pools`,
    );
  }
  const unlentTokens = unlentConfigured ? scrapedUnlentTokens : 0;
  const upstreamCapacity: UpstreamVerdict = {
    configuredEnforceability: configured.upstreamCapacity ?? null,
    /**
     * Taken from the contract, never from observation. Tyr's per-class
     * deadline is the one mechanism that legitimately upgrades a resource past
     * what Latchflo published, and it applies only to admission slots; there
     * is nothing in this stack that can make an upstream token contract
     * stronger at runtime than it was configured to be.
     */
    effectiveEnforceability: configured.upstreamCapacity ?? null,
    releaseMechanism: restorationClaim?.contract?.upstreamCapacity?.releaseMechanism ?? null,
    /** Allocation-enforced tokens: withheld from borrowing for the whole run. */
    unlentTokens,
    observed: unlentConfigured
      ? unlentTokens > 0
      : sloObserved(latchfloEpisodes, "upstreamCapacity"),
    /** Unchanged in every configuration this stack can produce. */
    reclamation: "not-claimed",
  };

  return Object.freeze({
    arm: arm ?? null,
    framing: ENFORCEABILITY_FRAMING,
    admissionSlots: Object.freeze(admissionSlots),
    upstreamCapacity: Object.freeze(upstreamCapacity),
    /**
     * What the run paid for whatever enforcement it got. An enforced slot is
     * bought with a shed request; an unlent token floor is bought with tokens
     * no borrower could use while the owner was idle.
     */
    cost: Object.freeze({
      requestsShed: nonNegative(deadlineCost?.abandoned),
      shedRate: deadlineCost?.abandonedRate ?? null,
      tokensWithheldFromBorrowing: unlentTokens,
      /**
       * Slots Tyr says it took back, minus requests the client says it lost.
       *
       * The two counts are the same event seen from opposite ends and should
       * roughly agree. A large positive gap means the client could not
       * attribute abandonments it actually suffered — they are sitting in some
       * other bucket, most likely `transportError`, and the mechanism looks
       * free when it is not. A measured run is what surfaced exactly this: an
       * earlier attribution rule left all 26 abandonments unattributed.
       *
       * Small non-zero gaps are expected. Tyr counts per replica across the
       * whole pool's lifetime while the client counts logical attempts in one
       * arm, so this is a discrepancy signal, not an equality assertion.
       */
      controllerReportedDeadlineReleases: admissionSlots.deadlinesReleased,
      clientAttributionGap:
        admissionSlots.deadlinesReleased - nonNegative(deadlineCost?.abandoned),
    }),
  });
}

function sloObserved(episodes: LatchfloEpisodesSummary | null | undefined, resource: string): boolean {
  if (episodes?.status !== "measured") return false;
  return episodes.resources.some((row) => row.resource === resource && row.episodes > 0);
}

/**
 * Rolls the per-seed ladder up across a sweep.
 *
 * Counting seeds rather than averaging verdicts is deliberate. Enforceability
 * is categorical: an arm either withheld capacity or it did not, and a mean of
 * "enforced" and "objective" is not a thing. The only numbers averaged here
 * are the bills, which really are continuous.
 */
export function aggregateRestorationLadder(
  rows: readonly (LadderSeed | null | undefined)[],
): Readonly<{ framing: string; arms: Readonly<Record<string, Readonly<LadderArmSummary>>> }> | null {
  const seeds = rows.filter(
    (row): row is LadderSeed & { restorationLadder: Record<string, LadderEntry | undefined> } =>
      row?.restorationLadder !== undefined,
  );
  if (seeds.length === 0) return null;
  const armKeys = [...new Set(seeds.flatMap((row) => Object.keys(row.restorationLadder)))].sort();
  const arms: Record<string, Readonly<LadderArmSummary>> = {};
  for (const key of armKeys) {
    const entries = seeds
      .map((row) => row.restorationLadder[key])
      .filter((entry): entry is LadderEntry => entry !== undefined);
    const verdicts = entries.map((entry) => entry.verdict);
    const enforceabilities = [...new Set(verdicts.map((v) => v.admissionSlots.effectiveEnforceability))];
    if (enforceabilities.length > 1) {
      throw new Error(
        `arm ${key} reported different admission-slot enforceability across seeds: ${enforceabilities.join(", ")}`,
      );
    }
    const shed = verdicts.map((v) => nonNegative(v.cost.requestsShed));
    const withheld = verdicts.map((v) => nonNegative(v.cost.tokensWithheldFromBorrowing));
    arms[key] = Object.freeze({
      seeds: entries.length,
      pool: entries[0]?.pool ?? null,
      admissionSlotEnforceability: enforceabilities[0] ?? null,
      upstreamEnforceability: verdicts[0]?.upstreamCapacity.effectiveEnforceability ?? null,
      seedsWithSlotDeadlineObserved: verdicts.filter((v) => v.admissionSlots.observed).length,
      seedsWithUnlentTokensObserved: verdicts.filter((v) => v.upstreamCapacity.observed).length,
      requestsShedTotal: shed.reduce((sum, value) => sum + value, 0),
      requestsShedMedian: median(shed),
      tokensWithheldFromBorrowing: withheld[0] ?? 0,
      silentTruncationRateMedian: median(
        entries
          .map((entry) => entry.deadlineCost?.silentTruncationRate)
          .filter(isFiniteNumber),
      ),
      /** Never varies; restated per arm so a reader of one row cannot miss it. */
      upstreamReclamation: "not-claimed",
    });
  }
  return Object.freeze({ framing: ENFORCEABILITY_FRAMING, arms: Object.freeze(arms) });
}
