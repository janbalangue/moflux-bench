import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DEFAULT_CAPACITY_GROUP_NAME,
  buildDemandAwareCapacityGroup,
  capacityGroupRestorationClaim,
} from "../demo/capacity-group-lib.ts";
import type { CapacityGroupMemberOptions, CapacityGroupOptions, HeadroomLendingPolicy } from "../demo/capacity-group-lib.ts";
import { buildRestorationContract } from "../demo/restoration-contract-lib.ts";

const interactive: CapacityGroupMemberOptions = { pool: "sim-interactive", priority: 100, guaranteedMaxConcurrent: 28, guaranteedTokenBudget: 24_000 };
const batch: CapacityGroupMemberOptions = { pool: "sim-batch", priority: 10, guaranteedMaxConcurrent: 4, guaranteedTokenBudget: 40_000 };

/** The adaptive 28/4 group: a 32-slot, 64,000-token envelope split between the two pools. */
const options = (overrides: Partial<CapacityGroupOptions> = {}): CapacityGroupOptions => ({
  envelope: 32, tokenBudget: 64_000, reportStaleAfterMs: 6000, idleAfterMs: 3000, maxStarvationMs: 5000, interactive, batch, ...overrides,
});
const build = (overrides?: Partial<CapacityGroupOptions>) => () => buildDemandAwareCapacityGroup(options(overrides));

const objective = { admissionSlots: { releaseMechanism: "lease_safe_handoff", sloMs: 30_000 }, upstreamCapacity: { releaseMechanism: "non_preemptive", sloMs: 30_000 } };
const unlentContract = buildRestorationContract({ tokenAware: true, upstreamMechanism: "unlent_floor", upstreamTokenSloMs: 45_000 });
const headroom: HeadroomLendingPolicy = { minConcurrentHeadroom: 4, minTokenHeadroom: 4000, demandingSustainMs: 3000, maxDemandingConcurrentLend: 2, maxDemandingTokenLend: 10_000 };

describe("buildDemandAwareCapacityGroup", () => {
  test("the group owns the whole envelope, and prices restoration per resource without being asked", () => {
    assert.equal(DEFAULT_CAPACITY_GROUP_NAME, "sim-workloads");
    assert.deepEqual(buildDemandAwareCapacityGroup(options()), {
      name: "sim-workloads",
      globalMaxConcurrent: 32,
      globalTokenBudget: 64_000,
      safetyReservePercent: 0,
      demandPolicy: { enabled: true, reportStaleAfterMs: 6000, idleAfterMs: 3000, maxStarvationMs: 5000, restoration: objective },
      members: [interactive, batch],
    });
  });

  test("a name and a contract that are given are used, and a null contract means the default one", () => {
    const slotsOnly = buildRestorationContract({ tokenAware: true, admissionSlotSloMs: 12_000, upstreamTokenSloMs: 20_000 });
    const named = buildDemandAwareCapacityGroup(options({ name: "other-group", restoration: slotsOnly }));
    assert.equal(named.name, "other-group");
    assert.equal(named.demandPolicy.restoration, slotsOnly);
    assert.deepEqual(buildDemandAwareCapacityGroup(options({ restoration: null })).demandPolicy.restoration, objective);
  });

  test("the smallest values each setting allows are accepted", () => {
    const group = buildDemandAwareCapacityGroup({
      envelope: 2, tokenBudget: 2, reportStaleAfterMs: 1000, idleAfterMs: 0, maxStarvationMs: 1000,
      interactive: { pool: "a", priority: 1, guaranteedMaxConcurrent: 1, guaranteedTokenBudget: 1 },
      batch: { pool: "b", priority: 0, guaranteedMaxConcurrent: 1, guaranteedTokenBudget: 1 },
    });
    assert.deepEqual(group.members.map((member) => member.priority), [1, 0]);
    assert.deepEqual(group.demandPolicy, { enabled: true, reportStaleAfterMs: 1000, idleAfterMs: 0, maxStarvationMs: 1000, restoration: objective });
  });

  test("a headroom policy stays on its member, with the demanding-state fields only when they are given", () => {
    const full = buildDemandAwareCapacityGroup(options({ interactive: { ...interactive, headroomLending: headroom } }));
    assert.deepEqual(full.members[0], { ...interactive, headroomLending: headroom });
    assert.notEqual(full.members[0].headroomLending, headroom);
    assert.equal(full.members[1].headroomLending, undefined);

    const idleOnly = buildDemandAwareCapacityGroup(options({ interactive: { ...interactive, headroomLending: { minConcurrentHeadroom: 0, minTokenHeadroom: 0 } } }));
    assert.deepEqual(idleOnly.members[0].headroomLending, { minConcurrentHeadroom: 0, minTokenHeadroom: 0 });
    assert.deepEqual(Object.keys(idleOnly.members[0]), ["pool", "priority", "guaranteedMaxConcurrent", "guaranteedTokenBudget", "headroomLending"]);
  });

  test("demanding-state lending needs its sustain time and both caps together", () => {
    const withHeadroom = (policy: HeadroomLendingPolicy) => build({ interactive: { ...interactive, headroomLending: policy } });
    const base = { minConcurrentHeadroom: 4, minTokenHeadroom: 4000 };
    assert.throws(withHeadroom({ ...base, demandingSustainMs: 3000 }),
      { message: "sim-interactive.headroomLending.maxDemandingConcurrentLend must be an integer of at least 1" });
    assert.throws(withHeadroom({ ...base, demandingSustainMs: 3000, maxDemandingConcurrentLend: 2 }),
      { message: "sim-interactive.headroomLending.maxDemandingTokenLend must be an integer of at least 1" });
    assert.throws(withHeadroom({ ...base, demandingSustainMs: 0, maxDemandingConcurrentLend: 2, maxDemandingTokenLend: 10_000 }),
      { message: "sim-interactive.headroomLending.demandingSustainMs must be an integer of at least 1" });
    for (const caps of [{ maxDemandingConcurrentLend: 2 }, { maxDemandingTokenLend: 10_000 }]) {
      assert.throws(withHeadroom({ ...base, ...caps }), { message: "sim-interactive.headroomLending demanding lend caps require demandingSustainMs" });
    }
    assert.throws(withHeadroom({ ...headroom, minConcurrentHeadroom: -1 }),
      { message: "sim-interactive.headroomLending.minConcurrentHeadroom must be an integer of at least 0" });
    assert.throws(withHeadroom({ ...headroom, minTokenHeadroom: 0.5 }),
      { message: "sim-interactive.headroomLending.minTokenHeadroom must be an integer of at least 0" });
  });

  test("an unlent slice is carried when the contract withholds one, and only then", () => {
    const group = buildDemandAwareCapacityGroup(options({
      restoration: unlentContract,
      interactive: { ...interactive, unlentTokenBudget: 12_000 },
      batch: { ...batch, unlentTokenBudget: 8_000 },
    }));
    assert.deepEqual(group.members, [{ ...interactive, unlentTokenBudget: 12_000 }, { ...batch, unlentTokenBudget: 8_000 }]);
    assert.equal(group.demandPolicy.restoration, unlentContract);
    // Without an unlent floor a zero or missing slice leaves no field behind.
    const plain = buildDemandAwareCapacityGroup(options({ interactive: { ...interactive, unlentTokenBudget: 0 }, batch: { ...batch, unlentTokenBudget: null } }));
    assert.deepEqual(plain.members, [interactive, batch]);

    assert.throws(build({ batch: { ...batch, unlentTokenBudget: 8_000 } }),
      { message: 'sim-batch.unlentTokenBudget requires restoration.upstreamCapacity.releaseMechanism="unlent_floor"' });
    assert.throws(build({ restoration: unlentContract, batch: { ...batch, unlentTokenBudget: 8_000 } }),
      { message: "sim-interactive.unlentTokenBudget must be positive when restoration.upstreamCapacity uses unlent_floor" });
    assert.throws(build({ restoration: unlentContract, interactive: { ...interactive, unlentTokenBudget: 24_001 }, batch: { ...batch, unlentTokenBudget: 1 } }),
      { message: "sim-interactive.unlentTokenBudget (24001) cannot exceed the protected token floor it is carved from (24000)" });
    // Withholding every guaranteed token is a static split, not a lending policy.
    assert.throws(build({ restoration: unlentContract, interactive: { ...interactive, unlentTokenBudget: 24_000 }, batch: { ...batch, unlentTokenBudget: 40_000 } }),
      { message: "unlent token floors total 64000 of 64000 guaranteed tokens, leaving nothing lendable; this is a static split, not a lending policy" });
    assert.equal(build({ restoration: unlentContract, interactive: { ...interactive, unlentTokenBudget: 24_000 }, batch: { ...batch, unlentTokenBudget: 39_999 } })().members[1].unlentTokenBudget, 39_999);
  });

  test("refuses a setting that is not a whole number of at least its minimum", () => {
    assert.throws(build({ envelope: 0 }), { message: "envelope must be an integer of at least 1" });
    assert.throws(build({ envelope: 31.5 }), { message: "envelope must be an integer of at least 1" });
    assert.throws(build({ tokenBudget: 0 }), { message: "tokenBudget must be an integer of at least 1" });
    assert.throws(build({ reportStaleAfterMs: 999 }), { message: "reportStaleAfterMs must be an integer of at least 1000" });
    assert.throws(build({ idleAfterMs: -1 }), { message: "idleAfterMs must be an integer of at least 0" });
    assert.throws(build({ maxStarvationMs: 999 }), { message: "maxStarvationMs must be an integer of at least 1000" });
    assert.throws(build({ interactive: { ...interactive, priority: -1 } }), { message: "sim-interactive.priority must be an integer of at least 0" });
    assert.throws(build({ batch: { ...batch, guaranteedMaxConcurrent: 0 } }), { message: "sim-batch.guaranteedMaxConcurrent must be an integer of at least 1" });
    assert.throws(build({ batch: { ...batch, guaranteedTokenBudget: Number.NaN } }), { message: "sim-batch.guaranteedTokenBudget must be an integer of at least 1" });
  });

  test("refuses a member without a pool, guarantees beyond the envelope, and equal priorities", () => {
    assert.throws(build({ interactive: { ...interactive, pool: "" } }), { message: "member 1 requires a pool" });
    assert.throws(build({ batch: { ...batch, pool: "" } }), { message: "member 2 requires a pool" });
    assert.throws(build({ batch: { ...batch, guaranteedMaxConcurrent: 5 } }), { message: "capacity-group guarantees 33 slots but the envelope is 32" });
    assert.throws(build({ batch: { ...batch, guaranteedTokenBudget: 40_001 } }), { message: "capacity-group guarantees 64001 tokens but the envelope is 64000" });
    assert.throws(build({ batch: { ...batch, priority: 100 } }), { message: "capacity-group priorities must be unique" });
  });

  test("refuses a contract that says nothing about upstream tokens", () => {
    assert.throws(build({ restoration: buildRestorationContract({ tokenAware: false }) }),
      { message: "a token-aware capacity group requires restoration.upstreamCapacity" });
  });
});

describe("capacityGroupRestorationClaim", () => {
  test("an objective contract claims no enforcement and names no unlent slice", () => {
    const claim = capacityGroupRestorationClaim(buildDemandAwareCapacityGroup(options()));
    assert.deepEqual(claim, {
      contract: objective,
      enforceability: { admissionSlots: "objective", upstreamCapacity: "objective" },
      unlentTokenBudgetByPool: {},
      upstreamReclamation: "not-claimed",
    });
  });

  test("an unlent floor is allocation-enforced, and reclaiming in-flight tokens is still not claimed", () => {
    const group = buildDemandAwareCapacityGroup(options({
      restoration: unlentContract,
      interactive: { ...interactive, unlentTokenBudget: 12_000 },
      batch: { ...batch, unlentTokenBudget: 8_000 },
    }));
    const claim = capacityGroupRestorationClaim(group);
    assert.equal(claim?.contract, unlentContract);
    assert.deepEqual(claim?.enforceability, { admissionSlots: "objective", upstreamCapacity: "unlent_floor" });
    assert.deepEqual(claim?.unlentTokenBudgetByPool, { "sim-interactive": 12_000, "sim-batch": 8_000 });
    assert.equal(claim?.upstreamReclamation, "not-claimed");
    assert.ok(Object.isFrozen(claim) && Object.isFrozen(claim?.unlentTokenBudgetByPool) && Object.isFrozen(claim?.enforceability));
  });

  test("reads a group saved in a record: slices of zero or null are left out, and members may be missing", () => {
    const saved = { demandPolicy: { restoration: { upstreamCapacity: { releaseMechanism: "unlent_floor" } } } };
    assert.deepEqual(capacityGroupRestorationClaim({
      ...saved, members: [{ pool: "a", unlentTokenBudget: 0 }, { pool: "b", unlentTokenBudget: null }, { pool: "c" }, { pool: "d", unlentTokenBudget: 5 }],
    })?.unlentTokenBudgetByPool, { d: 5 });
    assert.deepEqual(capacityGroupRestorationClaim(saved)?.unlentTokenBudgetByPool, {});
    assert.deepEqual(capacityGroupRestorationClaim({ ...saved, members: null })?.unlentTokenBudgetByPool, {});
    // A contract without an upstream part supports a claim about admission slots only.
    assert.deepEqual(capacityGroupRestorationClaim({ demandPolicy: { restoration: {} } })?.enforceability, { admissionSlots: "objective" });
  });

  test("there is no claim without a restoration contract", () => {
    assert.equal(capacityGroupRestorationClaim(null), null);
    assert.equal(capacityGroupRestorationClaim(undefined), null);
    assert.equal(capacityGroupRestorationClaim({}), null);
    assert.equal(capacityGroupRestorationClaim({ demandPolicy: null }), null);
    assert.equal(capacityGroupRestorationClaim({ demandPolicy: {} }), null);
  });
});
