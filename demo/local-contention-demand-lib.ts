/**
 * What one sample of a managed arm says about an admission class: whether the
 * class is asking for its protected capacity, how far it is into another
 * class's floor, and each change of its demand state.
 */

import { nominalClassGrant } from "./local-contention-policy-lib.ts";
import type { ManagedClassSample, ManagedSample, NominalGrant } from "../types/arm-telemetry.ts";

/** Whether a class is asking for its capacity, the evidence that settled it, and the controller's state for the class. */
export interface DemandActivity {
  active: boolean;
  reason: string;
  state: string | null;
}

/** One class's state in a sample, or null when the sample has none for it. */
export function classSample(
  sample: ManagedSample | null | undefined,
  admissionClass: string,
): ManagedClassSample | null {
  return sample?.classes?.[admissionClass] ?? null;
}

/**
 * The three demand states this benchmark reasons about, and what each means.
 *
 * `idle` is the only one under which a floor may be lent, so it is the only one
 * the safety argument treats as "nobody is asking for this capacity". Latchflo
 * 0.15.0 reports `demanding`, `protected` and `idle`; `protected` is the state
 * of a class that is still holding its floor but is not currently pressing on
 * it, and collapsing it into `idle` would let a demand episode fragment at
 * every lull and re-baseline its grandfathered borrowers each time.
 */
export const DEMAND_STATES = Object.freeze(["idle", "protected", "demanding"]);

/**
 * Whether a class is asking for its protected capacity at this sample, and the
 * single piece of evidence that settled it.
 *
 * The predicate deliberately does **not** rest on admissions. 0.33.2 measured
 * demand as `inFlight > 0 || recentAdmissions > 0`, which is unobservable in
 * precisely the case restoration exists for: when borrowers hold the whole
 * pool, the returning owner is rejected on every attempt and is never admitted
 * and never in flight. Across the four completed 0.33.2 seeds that produced
 * eight lending episodes and zero restoration-required episodes, while the
 * sampled series plainly showed interactive being refused for twenty-five
 * seconds. A rejection is demand; so is the controller's own demand state.
 *
 * Ordering is by evidential strength, not by convenience: a caller reading
 * `reason` should get the strongest thing that was true, so `admission` beats
 * `rejection` beats the controller's opinion.
 */
export function classDemandActivity(observed: ManagedClassSample | null | undefined): Readonly<DemandActivity> {
  if (observed === null || observed === undefined) {
    return Object.freeze({ active: false, reason: "no-sample", state: null });
  }
  const state = typeof observed.demandState === "string" ? observed.demandState : null;
  const inFlight = Number(observed.inFlight ?? 0);
  const recentAdmissions = Number(observed.recentAdmissions ?? 0);
  const recentRejections = Number(observed.recentRejections ?? 0);
  const restorationPending = observed.restorationPending === true;
  const decide = (active: boolean, reason: string) => Object.freeze({ active, reason, state });
  if (inFlight > 0) return decide(true, "in-flight");
  if (recentAdmissions > 0) return decide(true, "admission");
  if (recentRejections > 0) return decide(true, "rejection");
  if (restorationPending) return decide(true, "restoration-pending");
  if (state !== null && state !== "idle") return decide(true, `controller-state:${state}`);
  return decide(false, state === null ? "no-controller-view" : `controller-state:${state}`);
}

/**
 * How much of another class's nominal floor a class is currently occupying.
 *
 * This replaces the sampled `borrowedConcurrent` field as the basis for the
 * post-demand-return safety argument, and the seed-4 false positive at 29.896 s
 * is the reason. `borrowedConcurrent` is Tyr's "in flight above my own
 * *applied* floor", and a class's applied floor drops to zero when its own
 * floor has been lent out while it was idle. Batch's very first request of the
 * borrow phase therefore reported `borrowedConcurrent: 0 -> 1` while occupying
 * nothing but the single slot batch owns outright, and the invariant read that
 * as batch taking capacity from a protected interactive floor that was in fact
 * whole, untouched, and three slots wide.
 *
 * Measured against the *nominal* partition the question is well posed. The
 * floors sum to the physical ceiling, so occupancy above a class's own nominal
 * floor is exactly the occupancy that must be coming out of some other class's
 * reserved capacity — whoever lent it and whenever the applied grant catches up.
 */
export function classEncroachment(
  sample: ManagedSample | null | undefined,
  admissionClass: string,
  nominal: NominalGrant = nominalClassGrant(),
): number {
  const observed = classSample(sample, admissionClass);
  if (observed === null) return 0;
  const floor = Number(nominal[admissionClass]?.protectedConcurrent ?? 0);
  return Math.max(0, Number(observed.inFlight ?? 0) - floor);
}

/**
 * One demand-state change, with the state that produced it.
 *
 * Recorded from the sampled series rather than from a log line, because the
 * question a reader has at 60 s is not "what did the controller print" but
 * "what was true about the grant, the occupancy and the counters at the instant
 * the class was considered active again".
 */
export function demandTransition({ sample, offsetMs, admissionClass, observed, previous, current }: {
  sample: ManagedSample | null | undefined;
  offsetMs: number;
  admissionClass: string;
  observed: ManagedClassSample | null;
  /** The class's activity at the sample before, or null at the first sample. */
  previous: Readonly<DemandActivity> | null;
  current: Readonly<DemandActivity>;
}) {
  const limits = observed?.limits ?? {};
  return Object.freeze({
    atMs: offsetMs,
    class: admissionClass,
    from: previous === null ? null : previous.state ?? (previous.active ? "active" : "idle"),
    to: current.state ?? (current.active ? "active" : "idle"),
    fromActive: previous === null ? null : previous.active,
    toActive: current.active,
    reason: current.reason,
    recentAdmissions: Number(observed?.recentAdmissions ?? 0),
    recentRejections: Number(observed?.recentRejections ?? 0),
    inFlight: Number(observed?.inFlight ?? 0),
    inFlightTokens: Number(observed?.inFlightTokens ?? 0),
    protectedConcurrentInUse: Number(observed?.protectedConcurrentInUse ?? 0),
    borrowedConcurrent: Number(observed?.borrowedConcurrent ?? 0),
    restorationPending: observed?.restorationPending === true,
    grant: Object.freeze({
      protectedConcurrent: Number(limits.protectedConcurrent ?? 0),
      maxConcurrent: Number(limits.maxConcurrent ?? 0),
      protectedInFlightTokens: Number(limits.protectedInFlightTokens ?? 0),
      maxInFlightTokens: Number(limits.maxInFlightTokens ?? 0),
      releasedConcurrent: Number(observed?.releasedConcurrent ?? 0),
      releasedTokens: Number(observed?.releasedTokens ?? 0),
    }),
    pool: Object.freeze({
      maxConcurrent: Number(sample?.pool?.maxConcurrent ?? 0),
      inFlight: Number(sample?.pool?.inFlight ?? 0),
    }),
  });
}
