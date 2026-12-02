/**
 * How the lending arm's interactive floor was lent and came back, as the
 * samples show it, and how Latchflo's own record says each capacity handoff
 * went.
 */

import { CONTENTION_POLICY } from "./local-contention-lib.ts";
import { nominalClassGrant } from "./local-contention-policy-lib.ts";
import { isFiniteNumber, median } from "./local-contention-metrics-lib.ts";
import { classDemandActivity, classEncroachment, classSample } from "./local-contention-demand-lib.ts";
import type { ManagedSample, NominalGrant } from "../types/arm-telemetry.ts";
import type { ControllerEvent } from "../types/grant-lineage.ts";

/** `Array.isArray` as a guard that keeps the element type of a list that cannot be written to. */
const isList = (value: unknown): value is readonly unknown[] => Array.isArray(value);

/** A lending episode as its samples are read. An instant is null until a sample shows it. */
interface LendingEpisode {
  lentAtMs: number;
  lentConcurrent: number;
  lentTokens: number;
  retainedTokenFloor: number;
  demandReturnedAtMs: number | null;
  demandReturnEvidence: string | null;
  restorationStartedAtMs: number | null;
  restoredAtMs: number | null;
  occupancyRestoredAtMs: number | null;
  lentConcurrentAtDemandReturn: number | null;
  borrowedConcurrentAtDemandReturn: number | null;
  encroachmentAtDemandReturn: number | null;
  grandfatheredBorrowersAtDemandReturn: number | null;
}

/**
 * Lending and restoration episodes, derived from the applied grant series.
 *
 * What a restoration-required episode is
 * --------------------------------------
 * Capacity belonging to a protected class was lent; its owner came back for it
 * while it was still lent; the controller therefore had something meaningful to
 * restore. All three conjuncts matter, and 0.33.2 could satisfy none of them
 * reliably:
 *
 *   - Demand return was detected as `inFlight > 0 || recentAdmissions > 0`.
 *     That is unobservable in exactly the case restoration is for. When the
 *     borrowers hold every slot in the pool, the returning owner is refused on
 *     every attempt: never admitted, never in flight. Four real seeds produced
 *     eight lending episodes and zero restoration-required episodes while the
 *     samples plainly showed interactive being rejected for twenty-five
 *     seconds. `classDemandActivity` now counts a rejection and the
 *     controller's own demand state as the demand they are.
 *
 *   - A floor that simply came back — because a lease rolled over, or because
 *     the class went idle and the nominal partition was reissued — was recorded
 *     with `restoredAtMs` set and `demandReturnedAtMs` null, which reads as a
 *     restoration and is not one. Those are now `passive-return` and are
 *     counted separately, never as restorations.
 *
 *   - Restoration was declared complete when the *allocation* returned. On the
 *     0.33.2 seed 4 the interactive floor was whole again 0 ms after demand
 *     returned and interactive still could not run for another 27 seconds,
 *     because four batch requests admitted before the lend held the entire
 *     physical pool and nothing preempts them. An episode therefore carries
 *     both instants: `restoredAtMs` for the grant and `occupancyRestoredAtMs`
 *     for the moment the protected class could actually use its floor. Quoting
 *     only the first would price restoration at zero.
 */
export function summarizeLendingEpisodes(
  samples: readonly ManagedSample[],
  { restorationSloMs, nominalGrant: configuredNominalGrant }: {
    /** The restoration objective. Left out, it is the policy's. */
    restorationSloMs?: number;
    /** The grant each class holds while nothing is lent. Left out, it is the policy's. */
    nominalGrant?: NominalGrant | null;
  } = {},
) {
  const nominalGrant = configuredNominalGrant ?? nominalClassGrant();
  const nominal = nominalGrant.interactive;
  const slo = isFiniteNumber(restorationSloMs)
    ? restorationSloMs
    : CONTENTION_POLICY.lending.restorationSloMs;
  const ordered = [...samples].sort(
    (a, b) => Number(a.offsetMs ?? 0) - Number(b.offsetMs ?? 0),
  );
  const episodes = [];
  let open: LendingEpisode | null = null;
  let peakBorrowedConcurrent = 0;
  let peakLentConcurrent = 0;

  /** Closes an episode, resolving every derived timestamp from what was seen. */
  const close = (episode: Readonly<LendingEpisode>) => {
    const restorationRequired = episode.demandReturnedAtMs !== null;
    const restorationLatencyMs =
      restorationRequired && episode.restoredAtMs !== null
        ? episode.restoredAtMs - episode.demandReturnedAtMs
        : null;
    const occupancyRestorationLatencyMs =
      restorationRequired && episode.occupancyRestoredAtMs !== null
        ? episode.occupancyRestoredAtMs - episode.demandReturnedAtMs
        : null;
    const outcome = !restorationRequired
      ? episode.restoredAtMs === null
        ? "open-at-end-of-run"
        : "passive-return"
      : episode.restoredAtMs === null
        ? "unrestored"
        : "restored";
    return Object.freeze({
      ...episode,
      restorationRequired,
      restorationLatencyMs,
      occupancyRestorationLatencyMs,
      /** The grant came back within the objective. */
      withinRestorationSlo:
        restorationLatencyMs === null ? null : restorationLatencyMs <= slo,
      /**
       * The class could *use* its floor within the objective. This is the one a
       * caller feels, and it is the one that can be false while the grant-side
       * number reads as sub-second.
       */
      occupancyWithinRestorationSlo:
        occupancyRestorationLatencyMs === null
          ? null
          : occupancyRestorationLatencyMs <= slo,
      outcome,
    });
  };

  for (const sample of ordered) {
    // A lease gap is absence of an applied grant, not a policy decision to lend
    // the floor. Skipping it prevents the static arm from manufacturing lending
    // episodes at every lease rollover.
    if (Number(sample?.pool?.maxConcurrent ?? 0) < 1) continue;
    const observed = classSample(sample, "interactive");
    const batch = classSample(sample, "batch");
    if (observed === null) continue;
    const offsetMs = Number(sample.offsetMs ?? 0);
    const appliedFloor = Number(observed.limits?.protectedConcurrent ?? 0);
    const appliedTokenFloor = Number(observed.limits?.protectedInFlightTokens ?? 0);
    const lent = appliedFloor < nominal.protectedConcurrent;
    const activity = classDemandActivity(observed);
    const batchBorrowed = Number(batch?.borrowedConcurrent ?? 0);
    const batchEncroachment = classEncroachment(sample, "batch", nominalGrant);
    peakBorrowedConcurrent = Math.max(peakBorrowedConcurrent, batchBorrowed);
    if (lent) {
      peakLentConcurrent = Math.max(
        peakLentConcurrent,
        nominal.protectedConcurrent - appliedFloor,
      );
    }

    if (lent && open === null) {
      open = {
        lentAtMs: offsetMs,
        lentConcurrent: nominal.protectedConcurrent - appliedFloor,
        lentTokens: nominal.protectedInFlightTokens - appliedTokenFloor,
        retainedTokenFloor: appliedTokenFloor,
        demandReturnedAtMs: null,
        demandReturnEvidence: null,
        restorationStartedAtMs: null,
        restoredAtMs: null,
        occupancyRestoredAtMs: null,
        lentConcurrentAtDemandReturn: null,
        borrowedConcurrentAtDemandReturn: null,
        encroachmentAtDemandReturn: null,
        grandfatheredBorrowersAtDemandReturn: null,
      };
      continue;
    }
    if (open !== null) {
      if (activity.active && open.demandReturnedAtMs === null) {
        open.demandReturnedAtMs = offsetMs;
        open.demandReturnEvidence = activity.reason;
        open.lentConcurrentAtDemandReturn = Math.max(
          0,
          nominal.protectedConcurrent - appliedFloor,
        );
        open.borrowedConcurrentAtDemandReturn = batchBorrowed;
        open.encroachmentAtDemandReturn = batchEncroachment;
        // Borrowers already in flight when the owner returns. Restoration here
        // is non-preemptive, so these are exactly the requests the owner has to
        // wait out, and naming them is what makes the wait attributable.
        open.grandfatheredBorrowersAtDemandReturn = batchEncroachment;
      }
      // A restoration attempt is the controller having decided to take capacity
      // back: either it says so, or it has withdrawn the release it had made.
      if (
        open.restorationStartedAtMs === null &&
        open.demandReturnedAtMs !== null &&
        (observed.restorationPending === true ||
          Number(observed.releasedConcurrent ?? 0) < open.lentConcurrent)
      ) {
        open.restorationStartedAtMs = offsetMs;
      }
      if (!lent) {
        // The grant is back, which ends the lending episode. Whether the owner
        // can *use* it is a second question, resolved below from the samples
        // that follow, because a borrower does not vanish when a floor returns.
        open.restoredAtMs = offsetMs;
        episodes.push(close(open));
        open = null;
      }
    }
  }
  // An episode still open at the last sample is reported as open, not inferred
  // to have ended: the run stopped watching, which is not the same as the floor
  // coming back.
  if (open !== null) episodes.push(close(open));

  /**
   * Second pass: when did each restored floor become usable?
   *
   * Separate from the first pass on purpose. Occupancy is resolved from the
   * samples *after* the grant returned, and a floor can be lent again before
   * the previous borrowers have drained — so folding this into the episode loop
   * would let one unfinished drain swallow the next lending episode.
   */
  const resolved = episodes.map((episode) => {
    if (episode.restoredAtMs === null) return episode;
    const { restoredAtMs } = episode;
    const found = ordered.find(
      (sample) =>
        Number(sample?.pool?.maxConcurrent ?? 0) >= 1 &&
        Number(sample.offsetMs ?? 0) >= restoredAtMs &&
        classEncroachment(sample, "batch", nominalGrant) <= 0,
    );
    return close({
      ...episode,
      occupancyRestoredAtMs: found === undefined ? null : Number(found.offsetMs ?? 0),
    });
  });
  episodes.length = 0;
  episodes.push(...resolved);

  const restorationRequired = episodes.filter((episode) => episode.restorationRequired);
  const restored = restorationRequired.filter((episode) => episode.restoredAtMs !== null);
  const unrestored = restorationRequired.filter((episode) => episode.restoredAtMs === null);
  const passive = episodes.filter((episode) => episode.outcome === "passive-return");
  const openAtEnd = episodes.filter((episode) => episode.outcome === "open-at-end-of-run");
  const latencies = restored
    .map((episode) => episode.restorationLatencyMs)
    .filter(isFiniteNumber);
  const occupancyLatencies = restored
    .map((episode) => episode.occupancyRestorationLatencyMs)
    .filter(isFiniteNumber);
  return Object.freeze({
    samples: ordered.length,
    lendingEpisodes: episodes.length,
    /** Demand returned while capacity was still lent: something to restore. */
    restorationRequiredEpisodes: restorationRequired.length,
    /** Of those, the ones whose grant came back. */
    restorationEpisodes: restored.length,
    unrestoredEpisodes: unrestored.length,
    /**
     * A floor that returned with no owner demand behind it. Not a restoration,
     * and never counted as one — a lease rollover is not an achievement.
     */
    passiveReturnEpisodes: passive.length,
    /** Still lent when sampling stopped. Reported, not inferred either way. */
    openAtEndOfRunEpisodes: openAtEnd.length,
    restorationSloMs: slo,
    restorationLatencyMsMedian: median(latencies),
    restorationLatencyMsMax: latencies.length > 0 ? Math.max(...latencies) : null,
    /** Grant-side objective breaches. */
    restorationSloBreaches: restored.filter(
      (episode) => episode.withinRestorationSlo === false,
    ).length,
    /**
     * How long the owner actually waited to be able to use its floor, which on
     * a non-preemptive policy is bounded by the borrowers' remaining decode
     * rather than by the controller's reaction time.
     */
    occupancyRestorationLatencyMsMedian: median(occupancyLatencies),
    occupancyRestorationLatencyMsMax:
      occupancyLatencies.length > 0 ? Math.max(...occupancyLatencies) : null,
    occupancyRestorationSloBreaches: restored.filter(
      (episode) => episode.occupancyWithinRestorationSlo === false,
    ).length,
    peakLentConcurrent,
    peakBorrowedConcurrent,
    /** Smallest applied protected token floor seen while the concurrency floor was lent. */
    minRetainedTokenFloor:
      episodes.length > 0
        ? Math.min(...episodes.map((episode) => episode.retainedTokenFloor))
        : null,
    episodes: Object.freeze(episodes),
  });
}

/**
 * Latchflo's own record of how capacity handoffs went, split by what each
 * outcome actually means.
 *
 * The distinction matters and an earlier draft of this module got it wrong. An
 * **aborted** handoff is the control plane declining to commit a reallocation
 * whose preconditions no longer hold — the source lease expired, membership
 * changed, a drain grant was rejected. That is the safe outcome, not an unsafe
 * one: nothing is handed over, and restoration falls back to the lease
 * deadline. It has a cost, which is that the floor comes back in seconds rather
 * than milliseconds, and the cost belongs in the cost accounting.
 *
 * A **commit whose drain grants were never acknowledged** is the genuinely
 * unsafe case, and the only one H4 is about: capacity moved before its previous
 * holder confirmed it had let go.
 *
 * Only the control plane's event log distinguishes them. The data plane sees a
 * floor that came back and nothing about how.
 */
export function summarizeClassHandoffSafety<Window extends { completeForArm?: unknown }>(
  events: readonly ControllerEvent[] | null | undefined,
  pool: string | null,
  { eventWindow = null, startedAtMs = null }: {
    /** How much of Latchflo's event log the run read. `completeForArm: false` says the arm's first events may be missing. */
    eventWindow?: Window | null;
    /** When the arm started, on the wall clock. */
    startedAtMs?: number | null;
  } = {},
) {
  type Event = ControllerEvent | null | undefined;
  const eventTime = (event: Event) => {
    const value = Date.parse(String(event?.createdAt ?? ""));
    return Number.isFinite(value) ? value : null;
  };
  const eventOrder = (left: Event, right: Event) => {
    const leftAt = eventTime(left);
    const rightAt = eventTime(right);
    if (leftAt !== null && rightAt !== null && leftAt !== rightAt) return leftAt - rightAt;
    return Number(left?.id ?? 0) - Number(right?.id ?? 0);
  };
  const relevant = (isList(events) ? events : [])
    .filter(
      (event) =>
        String(event?.type ?? "").startsWith("admission_class.handoff") &&
        (event?.entityId === pool || event?.payload?.pool === pool),
    )
    .sort(eventOrder);
  const grouped = new Map<string, ControllerEvent[]>();
  for (const event of relevant) {
    const handoffId = event?.payload?.handoffId ?? null;
    const key = handoffId ?? `missing:${event?.id ?? grouped.size}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)?.push(event);
  }

  const completeWindow = eventWindow?.completeForArm !== false;
  const timelines = [];
  let unsafeHandoffs = 0;
  let indeterminateHandoffs = 0;
  let committedWithoutAck = 0;
  const abortReasons: Record<string, number> = {};

  for (const [key, handoffEvents] of grouped.entries()) {
    const prepared = handoffEvents.find((event) => event.type === "admission_class.handoff_prepared") ?? null;
    const committed = handoffEvents.find((event) => event.type === "admission_class.handoff_committed") ?? null;
    const aborted = handoffEvents.find((event) => event.type === "admission_class.handoff_aborted") ?? null;
    const applied = handoffEvents.filter((event) => event.type === "admission_class.handoff_grant_applied");
    const preparedGrants = Array.isArray(prepared?.payload?.grants) ? prepared.payload.grants : [];
    const drainGrants = preparedGrants.filter((grant) => grant?.role === "drain");
    const drainIds = new Set(
      drainGrants.map((grant) => grant?.grantId).filter((grantId): grantId is string => Boolean(grantId)),
    );
    const firstAckByGrant = new Map<string, ControllerEvent>();
    for (const event of applied) {
      const grantId = event?.entityId ?? event?.payload?.grantId ?? null;
      if (!grantId || (drainIds.size > 0 && !drainIds.has(grantId))) continue;
      const current = firstAckByGrant.get(grantId);
      if (!current || eventOrder(event, current) < 0) firstAckByGrant.set(grantId, event);
    }
    const allRequiredAcks =
      prepared !== null &&
      (drainIds.size === 0 || [...drainIds].every((grantId) => firstAckByGrant.has(grantId)));
    const ackEvents = [...firstAckByGrant.values()].sort(eventOrder);
    const ackBarrier = ackEvents.length > 0 ? ackEvents.at(-1) : null;
    const commitAfterAckBarrier =
      committed === null
        ? null
        : drainIds.size === 0 && prepared !== null
          ? true
          : ackBarrier === null
            ? false
            : eventOrder(ackBarrier, committed) <= 0;

    let status = aborted !== null ? "aborted_safe" : committed === null ? "open" : "safe";
    if (committed !== null) {
      const missingPrepare = prepared === null;
      const missingAck = !allRequiredAcks;
      const unorderedAck = allRequiredAcks && commitAfterAckBarrier === false;
      if (missingPrepare || missingAck || unorderedAck) {
        if (!completeWindow && (missingPrepare || missingAck)) {
          status = "indeterminate_event_window";
          indeterminateHandoffs += 1;
        } else {
          status = unorderedAck ? "unsafe_commit_before_ack" : "unsafe_commit_without_ack";
          unsafeHandoffs += 1;
          committedWithoutAck += 1;
        }
      }
    }
    if (aborted !== null) {
      const reason = String(aborted?.payload?.reason ?? "unattributed");
      abortReasons[reason] = (abortReasons[reason] ?? 0) + 1;
    }

    const iso = (event: Event) => event?.createdAt ?? null;
    const offset = (event: Event) => {
      const at = eventTime(event);
      return at === null || !Number.isFinite(Number(startedAtMs))
        ? null
        : +(at - Number(startedAtMs)).toFixed(1);
    };
    timelines.push(Object.freeze({
      handoffId: prepared?.payload?.handoffId ?? committed?.payload?.handoffId ?? aborted?.payload?.handoffId ?? key,
      status,
      preparedAt: iso(prepared),
      preparedOffsetMs: offset(prepared),
      requiredDrainGrantIds: Object.freeze([...drainIds]),
      drainGrantAcks: Object.freeze([...drainIds].map((grantId) => {
        const event = firstAckByGrant.get(grantId) ?? null;
        return Object.freeze({
          grantId,
          firstAckAt: iso(event),
          firstAckOffsetMs: offset(event),
        });
      })),
      allRequiredAcks,
      ackBarrierAt: iso(ackBarrier),
      ackBarrierOffsetMs: offset(ackBarrier),
      committedAt: iso(committed),
      committedOffsetMs: offset(committed),
      abortedAt: iso(aborted),
      abortedOffsetMs: offset(aborted),
      commitAfterAckBarrier,
    }));
  }

  const prepared = relevant.filter((event) => event.type === "admission_class.handoff_prepared");
  const committed = relevant.filter((event) => event.type === "admission_class.handoff_committed");
  const aborted = relevant.filter((event) => event.type === "admission_class.handoff_aborted");
  const applied = relevant.filter((event) => event.type === "admission_class.handoff_grant_applied");
  return Object.freeze({
    events: relevant.length,
    eventWindow: eventWindow === null ? null : Object.freeze({ ...eventWindow }),
    prepared: prepared.length,
    committed: committed.length,
    grantApplied: applied.length,
    aborted: aborted.length,
    abortReasons: Object.freeze(abortReasons),
    /** Backward-compatible name: includes missing or out-of-order required ACKs. */
    committedWithoutAck,
    unsafeHandoffs,
    /** Missing evidence due a bounded event window is inconclusive, never safe. */
    indeterminateHandoffs,
    proofComplete: indeterminateHandoffs === 0,
    timelines: Object.freeze(timelines),
  });
}
