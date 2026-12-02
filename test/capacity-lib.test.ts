import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  HEADROOM_PROFILES,
  INITIAL_ESTIMATOR_CHARS_PER_TOKEN,
  TYR_CHAT_METADATA_TOKENS,
  fundedConcurrency,
  minimumLocalGrant,
  reservationBounds,
  splitInteger,
  validateCapacityPlan,
} from "../demo/capacity-lib.ts";

const interactive = { initial: 708, adaptiveCeiling: 755, requiredLocalGrant: 755 };
const batch = { initial: 9008, adaptiveCeiling: 9942, requiredLocalGrant: 9942 };
const requirements = { "sim-interactive": interactive, "sim-batch": batch };

/** Two pools as `[maxConcurrent, tokenBudget, agentCount]`. */
const pools = (a: [number, number, number], b: [number, number, number]) => [
  { name: "sim-interactive", maxConcurrent: a[0], tokenBudget: a[1], agentCount: a[2], priority: 100 },
  { name: "sim-batch", maxConcurrent: b[0], tokenBudget: b[1], agentCount: b[2], priority: 10 },
];

describe("HEADROOM_PROFILES", () => {
  test("each published profile name keeps its policy", () => {
    assert.deepEqual([TYR_CHAT_METADATA_TOKENS, INITIAL_ESTIMATOR_CHARS_PER_TOKEN], [8, 4]);
    assert.deepEqual(HEADROOM_PROFILES, {
      "adaptive-headroom-28-4": {
        minConcurrentHeadroom: 4, minTokenHeadroom: 4000, demandingSustainMs: 3000, maxDemandingConcurrentLend: 2, maxDemandingTokenLend: 10_000,
      },
      "adaptive-headroom-28-4-lend1": {
        minConcurrentHeadroom: 4, minTokenHeadroom: 4000, demandingSustainMs: 3000, maxDemandingConcurrentLend: 1, maxDemandingTokenLend: 10_000,
      },
    });
    assert.ok(Object.isFrozen(HEADROOM_PROFILES));
    assert.ok(Object.isFrozen(HEADROOM_PROFILES["adaptive-headroom-28-4"]));
  });

  test("a name that is not a profile reads as undefined", () => {
    assert.equal(HEADROOM_PROFILES.absent, undefined);
  });
});

describe("reservationBounds", () => {
  test("bounds the canonical request shapes", () => {
    assert.deepEqual(reservationBounds({ inputChars: 1200, maxTokens: 400 }), interactive);
    assert.deepEqual(reservationBounds({ inputChars: 24000, maxTokens: 3000 }), batch);
  });

  test("an empty request still reserves the chat metadata", () => {
    assert.deepEqual(reservationBounds({ inputChars: 0, maxTokens: 0 }), { initial: 8, adaptiveCeiling: 8, requiredLocalGrant: 8 });
  });

  test("the provider's ratio and jitter set the adaptive ceiling", () => {
    assert.deepEqual(
      reservationBounds({ inputChars: 1, maxTokens: 1, providerInputCharRatio: 1, providerInputJitter: 0 }),
      { initial: 10, adaptiveCeiling: 10, requiredLocalGrant: 10 },
    );
    assert.deepEqual(
      reservationBounds({ inputChars: 7, maxTokens: 3, providerInputCharRatio: 10, providerInputJitter: 0.5 }),
      { initial: 13, adaptiveCeiling: 13, requiredLocalGrant: 13 },
    );
    assert.deepEqual(
      reservationBounds({ inputChars: 100, maxTokens: 5, providerInputCharRatio: undefined, providerInputJitter: undefined }),
      { initial: 38, adaptiveCeiling: 42, requiredLocalGrant: 42 },
    );
  });
});

describe("splitInteger", () => {
  test("gives the remainder to the earlier partitions", () => {
    assert.deepEqual([0, 1, 2].map((index) => splitInteger(10, 3, index)), [4, 3, 3]);
    assert.equal(splitInteger(0, 1, 0), 0);
    assert.equal(splitInteger(7, 7, 6), 1);
    assert.deepEqual([4, 5].map((index) => splitInteger(5, 8, index)), [1, 0]);
  });

  test("refuses a total, a part count or an index it cannot split by", () => {
    for (const total of [-1, 1.5, 2 ** 53]) assert.throws(() => splitInteger(total, 1, 0), { message: "total must be a non-negative safe integer" });
    for (const parts of [0, 1.5]) assert.throws(() => splitInteger(10, parts, 0), { message: "parts must be a positive integer" });
    for (const index of [3, -1, 0.5]) assert.throws(() => splitInteger(10, 3, index), { message: "index must identify one partition" });
  });
});

describe("minimumLocalGrant", () => {
  test("is the last agent's share, the smallest one", () => {
    assert.equal(minimumLocalGrant(30000, 4), 7500);
    assert.equal(minimumLocalGrant(31, 4), 7);
    assert.equal(minimumLocalGrant(10000, 1), 10000);
    assert.equal(minimumLocalGrant(3, 4), 0);
    assert.throws(() => minimumLocalGrant(10, 0), { message: "parts must be a positive integer" });
  });
});

describe("fundedConcurrency", () => {
  test("counts the slots each agent's tokens can fund", () => {
    assert.deepEqual(fundedConcurrency({ maxConcurrent: 31, tokenBudget: 30000, agentCount: 4 }, interactive), {
      funded: 31,
      stranded: 0,
      local: [
        { index: 0, maxConcurrent: 8, tokenBudget: 7500, tokenFunded: 9, effective: 8 },
        { index: 1, maxConcurrent: 8, tokenBudget: 7500, tokenFunded: 9, effective: 8 },
        { index: 2, maxConcurrent: 8, tokenBudget: 7500, tokenFunded: 9, effective: 8 },
        { index: 3, maxConcurrent: 7, tokenBudget: 7500, tokenFunded: 9, effective: 7 },
      ],
    });
  });

  test("slots without tokens behind them are stranded", () => {
    assert.deepEqual(fundedConcurrency({ maxConcurrent: 8, tokenBudget: 10000, agentCount: 1 }, batch), {
      funded: 1, stranded: 7, local: [{ index: 0, maxConcurrent: 8, tokenBudget: 10000, tokenFunded: 1, effective: 1 }],
    });
    assert.deepEqual(fundedConcurrency({ maxConcurrent: 4, tokenBudget: 40000, agentCount: 1 }, batch), {
      funded: 4, stranded: 0, local: [{ index: 0, maxConcurrent: 4, tokenBudget: 40000, tokenFunded: 4, effective: 4 }],
    });
    assert.deepEqual(fundedConcurrency({ maxConcurrent: 5, tokenBudget: 5, agentCount: 0 }, batch), { funded: 0, stranded: 5, local: [] });
  });
});

describe("validateCapacityPlan", () => {
  test("resolves the canonical 31/1 plan and keeps each pool's own fields", () => {
    const [first, second] = validateCapacityPlan({ pools: pools([31, 30000, 4], [1, 10000, 1]), requirements });
    assert.deepEqual(first, {
      name: "sim-interactive", maxConcurrent: 31, tokenBudget: 30000, agentCount: 4, priority: 100,
      minimumLocalConcurrencyGrant: 7,
      minimumLocalTokenGrant: 7500,
      tokenFundedConcurrency: 31,
      strandedConcurrency: 0,
      localGrants: [
        { index: 0, maxConcurrent: 8, tokenBudget: 7500, tokenFunded: 9, effective: 8 },
        { index: 1, maxConcurrent: 8, tokenBudget: 7500, tokenFunded: 9, effective: 8 },
        { index: 2, maxConcurrent: 8, tokenBudget: 7500, tokenFunded: 9, effective: 8 },
        { index: 3, maxConcurrent: 7, tokenBudget: 7500, tokenFunded: 9, effective: 7 },
      ],
      reservation: interactive,
    });
    assert.deepEqual(Object.keys(first), [
      "name", "maxConcurrent", "tokenBudget", "agentCount", "priority", "minimumLocalConcurrencyGrant", "minimumLocalTokenGrant",
      "tokenFundedConcurrency", "strandedConcurrency", "localGrants", "reservation",
    ]);
    assert.equal(first.priority, 100);
    assert.equal(second.reservation, batch);
    assert.deepEqual(
      [second.minimumLocalConcurrencyGrant, second.minimumLocalTokenGrant, second.tokenFundedConcurrency, second.strandedConcurrency],
      [1, 10000, 1, 0],
    );
  });

  test("resolves the 28/4 lending plan with nothing stranded", () => {
    const [first, second] = validateCapacityPlan({ pools: pools([28, 24000, 4], [4, 40000, 1]), requirements });
    assert.deepEqual(first.localGrants.map((grant) => grant.maxConcurrent), [7, 7, 7, 7]);
    assert.deepEqual([first.minimumLocalTokenGrant, first.tokenFundedConcurrency, second.tokenFundedConcurrency], [6000, 28, 4]);
    assert.equal(first.strandedConcurrency + second.strandedConcurrency, 0);
  });

  test("refuses slots the token budget cannot fund, unless told that is intended", () => {
    assert.throws(() => validateCapacityPlan({ pools: pools([24, 30000, 4], [8, 10000, 1]), requirements }), {
      message: "sim-batch configures 8 concurrency slots but its token allocation funds only 1; 7 slots are stranded. " +
        "Increase that pool's token budget, lower its concurrency, or explicitly change the request shape.",
    });
    assert.throws(() => validateCapacityPlan({ pools: pools([24, 30000, 4], [2, 10000, 1]), requirements }), {
      message: "sim-batch configures 2 concurrency slots but its token allocation funds only 1; 1 slot is stranded. " +
        "Increase that pool's token budget, lower its concurrency, or explicitly change the request shape.",
    });
    const [, stranded] = validateCapacityPlan({ pools: pools([24, 30000, 4], [8, 10000, 1]), requirements, requireFullyFundedConcurrency: false });
    assert.deepEqual([stranded.tokenFundedConcurrency, stranded.strandedConcurrency], [1, 7]);
  });

  test("refuses an agent with no slot or too few tokens for one request", () => {
    assert.throws(() => validateCapacityPlan({ pools: pools([31, 30000, 4], [1, 10000, 4]), requirements }), {
      message: "sim-batch has 1 fleet concurrency across 4 agents, leaving at least one agent with no usable slot",
    });
    assert.throws(() => validateCapacityPlan({ pools: pools([31, 30000, 4], [1, 9000, 1]), requirements }), {
      message: "sim-batch has 9000 fleet tokens across 1 agents (minimum local grant 9000), but one request can require 9942 tokens. " +
        "Increase that pool's token share, reduce the request, or register fewer agents for the pool.",
    });
  });

  test("refuses a pool with no reservation requirement", () => {
    assert.throws(
      () => validateCapacityPlan({ pools: pools([31, 30000, 4], [1, 10000, 1]), requirements: { "sim-interactive": interactive } }),
      { message: "missing reservation requirement for sim-batch" },
    );
    assert.deepEqual(validateCapacityPlan({ pools: [], requirements: {} }), []);
  });
});
