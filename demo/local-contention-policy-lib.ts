/**
 * The Latchflo pools the contention benchmark's managed arms run under: each
 * pool's capacity-group body, what each arm's mechanism entitles it to claim
 * about restoration, and the grant each class holds when nothing is lent.
 */

import {
  buildRestorationContract,
  restorationEnforceability,
  validateUnlentSlice,
} from "./restoration-contract-lib.ts";
import { CONTENTION_POLICY, contentionArm } from "./local-contention-lib.ts";
import type { ContentionClassLimits } from "./local-contention-lib.ts";
import type { RestorationContract } from "./restoration-contract-lib.ts";
import type { NominalGrant } from "../types/arm-telemetry.ts";

/** One class's limits in a pool definition. The lending pool adds the part of the floor that is never lent. */
export type ContentionPoolClassLimits = Readonly<ContentionClassLimits> & {
  globalUnlentProtectedConcurrent?: number;
  globalUnlentProtectedInFlightTokens?: number;
};

/** A pool's demand policy: when a class counts as idle, and the restoration contract the pool is held to. */
export interface ContentionDemandPolicy {
  enabled: boolean;
  reportStaleAfterMs: number;
  idleAfterMs: number;
  restoration: Readonly<RestorationContract> | undefined;
}

/** A managed arm's pool as it is created in Latchflo. */
export interface ContentionPool {
  name: string;
  globalMaxConcurrent: number;
  minimumGrantMaxConcurrent: number;
  maxQueuePerAgent: number;
  globalTokenBudget: number;
  minimumGrantTokenBudget: number;
  globalHighPriorityReserve: number;
  safetyReservePercent: number;
  grantTtlMs: number;
  admissionClassLimits: Record<string, ContentionPoolClassLimits>;
  /** Present on a lending pool. */
  admissionClassDemandPolicy?: ContentionDemandPolicy;
}

/**
 * Latchflo capacity-group body for one managed arm's pool.
 *
 * `lending: false` produces a pool whose class floors are fixed for the life of
 * the run. `lending: true` adds the admission-class demand policy and the
 * per-resource restoration contract Latchflo requires alongside it. The class
 * ceilings and nominal protected floors are identical in both managed arms.
 * The lending arm additionally carries the native unlent subfloor because a
 * non-lending arm already withholds its entire protected floor by definition.
 *
 * `lending` must be given. It is optional in the type so that leaving it out
 * is refused with a message.
 */
export function contentionPoolDefinition(
  name: string,
  grantTtlMs: number,
  options: { lending: true },
): Readonly<ContentionPool & { admissionClassDemandPolicy: ContentionDemandPolicy }>;
export function contentionPoolDefinition(
  name: string,
  grantTtlMs: number,
  options: { lending?: boolean },
): Readonly<ContentionPool>;
export function contentionPoolDefinition(
  name: string,
  grantTtlMs: number,
  { lending }: { lending?: boolean },
): Readonly<ContentionPool> {
  if (typeof lending !== "boolean") {
    throw new Error("contentionPoolDefinition requires an explicit lending flag");
  }
  if (!Number.isSafeInteger(grantTtlMs) || grantTtlMs < 1) {
    throw new Error("contentionPoolDefinition requires a positive integer grant TTL");
  }
  const policy = CONTENTION_POLICY;
  const restoration = lending
    ? buildRestorationContract({
        // Both classes declare a protected token floor, so Latchflo treats this
        // policy as token-aware and the upstream contract is mandatory.
        tokenAware: true,
        upstreamMechanism: "unlent_floor",
        admissionSlotSloMs: policy.lending.restorationSloMs,
        upstreamTokenSloMs: policy.lending.restorationSloMs,
      })
    : undefined;

  const classes = Object.fromEntries(
    Object.entries(policy.classes).map(([admissionClass, limits]): [string, ContentionPoolClassLimits] => {
      if (!lending) return [admissionClass, limits];
      // The class is a name read from the policy, so its two reserves are looked up by name.
      const unlentTokensByClass: Readonly<Record<string, number | undefined>> = policy.unlentProtectedTokens;
      const unlentTokens = unlentTokensByClass[admissionClass];
      const unlentConcurrentByClass: Readonly<Record<string, number | undefined>> = policy.unlentProtectedConcurrent;
      const unlentConcurrent = unlentConcurrentByClass[admissionClass] ?? 0;
      // Mirror Latchflo's own per-class rules so a bad split fails here, naming
      // the class, rather than at pool creation naming a wire path.
      validateUnlentSlice({
        label: `${name}.${admissionClass}.globalUnlentProtectedInFlightTokens`,
        unlentTokens,
        protectedTokens: limits.globalProtectedInFlightTokens,
        contract: restoration,
        lendingEnabled: true,
      });
      if (!Number.isSafeInteger(unlentConcurrent) || unlentConcurrent < 0) {
        throw new Error(
          `${name}.${admissionClass}.globalUnlentProtectedConcurrent must be a non-negative integer`,
        );
      }
      if (unlentConcurrent > limits.globalProtectedConcurrent) {
        throw new Error(
          `${name}.${admissionClass}.globalUnlentProtectedConcurrent cannot exceed ` +
            "globalProtectedConcurrent",
        );
      }
      return [
        admissionClass,
        {
          ...limits,
          ...(unlentConcurrent > 0
            ? { globalUnlentProtectedConcurrent: unlentConcurrent }
            : {}),
          globalUnlentProtectedInFlightTokens: unlentTokens,
        },
      ];
    }),
  );

  const floorConcurrent = Object.values(policy.classes)
    .reduce((sum, limits) => sum + limits.globalProtectedConcurrent, 0);
  if (floorConcurrent > policy.physical.maxConcurrent) {
    throw new Error(
      `protected concurrency floors sum to ${floorConcurrent}, above the pool ceiling ` +
        `${policy.physical.maxConcurrent}; Latchflo cannot grant a partition it does not have`,
    );
  }
  const floorTokens = Object.values(policy.classes)
    .reduce((sum, limits) => sum + limits.globalProtectedInFlightTokens, 0);
  if (floorTokens > policy.physical.tokenBudget) {
    throw new Error(
      `protected token floors sum to ${floorTokens}, above the pool budget ${policy.physical.tokenBudget}`,
    );
  }

  return Object.freeze({
    name,
    globalMaxConcurrent: policy.physical.maxConcurrent,
    minimumGrantMaxConcurrent: policy.physical.minimumGrantMaxConcurrent,
    maxQueuePerAgent: 0,
    globalTokenBudget: policy.physical.tokenBudget,
    minimumGrantTokenBudget: policy.physical.minimumGrantTokenBudget,
    globalHighPriorityReserve: 0,
    safetyReservePercent: 0,
    grantTtlMs,
    admissionClassLimits: classes,
    ...(lending
      ? {
          admissionClassDemandPolicy: {
            enabled: true,
            reportStaleAfterMs: policy.lending.reportStaleAfterMs,
            idleAfterMs: policy.lending.idleAfterMs,
            restoration,
          },
        }
      : {}),
  });
}

/**
 * What each arm's configured mechanism entitles it to claim, in Latchflo's own
 * enforceability vocabulary.
 *
 * A non-lending arm has no restoration contract because it never lends, which
 * is a stronger position than any mechanism and is reported as such rather than
 * as a missing field.
 */
export function contentionRestorationClaim(armId: string) {
  const arm = contentionArm(armId);
  if (!arm.managed) return null;
  if (!arm.lending) {
    return Object.freeze({
      arm: armId,
      contract: null,
      // Not a mechanism and not an omission. A policy that never lends has
      // nothing to restore, which is stronger than any restoration contract and
      // is exactly the trade this arm is here to price.
      enforceability: Object.freeze({
        admissionSlots: "never-lent",
        upstreamCapacity: "never-lent",
      }),
      unlentProtectedConcurrent: Object.freeze(
        Object.fromEntries(
          Object.entries(CONTENTION_POLICY.classes).map(([admissionClass, limits]) => [
            admissionClass,
            limits.globalProtectedConcurrent,
          ]),
        ),
      ),
      unlentProtectedTokens: Object.freeze(
        Object.fromEntries(
          Object.entries(CONTENTION_POLICY.classes).map(([admissionClass, limits]) => [
            admissionClass,
            limits.globalProtectedInFlightTokens,
          ]),
        ),
      ),
      upstreamReclamation: "not-claimed",
    });
  }
  const { admissionClassDemandPolicy } = contentionPoolDefinition("probe", 60_000, {
    lending: true,
  });
  const contract = admissionClassDemandPolicy.restoration;
  return Object.freeze({
    arm: armId,
    contract,
    enforceability: restorationEnforceability(contract),
    unlentProtectedConcurrent: Object.freeze({ ...CONTENTION_POLICY.unlentProtectedConcurrent }),
    unlentProtectedTokens: Object.freeze({ ...CONTENTION_POLICY.unlentProtectedTokens }),
    /** Latchflo withholds the unlent slice; it never reclaims provider-side tokens. */
    upstreamReclamation: "not-claimed",
  });
}

/** Nominal per-class grant a single-agent pool must receive from Latchflo. */
export function nominalClassGrant(): NominalGrant {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(CONTENTION_POLICY.classes).map(([admissionClass, limits]) => [
        admissionClass,
        Object.freeze({
          protectedConcurrent: limits.globalProtectedConcurrent,
          maxConcurrent: limits.globalMaxConcurrent,
          protectedInFlightTokens: limits.globalProtectedInFlightTokens,
          maxInFlightTokens: limits.globalMaxInFlightTokens,
        }),
      ]),
    ),
  );
}
