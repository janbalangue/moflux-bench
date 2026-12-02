/**
 * capacity-group-lib.ts — the Latchflo 0.15.0 demand-aware capacity group a
 * lending run configures, and the restoration claim that configuration
 * supports.
 *
 * Kept separate from presenter orchestration so the safety contract can be
 * tested without Docker or licensed images. `lending-evidence-lib.ts`
 * interprets what the controller then did with the group.
 */

import {
  buildRestorationContract,
  restorationEnforceability,
  usesUnlentFloor,
  validateUnlentSlice,
} from "./restoration-contract-lib.ts";
import type { RestorationContract, UpstreamContract } from "./restoration-contract-lib.ts";

/**
 * A member's headroom lending policy. The three demanding-state fields are
 * given together or not at all, which the builder checks.
 */
export interface HeadroomLendingPolicy {
  minConcurrentHeadroom: number;
  minTokenHeadroom: number;
  demandingSustainMs?: number;
  maxDemandingConcurrentLend?: number;
  maxDemandingTokenLend?: number;
}

/** One pool's guarantees in a capacity group, as a caller states them. */
export interface CapacityGroupMemberOptions {
  pool: string;
  priority: number;
  guaranteedMaxConcurrent: number;
  guaranteedTokenBudget: number;
  /** Tokens of the floor that are never lent. Every member needs some once the contract uses `unlent_floor`. */
  unlentTokenBudget?: number | null;
  headroomLending?: HeadroomLendingPolicy;
}

/** A member as the group carries it. The unlent slice appears only when it is positive. */
export type CapacityGroupMember = Omit<CapacityGroupMemberOptions, "unlentTokenBudget"> & {
  unlentTokenBudget?: number;
};

export interface CapacityGroupOptions {
  name?: string;
  /** The concurrency and the tokens the whole group may use. */
  envelope: number;
  tokenBudget: number;
  interactive: CapacityGroupMemberOptions;
  batch: CapacityGroupMemberOptions;
  reportStaleAfterMs: number;
  idleAfterMs: number;
  maxStarvationMs: number;
  /** Left out, the group gets the contract Latchflo migrates a pre-0.14 policy to. */
  restoration?: Readonly<RestorationContract> | null;
}

/** A capacity group as Latchflo takes it. */
export interface DemandAwareCapacityGroup {
  name: string;
  globalMaxConcurrent: number;
  globalTokenBudget: number;
  safetyReservePercent: number;
  demandPolicy: {
    enabled: boolean;
    reportStaleAfterMs: number;
    idleAfterMs: number;
    maxStarvationMs: number;
    restoration: Readonly<RestorationContract>;
  };
  members: CapacityGroupMember[];
}

/**
 * The parts of a capacity group the restoration claim reads. A group built
 * here satisfies it, and so does one read back from a published record.
 */
export interface CapacityGroupClaimSource<Contract extends UpstreamContract> {
  demandPolicy?: { restoration?: Contract } | null;
  members?: readonly { pool: string; unlentTokenBudget?: number | null }[] | null;
}

export const DEFAULT_CAPACITY_GROUP_NAME = "sim-workloads";

const isSafeInteger = (value: unknown): value is number => Number.isSafeInteger(value);

function finiteInteger(value: unknown, label: string, minimum = 0): number {
  if (!isSafeInteger(value) || value < minimum) {
    throw new Error(`${label} must be an integer of at least ${minimum}`);
  }
  return value;
}

export function buildDemandAwareCapacityGroup({
  name = DEFAULT_CAPACITY_GROUP_NAME,
  envelope,
  tokenBudget,
  interactive,
  batch,
  reportStaleAfterMs,
  idleAfterMs,
  maxStarvationMs,
  restoration,
}: CapacityGroupOptions): DemandAwareCapacityGroup {
  finiteInteger(envelope, "envelope", 1);
  finiteInteger(tokenBudget, "tokenBudget", 1);
  finiteInteger(reportStaleAfterMs, "reportStaleAfterMs", 1000);
  finiteInteger(idleAfterMs, "idleAfterMs", 0);
  finiteInteger(maxStarvationMs, "maxStarvationMs", 1000);

  // Latchflo 0.15.0 rejects an enabled lending policy that does not price
  // restoration per resource. A caller that says nothing gets the contract
  // Latchflo itself migrates a pre-0.14 policy to, so the historical
  // non-preemptive behavior stays reproducible by default rather than
  // silently acquiring an unlent floor.
  const restorationContract =
    restoration ?? buildRestorationContract({ tokenAware: true });
  if (restorationContract.upstreamCapacity === undefined) {
    throw new Error(
      "a token-aware capacity group requires restoration.upstreamCapacity",
    );
  }

  const members = [interactive, batch].map((member, index): CapacityGroupMember => {
    if (!member?.pool) throw new Error(`member ${index + 1} requires a pool`);
    finiteInteger(member.priority, `${member.pool}.priority`, 0);
    finiteInteger(member.guaranteedMaxConcurrent, `${member.pool}.guaranteedMaxConcurrent`, 1);
    finiteInteger(member.guaranteedTokenBudget, `${member.pool}.guaranteedTokenBudget`, 1);
    const headroom = member.headroomLending;
    if (headroom !== undefined) {
      finiteInteger(headroom.minConcurrentHeadroom, `${member.pool}.headroomLending.minConcurrentHeadroom`, 0);
      finiteInteger(headroom.minTokenHeadroom, `${member.pool}.headroomLending.minTokenHeadroom`, 0);
      const activeDemandConfigured = headroom.demandingSustainMs !== undefined;
      const activeDemandCapsConfigured =
        headroom.maxDemandingConcurrentLend !== undefined || headroom.maxDemandingTokenLend !== undefined;
      if (activeDemandConfigured) {
        finiteInteger(headroom.demandingSustainMs, `${member.pool}.headroomLending.demandingSustainMs`, 1);
        finiteInteger(
          headroom.maxDemandingConcurrentLend,
          `${member.pool}.headroomLending.maxDemandingConcurrentLend`,
          1,
        );
        finiteInteger(headroom.maxDemandingTokenLend, `${member.pool}.headroomLending.maxDemandingTokenLend`, 1);
      } else if (activeDemandCapsConfigured) {
        throw new Error(`${member.pool}.headroomLending demanding lend caps require demandingSustainMs`);
      }
    }
    // The unlent slice is the only allocation-enforced part of a token floor.
    // Latchflo requires one on every token-carrying member once the group uses
    // `unlent_floor`, and rejects one otherwise, so validate both directions.
    const unlentTokenBudget = validateUnlentSlice({
      label: `${member.pool}.unlentTokenBudget`,
      unlentTokens: member.unlentTokenBudget,
      protectedTokens: member.guaranteedTokenBudget,
      contract: restorationContract,
      lendingEnabled: true,
    });

    return {
      pool: member.pool,
      priority: member.priority,
      guaranteedMaxConcurrent: member.guaranteedMaxConcurrent,
      guaranteedTokenBudget: member.guaranteedTokenBudget,
      ...(unlentTokenBudget > 0 ? { unlentTokenBudget } : {}),
      ...(headroom === undefined
        ? {}
        : {
            headroomLending: {
              minConcurrentHeadroom: headroom.minConcurrentHeadroom,
              minTokenHeadroom: headroom.minTokenHeadroom,
              ...(headroom.demandingSustainMs === undefined
                ? {}
                : { demandingSustainMs: headroom.demandingSustainMs }),
              ...(headroom.maxDemandingConcurrentLend === undefined
                ? {}
                : { maxDemandingConcurrentLend: headroom.maxDemandingConcurrentLend }),
              ...(headroom.maxDemandingTokenLend === undefined
                ? {}
                : { maxDemandingTokenLend: headroom.maxDemandingTokenLend }),
            },
          }),
    };
  });

  const guaranteedConcurrent = members.reduce((sum, member) => sum + member.guaranteedMaxConcurrent, 0);
  const guaranteedTokens = members.reduce((sum, member) => sum + member.guaranteedTokenBudget, 0);
  if (guaranteedConcurrent > envelope) {
    throw new Error(`capacity-group guarantees ${guaranteedConcurrent} slots but the envelope is ${envelope}`);
  }
  if (guaranteedTokens > tokenBudget) {
    throw new Error(`capacity-group guarantees ${guaranteedTokens} tokens but the envelope is ${tokenBudget}`);
  }
  if (members[0].priority === members[1].priority) {
    throw new Error("capacity-group priorities must be unique");
  }
  // An unlent floor that covers the whole envelope is a static split wearing a
  // lending policy's clothes. Latchflo would accept it; it would just never
  // lend anything, and the run would publish a null result as if the mechanism
  // had been tested.
  if (usesUnlentFloor(restorationContract)) {
    const unlentTokens = members.reduce(
      (sum, member) => sum + (member.unlentTokenBudget ?? 0),
      0,
    );
    if (unlentTokens >= guaranteedTokens) {
      throw new Error(
        `unlent token floors total ${unlentTokens} of ${guaranteedTokens} guaranteed tokens, ` +
          "leaving nothing lendable; this is a static split, not a lending policy",
      );
    }
  }

  return {
    name,
    globalMaxConcurrent: envelope,
    globalTokenBudget: tokenBudget,
    safetyReservePercent: 0,
    demandPolicy: {
      enabled: true,
      reportStaleAfterMs,
      idleAfterMs,
      maxStarvationMs,
      restoration: restorationContract,
    },
    members,
  };
}

/**
 * The enforceability this group's configuration entitles a result to claim.
 *
 * Published separately from the group itself so an evidence record states what
 * each resource's mechanism can actually guarantee, rather than leaving a
 * reader to infer "protected" means "reclaimable".
 */
export function capacityGroupRestorationClaim<Contract extends UpstreamContract>(
  group: CapacityGroupClaimSource<Contract> | null | undefined,
) {
  const contract = group?.demandPolicy?.restoration;
  if (!group || contract === undefined) return null;
  const unlentByPool = Object.fromEntries(
    (group.members ?? [])
      .filter((member) => (member.unlentTokenBudget ?? 0) > 0)
      .map((member) => [member.pool, member.unlentTokenBudget]),
  );
  return Object.freeze({
    contract,
    enforceability: restorationEnforceability(contract),
    unlentTokenBudgetByPool: Object.freeze(unlentByPool),
    /**
     * Deliberately explicit. `unlent_floor` means Latchflo never hands the
     * slice to a borrower; it does not mean tokens already in flight at the
     * provider can be reclaimed.
     */
    upstreamReclamation: "not-claimed",
  });
}
