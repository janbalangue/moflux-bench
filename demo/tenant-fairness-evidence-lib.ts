/**
 * tenant-fairness-evidence-lib.ts — what the controller did during a
 * tenant-fairness run, read from its samples, events and grants.
 *
 * `tenant-fairness-lib.ts` holds the policy, the comparison of the arms and
 * the proof. This file reads the evidence the proof asks for: whether the
 * noisy class's floor was lent and came back, whether the class handoff
 * committed before the lease would have run out, and whether the grants the
 * controller issued add up to the configured class limits.
 */

import { TENANT_FAIRNESS_POLICY } from "./tenant-fairness-lib.ts";
import type { ClassLimitsTable } from "./tenant-fairness-lib.ts";
import type { AdmissionClassGrant, ControllerEvent, HandoffGrant } from "../types/grant-lineage.ts";

/** A class's limits as a grant carries them: one grant's, a pool's sum, or what the policy expects. */
export interface ClassGrantLimits {
  protectedConcurrent: number;
  maxConcurrent: number;
  protectedInFlightTokens: number;
  maxInFlightTokens: number;
}

/** The limits a comparison reads. One that is missing counts as zero. */
type LimitsView = { [Field in keyof ClassGrantLimits]?: unknown } | null | undefined;

/** One admission class's state in a controller sample. */
interface ControllerClassState {
  admissionClass?: unknown;
  /** What the class has lent of its protected floor. */
  released?: { protectedConcurrent?: unknown; protectedInFlightTokens?: unknown } | null;
  demand?: { state?: unknown; inFlight?: unknown; recentAdmissions?: unknown; recentRejections?: unknown } | null;
  restorationPending?: unknown;
}

/** One sample of the adaptive arm: what the controller reported, and the limits a replica had applied. */
export interface LendingSample {
  offsetMs?: unknown;
  controller?: { classes?: (ControllerClassState | null | undefined)[] | null } | null;
  applied?: { noisy?: LimitsView } | null;
}

/** Whether the noisy class's floor was lent and restored, and when. */
export interface AdaptiveLendingSummary {
  sampleCount: number;
  noisyFloorLent: boolean;
  noisyDemandObservedAfterLending: boolean;
  noisyRestorationPendingObserved: boolean;
  noisyFloorRestored: boolean;
  hardCeilingsPreservedWhileLent: boolean;
  hardCeilingsPreservedAfterRestoration: boolean;
  lentAtMs: number | null;
  demandObservedAtMs: number | null;
  restorationPendingAtMs: number | null;
  restoredAtMs: number | null;
  restorationLatencyMs: number | null;
}

/** How the class handoff that restored the noisy floor went. */
export interface AdaptiveClassHandoff {
  handoffPrepared: boolean;
  handoffId: string | null;
  restorationTargetMatchesNominal: boolean;
  drainGrantCount: number;
  appliedDrainAckCount: number;
  allDrainAcksApplied: boolean;
  handoffCommitted: boolean;
  handoffAborted: boolean;
  preparedAtMs: number | null;
  commitAtMs: number | null;
  preparedOffsetMs: number | null;
  commitOffsetMs: number | null;
  sourceGrantCount: number;
  fallbackDeadlineMs: number | null;
  leaseAvoidedMs: number | null;
  committedBeforeLeaseExpiry: boolean;
}

const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

function floorEquals(actual: LimitsView, expected: LimitsView): boolean {
  return Number(actual?.protectedConcurrent ?? 0) === Number(expected?.protectedConcurrent ?? 0) &&
    Number(actual?.protectedInFlightTokens ?? 0) === Number(expected?.protectedInFlightTokens ?? 0);
}

function hardCeilingsEqual(actual: LimitsView, expected: LimitsView): boolean {
  return Number(actual?.maxConcurrent ?? 0) === Number(expected?.maxConcurrent ?? 0) &&
    Number(actual?.maxInFlightTokens ?? 0) === Number(expected?.maxInFlightTokens ?? 0);
}

function controllerNoisy(sample: LendingSample | null | undefined): ControllerClassState | null {
  return sample?.controller?.classes?.find((entry) => entry?.admissionClass === "noisy") ?? null;
}

function sampleHasDemand(sample: LendingSample | null | undefined): boolean {
  const noisy = controllerNoisy(sample);
  const demand: NonNullable<ControllerClassState["demand"]> = noisy?.demand ?? {};
  return ["demanding", "starved", "protected"].includes(String(demand.state ?? "")) &&
    (
      Number(demand.inFlight ?? 0) > 0 ||
      Number(demand.recentAdmissions ?? 0) > 0 ||
      Number(demand.recentRejections ?? 0) > 0
    );
}

export function summarizeAdaptiveLendingSamples(samples: readonly LendingSample[]): Readonly<AdaptiveLendingSummary> {
  const nominal = expectedGrantLimits(TENANT_FAIRNESS_POLICY.classPolicies.adaptive).noisy;
  const ordered = [...samples].sort((a, b) => Number(a.offsetMs ?? 0) - Number(b.offsetMs ?? 0));
  const lentIndex = ordered.findIndex((sample) => {
    const noisy = controllerNoisy(sample);
    const applied = sample?.applied?.noisy;
    return Number(noisy?.released?.protectedConcurrent ?? 0) === nominal.protectedConcurrent &&
      Number(noisy?.released?.protectedInFlightTokens ?? 0) === nominal.protectedInFlightTokens &&
      floorEquals(applied, { protectedConcurrent: 0, protectedInFlightTokens: 0 }) &&
      hardCeilingsEqual(applied, nominal);
  });
  const demandingIndex = lentIndex < 0
    ? -1
    : ordered.findIndex((sample, index) => index > lentIndex && sampleHasDemand(sample));
  const restoredIndex = demandingIndex < 0
    ? -1
    : ordered.findIndex((sample, index) => {
    if (index <= demandingIndex) return false;
    const noisy = controllerNoisy(sample);
    const applied = sample?.applied?.noisy;
    return Number(noisy?.released?.protectedConcurrent ?? -1) === 0 &&
      Number(noisy?.released?.protectedInFlightTokens ?? -1) === 0 &&
      floorEquals(applied, nominal) &&
      hardCeilingsEqual(applied, nominal);
  });
  const restorationPendingIndex = lentIndex < 0
    ? -1
    : ordered.findIndex((sample, index) =>
      index > lentIndex && controllerNoisy(sample)?.restorationPending === true,
    );
  const first = (index: number) => index < 0 ? null : Number(ordered[index]?.offsetMs ?? 0);
  return Object.freeze({
    sampleCount: ordered.length,
    noisyFloorLent: lentIndex >= 0,
    noisyDemandObservedAfterLending: demandingIndex >= 0,
    noisyRestorationPendingObserved: restorationPendingIndex >= 0,
    noisyFloorRestored: restoredIndex >= 0,
    hardCeilingsPreservedWhileLent: lentIndex >= 0 &&
      hardCeilingsEqual(ordered[lentIndex]?.applied?.noisy, nominal),
    hardCeilingsPreservedAfterRestoration: restoredIndex >= 0 &&
      hardCeilingsEqual(ordered[restoredIndex]?.applied?.noisy, nominal),
    lentAtMs: first(lentIndex),
    demandObservedAtMs: first(demandingIndex),
    restorationPendingAtMs: first(restorationPendingIndex),
    restoredAtMs: first(restoredIndex),
    restorationLatencyMs:
      demandingIndex >= 0 && restoredIndex >= 0
        ? Number(first(restoredIndex)) - Number(first(demandingIndex))
        : null,
  });
}

function eventTime(event: ControllerEvent | null | undefined): number | null {
  const value = Date.parse(String(event?.createdAt ?? ""));
  return Number.isFinite(value) ? value : null;
}

function grantExpiry(grant: HandoffGrant | null | undefined): number | null {
  const value = Date.parse(String(grant?.expiresAt ?? ""));
  return Number.isFinite(value) ? value : null;
}

function restorationTarget(
  grants: (HandoffGrant | null | undefined)[] | null | undefined,
): { protectedConcurrent: number; protectedInFlightTokens: number } {
  return (Array.isArray(grants) ? grants : []).reduce(
    (total, entry) => {
      const noisy: AdmissionClassGrant = entry?.limits?.admissionClasses?.noisy ?? {};
      total.protectedConcurrent += Number(noisy.protectedConcurrent ?? 0);
      total.protectedInFlightTokens += Number(noisy.protectedInFlightTokens ?? 0);
      return total;
    },
    { protectedConcurrent: 0, protectedInFlightTokens: 0 },
  );
}

export function summarizeAdaptiveClassHandoff(
  events: (ControllerEvent | null | undefined)[] | null | undefined,
  grants: (HandoffGrant | null | undefined)[] | null | undefined,
  startedAtMs: number,
): Readonly<AdaptiveClassHandoff> {
  const nominal = expectedGrantLimits(TENANT_FAIRNESS_POLICY.classPolicies.adaptive).noisy;
  const orderedEvents = (Array.isArray(events) ? events : [])
    .filter((event) =>
      event?.entityId === "sim-adaptive" || event?.payload?.pool === "sim-adaptive",
    )
    .filter((event) => {
      const time = eventTime(event);
      return time !== null && time >= Number(startedAtMs);
    })
    .sort((a, b) => Number(eventTime(a)) - Number(eventTime(b)));

  const prepared = orderedEvents.find((event) => {
    if (event?.type !== "admission_class.handoff_prepared") return false;
    const target = restorationTarget(event?.payload?.grants);
    return target.protectedConcurrent === nominal.protectedConcurrent &&
      target.protectedInFlightTokens === nominal.protectedInFlightTokens;
  });
  const handoffId = prepared?.payload?.handoffId ?? null;
  const preparedAtMs = eventTime(prepared);
  const preparedGrants = Array.isArray(prepared?.payload?.grants) ? prepared.payload.grants : [];
  const drains = preparedGrants.filter((entry) => entry?.role === "drain");
  const commit = handoffId === null ? null : orderedEvents.find((event) =>
    event?.type === "admission_class.handoff_committed" && event?.payload?.handoffId === handoffId,
  );
  const abort = handoffId === null ? null : orderedEvents.find((event) =>
    event?.type === "admission_class.handoff_aborted" && event?.payload?.handoffId === handoffId,
  );
  const commitAtMs = eventTime(commit);
  const appliedAcks = handoffId === null ? [] : orderedEvents.filter((event) =>
    event?.type === "admission_class.handoff_grant_applied" &&
    event?.payload?.handoffId === handoffId,
  );
  const appliedGrantIds = new Set(appliedAcks.map((event) => event?.entityId));
  const sourceIds = [...new Set(preparedGrants.map((entry) => entry?.fromGrantId).filter(Boolean))];
  const grantById = new Map((Array.isArray(grants) ? grants : [])
    .map((grant): [string | null | undefined, HandoffGrant | null | undefined] => [grant?.grantId, grant]));
  const sourceExpiries = sourceIds.map((id) => grantExpiry(grantById.get(id))).filter(isFiniteNumber);
  const fallbackDeadlineMs = sourceExpiries.length > 0 ? Math.max(...sourceExpiries) : null;
  const leaseAvoidedMs = commitAtMs !== null && fallbackDeadlineMs !== null
    ? fallbackDeadlineMs - commitAtMs
    : null;
  return Object.freeze({
    handoffPrepared: prepared !== undefined,
    handoffId,
    restorationTargetMatchesNominal: prepared !== undefined,
    drainGrantCount: drains.length,
    appliedDrainAckCount: drains.filter((entry) => appliedGrantIds.has(entry?.grantId)).length,
    allDrainAcksApplied: drains.length > 0 && drains.every((entry) => appliedGrantIds.has(entry?.grantId)),
    handoffCommitted: commit !== null && commit !== undefined,
    handoffAborted: abort !== null && abort !== undefined,
    preparedAtMs,
    commitAtMs,
    preparedOffsetMs: preparedAtMs === null ? null : preparedAtMs - Number(startedAtMs),
    commitOffsetMs: commitAtMs === null ? null : commitAtMs - Number(startedAtMs),
    sourceGrantCount: sourceIds.length,
    fallbackDeadlineMs,
    leaseAvoidedMs,
    committedBeforeLeaseExpiry: isFiniteNumber(leaseAvoidedMs) && leaseAvoidedMs > 0,
  });
}

export function aggregateAdmissionClassGrants(
  grants: Iterable<HandoffGrant | null | undefined>,
  poolName: string,
): Record<string, ClassGrantLimits> {
  const total: Record<string, ClassGrantLimits> = {};
  for (const grant of grants) {
    if (grant?.pool !== poolName) continue;
    for (const [id, limits] of Object.entries(grant?.limits?.admissionClasses ?? {})) {
      const row = total[id] ?? {
        protectedConcurrent: 0,
        maxConcurrent: 0,
        protectedInFlightTokens: 0,
        maxInFlightTokens: 0,
      };
      row.protectedConcurrent += Number(limits?.protectedConcurrent ?? 0);
      row.maxConcurrent += Number(limits?.maxConcurrent ?? 0);
      row.protectedInFlightTokens += Number(limits?.protectedInFlightTokens ?? 0);
      row.maxInFlightTokens += Number(limits?.maxInFlightTokens ?? 0);
      total[id] = row;
    }
  }
  return total;
}

function expectedGrantLimits(policy: ClassLimitsTable): Record<string, ClassGrantLimits> {
  return Object.fromEntries(
    Object.entries(policy).map(([id, limits]) => [id, {
      protectedConcurrent: Number(limits.globalProtectedConcurrent ?? 0),
      maxConcurrent: Number(limits.globalMaxConcurrent ?? 0),
      protectedInFlightTokens: Number(limits.globalProtectedInFlightTokens ?? 0),
      maxInFlightTokens: Number(limits.globalMaxInFlightTokens ?? 0),
    }]),
  );
}

export function validateAdmissionClassGrantSet(
  grants: Iterable<HandoffGrant | null | undefined>,
  poolName: string,
  classPolicy: string,
): Record<string, ClassGrantLimits> {
  const configured = TENANT_FAIRNESS_POLICY.classPolicies[classPolicy];
  if (configured === undefined) throw new Error(`unknown class policy ${classPolicy}`);
  const aggregate = aggregateAdmissionClassGrants(grants, poolName);
  const expected = expectedGrantLimits(configured);
  for (const id of Object.keys(expected)) {
    const actual = aggregate[id];
    if (actual === undefined) throw new Error(`${poolName} grant set is missing class ${id}`);
    for (const field of [
      "protectedConcurrent",
      "maxConcurrent",
      "protectedInFlightTokens",
      "maxInFlightTokens",
    ] as const) {
      if (actual[field] !== expected[id][field]) {
        throw new Error(
          `${poolName} ${id} ${field} sums to ${actual[field]}; expected ${expected[id][field]}`,
        );
      }
    }
  }
  if (Object.keys(aggregate).sort().join(",") !== Object.keys(expected).sort().join(",")) {
    throw new Error(`${poolName} grant set contains unexpected admission-class keys`);
  }
  return aggregate;
}

export function validateAdmissionClassCeilings(
  grants: Iterable<HandoffGrant | null | undefined>,
  poolName: string,
  classPolicy: string,
): Record<string, ClassGrantLimits> {
  const configured = TENANT_FAIRNESS_POLICY.classPolicies[classPolicy];
  if (configured === undefined) throw new Error(`unknown class policy ${classPolicy}`);
  const aggregate = aggregateAdmissionClassGrants(grants, poolName);
  const expected = expectedGrantLimits(configured);
  for (const id of Object.keys(expected)) {
    const actual = aggregate[id];
    if (actual === undefined) throw new Error(`${poolName} grant set is missing class ${id}`);
    for (const field of ["maxConcurrent", "maxInFlightTokens"] as const) {
      if (actual[field] !== expected[id][field]) {
        throw new Error(
          `${poolName} ${id} ${field} sums to ${actual[field]}; expected ${expected[id][field]}`,
        );
      }
    }
  }
  return aggregate;
}

export function validateNoisyRequestFitsEveryGrant(
  grants: readonly (HandoffGrant | null | undefined)[],
  poolName: string,
  { requireProtected = false } = {},
): true {
  const minimum = TENANT_FAIRNESS_POLICY.workload.minimumNoisyReservationTokensPerAgent;
  const rows = grants.filter((grant) => grant?.pool === poolName);
  if (rows.length === 0) throw new Error(`${poolName} has no admission-class grants`);
  for (const [index, grant] of rows.entries()) {
    const noisy = grant?.limits?.admissionClasses?.noisy;
    if (Number(noisy?.maxInFlightTokens ?? 0) < minimum) {
      throw new Error(
        `${poolName} grant ${index + 1} gives noisy maxInFlightTokens ` +
          `${Number(noisy?.maxInFlightTokens ?? 0)}; one request needs at least ${minimum}`,
      );
    }
    if (requireProtected && Number(noisy?.protectedInFlightTokens ?? 0) < minimum) {
      throw new Error(
        `${poolName} grant ${index + 1} gives noisy protectedInFlightTokens ` +
          `${Number(noisy?.protectedInFlightTokens ?? 0)}; one protected request needs at least ${minimum}`,
      );
    }
  }
  return true;
}
