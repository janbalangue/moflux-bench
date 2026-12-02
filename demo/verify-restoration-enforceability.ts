#!/usr/bin/env node
/**
 * verify-restoration-enforceability.ts — executable coverage for the
 * Tyr 0.30.0 / Latchflo 0.15.0 restoration model.
 *
 * The Tyr fixtures in this file are not invented. They are the verbatim
 * `/stats` block, response headers, and 504 body produced by
 * `tyr-admission-controller:0.30.0` driven against a stalling upstream with
 * `borrowedAdmissionSlot.deadlineMs: 1200`, and the Latchflo shapes match what
 * `latchflo-control-plane:0.15.0` accepted and exposed. Keeping the real wire
 * shapes here is the point: a parser tested only against its author's guess
 * about a payload proves nothing about the payload.
 */

import assert from "node:assert/strict";
import {
  ADMISSION_SLOT_RELEASE_MECHANISM,
  BORROWED_ADMISSION_SLOT_RELEASE_MECHANISM,
  buildBorrowedAdmissionSlotPolicy,
  buildRestorationContract,
  latchfloUnlentConcurrencyExpected,
  latchfloUnlentFloorExpected,
  restorationEnforceability,
  tyrBorrowedSlotDeadlinesExpected,
  usesUnlentFloor,
  validateUnlentSlice,
} from "./restoration-contract-lib.ts";
import {
  BORROWED_ADMISSION_SLOT_DEADLINE_MS,
  TENANT_FAIRNESS_POLICY,
  tenantClassRestorationClaim,
  tenantPoolDefinition,
} from "./tenant-fairness-lib.ts";
import {
  buildDemandAwareCapacityGroup,
  capacityGroupRestorationClaim,
} from "./capacity-group-lib.ts";
import { checkRestorationEvidence } from "./verify-restoration-enforceability-evidence.ts";

// ── version gating ───────────────────────────────────────────────────

assert.equal(tyrBorrowedSlotDeadlinesExpected("0.30.0"), true);
assert.equal(tyrBorrowedSlotDeadlinesExpected("0.29.0"), false);
assert.equal(tyrBorrowedSlotDeadlinesExpected("0.31.2"), true);
assert.equal(tyrBorrowedSlotDeadlinesExpected("1.0.0"), true);
assert.equal(latchfloUnlentFloorExpected("0.15.0"), true);
assert.equal(latchfloUnlentFloorExpected("0.14.0"), false);
assert.equal(latchfloUnlentConcurrencyExpected("0.16.0"), true);
assert.equal(latchfloUnlentConcurrencyExpected("0.15.0"), false);
assert.equal(latchfloUnlentFloorExpected("0.13.1"), false);
// An unknown runtime is never credited with a capability.
assert.equal(tyrBorrowedSlotDeadlinesExpected(undefined), false);
assert.equal(latchfloUnlentFloorExpected("not-a-version"), false);
console.log("  ok  capability gates track the 0.30.0 / 0.15.0 boundaries");

// ── restoration contracts ────────────────────────────────────────────

const objectiveContract = buildRestorationContract({ tokenAware: true });
assert.equal(objectiveContract.admissionSlots.releaseMechanism, ADMISSION_SLOT_RELEASE_MECHANISM);
assert.equal(objectiveContract.upstreamCapacity?.releaseMechanism, "non_preemptive");
assert.deepEqual(restorationEnforceability(objectiveContract), {
  admissionSlots: "objective",
  upstreamCapacity: "objective",
});
assert.equal(usesUnlentFloor(objectiveContract), false);

const unlentContract = buildRestorationContract({
  tokenAware: true,
  upstreamMechanism: "unlent_floor",
  admissionSlotSloMs: 15_000,
  upstreamTokenSloMs: 15_000,
});
assert.deepEqual(restorationEnforceability(unlentContract), {
  admissionSlots: "objective",
  upstreamCapacity: "unlent_floor",
});
assert.equal(usesUnlentFloor(unlentContract), true);

// Latchflo omits the upstream contract entirely when no token resource exists,
// and rejects one that is supplied anyway.
const concurrencyOnly = buildRestorationContract({ tokenAware: false });
assert.equal(concurrencyOnly.upstreamCapacity, undefined);
assert.deepEqual(restorationEnforceability(concurrencyOnly), { admissionSlots: "objective" });
assert.throws(
  () => buildRestorationContract({ tokenAware: false, upstreamMechanism: "unlent_floor" }),
  /requires a protected token resource/,
);
assert.throws(
  () => buildRestorationContract({ tokenAware: true, upstreamMechanism: "preemptive" }),
  /releaseMechanism must be one of/,
);
assert.throws(
  () => buildRestorationContract({ tokenAware: true, admissionSlotSloMs: 0 }),
  /sloMs must be a positive integer/,
);
assert.throws(() => buildRestorationContract({}), /explicit tokenAware/);
console.log("  ok  restoration contracts mirror Latchflo 0.15.0 shape rules");

// ── unlent slice validation ──────────────────────────────────────────

assert.equal(
  validateUnlentSlice({
    label: "premium",
    unlentTokens: 4_000,
    protectedTokens: 8_000,
    contract: unlentContract,
    lendingEnabled: true,
  }),
  4_000,
);
assert.throws(
  () => validateUnlentSlice({
    label: "premium",
    unlentTokens: 9_000,
    protectedTokens: 8_000,
    contract: unlentContract,
    lendingEnabled: true,
  }),
  /cannot exceed the protected token floor/,
);
assert.throws(
  () => validateUnlentSlice({
    label: "premium",
    unlentTokens: 0,
    protectedTokens: 8_000,
    contract: unlentContract,
    lendingEnabled: true,
  }),
  /must be positive when restoration\.upstreamCapacity uses unlent_floor/,
);
// A slice on a non_preemptive contract is a configuration error, not a no-op:
// Latchflo would reject it, so it must not reach the wire.
assert.throws(
  () => validateUnlentSlice({
    label: "premium",
    unlentTokens: 4_000,
    protectedTokens: 8_000,
    contract: objectiveContract,
    lendingEnabled: true,
  }),
  /requires restoration\.upstreamCapacity\.releaseMechanism="unlent_floor"/,
);
console.log("  ok  unlent slices are rejected unless the mechanism supports them");

// ── capacity group wiring ────────────────────────────────────────────

const groupArgs = {
  envelope: 32,
  tokenBudget: 40_000,
  reportStaleAfterMs: 6_000,
  idleAfterMs: 3_000,
  maxStarvationMs: 5_000,
};
const objectiveGroup = buildDemandAwareCapacityGroup({
  ...groupArgs,
  interactive: { pool: "sim-interactive", priority: 100, guaranteedMaxConcurrent: 28, guaranteedTokenBudget: 24_000 },
  batch: { pool: "sim-batch", priority: 10, guaranteedMaxConcurrent: 4, guaranteedTokenBudget: 16_000 },
});
// Latchflo 0.15.0 refuses an enabled lending policy with no restoration
// contract, so the default must supply one rather than omitting the field.
assert.deepEqual(objectiveGroup.demandPolicy.restoration, {
  admissionSlots: { releaseMechanism: "lease_safe_handoff", sloMs: 30_000 },
  upstreamCapacity: { releaseMechanism: "non_preemptive", sloMs: 30_000 },
});
assert.equal(objectiveGroup.members[0].unlentTokenBudget, undefined);

const unlentGroup = buildDemandAwareCapacityGroup({
  ...groupArgs,
  restoration: unlentContract,
  interactive: {
    pool: "sim-interactive", priority: 100,
    guaranteedMaxConcurrent: 28, guaranteedTokenBudget: 24_000, unlentTokenBudget: 12_000,
  },
  batch: {
    pool: "sim-batch", priority: 10,
    guaranteedMaxConcurrent: 4, guaranteedTokenBudget: 16_000, unlentTokenBudget: 8_000,
  },
});
assert.equal(unlentGroup.members[0].unlentTokenBudget, 12_000);
assert.equal(unlentGroup.members[1].unlentTokenBudget, 8_000);
const groupClaim = capacityGroupRestorationClaim(unlentGroup);
assert.equal(groupClaim?.enforceability.upstreamCapacity, "unlent_floor");
assert.equal(groupClaim?.upstreamReclamation, "not-claimed");
assert.deepEqual(groupClaim?.unlentTokenBudgetByPool, {
  "sim-interactive": 12_000,
  "sim-batch": 8_000,
});

// Withholding the entire guarantee is a static split, not a lending policy.
assert.throws(
  () => buildDemandAwareCapacityGroup({
    ...groupArgs,
    restoration: unlentContract,
    interactive: {
      pool: "sim-interactive", priority: 100,
      guaranteedMaxConcurrent: 28, guaranteedTokenBudget: 24_000, unlentTokenBudget: 24_000,
    },
    batch: {
      pool: "sim-batch", priority: 10,
      guaranteedMaxConcurrent: 4, guaranteedTokenBudget: 16_000, unlentTokenBudget: 16_000,
    },
  }),
  /this is a static split, not a lending policy/,
);
console.log("  ok  demand-aware capacity groups carry a 0.15.0 restoration contract");

// ── tenant-fairness class policies ───────────────────────────────────

const adaptivePool = tenantPoolDefinition("sim-adaptive", 240_000, { classPolicy: "adaptive" });
assert.equal(
  adaptivePool.admissionClassDemandPolicy?.restoration?.upstreamCapacity?.releaseMechanism,
  "non_preemptive",
);
assert.ok(adaptivePool.admissionClassLimits);
assert.equal(adaptivePool.admissionClassLimits.premium.globalUnlentProtectedInFlightTokens, undefined);

const unlentPool = tenantPoolDefinition("sim-unlent", 240_000, { classPolicy: "unlent" });
assert.equal(
  unlentPool.admissionClassDemandPolicy?.restoration?.upstreamCapacity?.releaseMechanism,
  "unlent_floor",
);
assert.ok(unlentPool.admissionClassLimits);
assert.equal(unlentPool.admissionClassLimits.premium.globalUnlentProtectedInFlightTokens, 4_000);
assert.equal(unlentPool.admissionClassLimits.noisy.globalUnlentProtectedInFlightTokens, 18_000);
// The two arms differ only in the mechanism, so the numeric floors must match.
for (const admissionClass of ["premium", "noisy"] as const) {
  for (const field of [
    "globalProtectedConcurrent",
    "globalMaxConcurrent",
    "globalProtectedInFlightTokens",
    "globalMaxInFlightTokens",
  ] as const) {
    assert.equal(
      unlentPool.admissionClassLimits[admissionClass][field],
      adaptivePool.admissionClassLimits[admissionClass][field],
      `${admissionClass}.${field} must match the adaptive arm so the mechanism is the only variable`,
    );
  }
}
// Non-lending arms must not acquire a contract they never asked for.
for (const classPolicy of ["shared", "ceilings", "protected"]) {
  const pool = tenantPoolDefinition(`sim-${classPolicy}`, 240_000, { classPolicy });
  assert.equal(pool.admissionClassDemandPolicy, undefined);
  assert.equal(tenantClassRestorationClaim(classPolicy), null);
}
assert.throws(() => tenantPoolDefinition("x", 1_000, { classPolicy: "bogus" }), /unknown tenant-fairness/);

const unlentClaim = tenantClassRestorationClaim("unlent");
assert.ok(unlentClaim);
assert.equal(unlentClaim.enforceability.upstreamCapacity, "unlent_floor");
assert.deepEqual(unlentClaim.unlentProtectedTokens, { premium: 4_000, noisy: 18_000 });
assert.equal(tenantClassRestorationClaim("adaptive")?.enforceability.upstreamCapacity, "objective");
console.log("  ok  tenant-fairness gains an unlent-floor arm that isolates the mechanism");

// ── Tyr borrowed-slot policy ─────────────────────────────────────────

const slotPolicy = buildBorrowedAdmissionSlotPolicy({ deadlineMs: BORROWED_ADMISSION_SLOT_DEADLINE_MS });
assert.deepEqual(slotPolicy, {
  releaseMechanism: BORROWED_ADMISSION_SLOT_RELEASE_MECHANISM,
  deadlineMs: 2_500,
});
assert.equal(TENANT_FAIRNESS_POLICY.borrowedAdmissionSlotDeadlineMs, 2_500);
assert.throws(() => buildBorrowedAdmissionSlotPolicy({ deadlineMs: 0 }), /positive integer/);

// ── what Tyr and Latchflo recorded, its cost, the verdict and the rollup ──

checkRestorationEvidence(unlentClaim);

console.log("\nPASS  Tyr 0.30.0 borrowed-slot deadlines and Latchflo 0.15.0 unlent floors");
