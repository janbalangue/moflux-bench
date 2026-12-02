export const TYR_CHAT_METADATA_TOKENS = 8;
export const INITIAL_ESTIMATOR_CHARS_PER_TOKEN = 4;

/** A headroom lending policy, as Latchflo takes it on a capacity-group member. */
export interface HeadroomProfile {
  minConcurrentHeadroom: number;
  minTokenHeadroom: number;
  demandingSustainMs: number;
  maxDemandingConcurrentLend: number;
  maxDemandingTokenLend: number;
}

/**
 * Headroom-aware capacity profiles: the protected adaptive 28/4 policy plus a
 * sustained, capped interactive-to-batch lend while both classes demand.
 *
 * Each name fixes every value, so a profile name in a saved result identifies
 * exactly one policy. A new policy gets a new name rather than a changed one.
 *
 * Callers look a profile up by whatever name they were given, so a name that
 * is not listed reads as undefined.
 */
export const HEADROOM_PROFILES: Readonly<Record<string, Readonly<HeadroomProfile> | undefined>> = Object.freeze({
  "adaptive-headroom-28-4": Object.freeze({
    minConcurrentHeadroom: 4,
    minTokenHeadroom: 4000,
    demandingSustainMs: 3000,
    maxDemandingConcurrentLend: 2,
    maxDemandingTokenLend: 10_000,
  }),
  /**
   * One lent slot instead of two, kept as a published negative result. The
   * lent tokens fund one extra batch reservation under either cap, so this
   * profile adds about one batch stream, like the two-slot profile, and failed
   * the same interactive p95 limit. See results/curated/README.md.
   */
  "adaptive-headroom-28-4-lend1": Object.freeze({
    minConcurrentHeadroom: 4,
    minTokenHeadroom: 4000,
    demandingSustainMs: 3000,
    maxDemandingConcurrentLend: 1,
    maxDemandingTokenLend: 10_000,
  }),
});

/** How many tokens one request of a fixed shape can reserve. */
export interface ReservationBounds {
  /** What the estimator reserves before it has seen the provider's counts. */
  initial: number;
  /** The most the adapted estimator reserves for this shape. */
  adaptiveCeiling: number;
  /** The larger of the two: what a local grant must cover. */
  requiredLocalGrant: number;
}

export function reservationBounds({
  inputChars,
  maxTokens,
  providerInputCharRatio = 3.6,
  providerInputJitter = 0.04,
}: {
  inputChars: number;
  maxTokens: number;
  providerInputCharRatio?: number;
  providerInputJitter?: number;
}): ReservationBounds {
  const initial =
    Math.ceil(inputChars / INITIAL_ESTIMATOR_CHARS_PER_TOKEN) +
    TYR_CHAT_METADATA_TOKENS +
    maxTokens;
  const adaptiveCeiling =
    Math.ceil((inputChars / providerInputCharRatio) * (1 + providerInputJitter)) +
    TYR_CHAT_METADATA_TOKENS +
    maxTokens;
  return {
    initial,
    adaptiveCeiling,
    requiredLocalGrant: Math.max(initial, adaptiveCeiling),
  };
}

/** The share of `total` that partition `index` of `parts` receives; earlier partitions take the remainder. */
export function splitInteger(total: number, parts: number, index: number): number {
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new Error("total must be a non-negative safe integer");
  }
  if (!Number.isInteger(parts) || parts < 1) {
    throw new Error("parts must be a positive integer");
  }
  if (!Number.isInteger(index) || index < 0 || index >= parts) {
    throw new Error("index must identify one partition");
  }
  const base = Math.floor(total / parts);
  return base + (index < total % parts ? 1 : 0);
}

export function minimumLocalGrant(globalLimit: number, agentCount: number): number {
  return splitInteger(globalLimit, agentCount, agentCount - 1);
}

/** A pool's fleet-wide limits and the agents they are split across. */
export interface CapacityPool {
  name: string;
  maxConcurrent: number;
  tokenBudget: number;
  agentCount: number;
}

/** The tokens one request can need from an agent's local grant. */
export interface LocalGrantRequirement {
  requiredLocalGrant: number;
}

/** One agent's share of a pool, and how many of its slots its tokens can fund. */
export interface LocalGrant {
  index: number;
  maxConcurrent: number;
  tokenBudget: number;
  tokenFunded: number;
  effective: number;
}

export interface FundedConcurrency {
  funded: number;
  /** Configured slots that no agent's tokens can fund. */
  stranded: number;
  local: LocalGrant[];
}

export function fundedConcurrency(
  pool: Pick<CapacityPool, "maxConcurrent" | "tokenBudget" | "agentCount">,
  requirement: LocalGrantRequirement,
): FundedConcurrency {
  let funded = 0;
  const local: LocalGrant[] = [];
  for (let index = 0; index < pool.agentCount; index += 1) {
    const maxConcurrent = splitInteger(pool.maxConcurrent, pool.agentCount, index);
    const tokenBudget = splitInteger(pool.tokenBudget, pool.agentCount, index);
    const tokenFunded = Math.floor(tokenBudget / requirement.requiredLocalGrant);
    const effective = Math.min(maxConcurrent, tokenFunded);
    funded += effective;
    local.push({ index, maxConcurrent, tokenBudget, tokenFunded, effective });
  }
  return { funded, stranded: pool.maxConcurrent - funded, local };
}

/** A pool as it was given, with what validation worked out about it. */
export type ResolvedPool<Pool, Requirement> = Pool & {
  minimumLocalConcurrencyGrant: number;
  minimumLocalTokenGrant: number;
  tokenFundedConcurrency: number;
  strandedConcurrency: number;
  localGrants: LocalGrant[];
  reservation: Requirement;
};

export function validateCapacityPlan<Pool extends CapacityPool, Requirement extends LocalGrantRequirement>({
  pools,
  requirements,
  requireFullyFundedConcurrency = true,
}: {
  pools: readonly Pool[];
  /** Each pool's reservation requirement, by pool name. */
  requirements: Readonly<Record<string, Requirement | undefined>>;
  requireFullyFundedConcurrency?: boolean;
}): ResolvedPool<Pool, Requirement>[] {
  const resolved: ResolvedPool<Pool, Requirement>[] = [];
  for (const pool of pools) {
    const requirement = requirements[pool.name];
    if (!requirement) throw new Error(`missing reservation requirement for ${pool.name}`);
    const localTokenGrant = minimumLocalGrant(pool.tokenBudget, pool.agentCount);
    const localConcurrencyGrant = minimumLocalGrant(pool.maxConcurrent, pool.agentCount);
    if (localConcurrencyGrant < 1) {
      throw new Error(
        `${pool.name} has ${pool.maxConcurrent} fleet concurrency across ${pool.agentCount} agents, ` +
          "leaving at least one agent with no usable slot",
      );
    }
    if (localTokenGrant < requirement.requiredLocalGrant) {
      throw new Error(
        `${pool.name} has ${pool.tokenBudget} fleet tokens across ${pool.agentCount} agents ` +
          `(minimum local grant ${localTokenGrant}), but one request can require ` +
          `${requirement.requiredLocalGrant} tokens. Increase that pool's token share, reduce the request, ` +
          "or register fewer agents for the pool.",
      );
    }
    const feasibility = fundedConcurrency(pool, requirement);
    if (requireFullyFundedConcurrency && feasibility.funded < pool.maxConcurrent) {
      throw new Error(
        `${pool.name} configures ${pool.maxConcurrent} concurrency slots but its token allocation funds ` +
          `only ${feasibility.funded}; ${feasibility.stranded} slot${feasibility.stranded === 1 ? " is" : "s are"} ` +
          `stranded. Increase that pool's token budget, lower its concurrency, or explicitly change the request shape.`,
      );
    }
    resolved.push({
      ...pool,
      minimumLocalConcurrencyGrant: localConcurrencyGrant,
      minimumLocalTokenGrant: localTokenGrant,
      tokenFundedConcurrency: feasibility.funded,
      strandedConcurrency: feasibility.stranded,
      localGrants: feasibility.local,
      reservation: requirement,
    });
  }
  return resolved;
}
